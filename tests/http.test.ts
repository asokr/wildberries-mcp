import { describe, it, expect, vi, afterEach } from "vitest";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { HOSTS } from "../src/client.js";
import { createMcpHttpServer } from "../src/http.js";
import { CabinetRateLimiterStore } from "../src/rate-limiter.js";
import { cabinetKeyFromToken } from "../src/tenant.js";

const SECRET = "test-mcp-internal-secret";
const TOKEN_A = "wb-token-cabinet-a-aaaaaaaa";
const TOKEN_B = "wb-token-cabinet-b-bbbbbbbb";

function listen(server: http.Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        reject(new Error("expected a TCP port"));
        return;
      }
      resolve(address.port);
    });
  });
}

function close(server: http.Server): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()));
}

function request(
  port: number,
  method: string,
  pathname: string,
  headers: Record<string, string>,
  body?: string,
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port,
        path: pathname,
        method,
        headers: {
          ...headers,
          ...(body ? { "content-length": Buffer.byteLength(body) } : {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk) => chunks.push(chunk as Buffer));
        res.on("end", () => {
          resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") });
        });
      },
    );
    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
}

function parseRpc(body: string): { result?: { content?: Array<{ text?: string }>; isError?: boolean }; error?: { message?: string } } {
  const trimmed = body.trim();
  if (trimmed.startsWith("{")) return JSON.parse(trimmed) as never;
  const data = trimmed
    .split("\n")
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice(5).trim())
    .filter(Boolean);
  if (data.length === 0) throw new Error(`No JSON-RPC payload: ${body.slice(0, 400)}`);
  return JSON.parse(data[data.length - 1]!) as never;
}

async function mcp(
  port: number,
  headers: Record<string, string>,
  method: string,
  params: Record<string, unknown> = {},
) {
  const res = await request(
    port,
    "POST",
    "/mcp",
    {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "x-mcp-secret": SECRET,
      ...headers,
    },
    JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  );
  return { status: res.status, body: res.body, rpc: res.status === 200 ? parseRpc(res.body) : undefined };
}

function toolText(rpc: { result?: { content?: Array<{ text?: string }> } } | undefined): string {
  return rpc?.result?.content?.[0]?.text ?? "";
}

describe("multi-tenant HTTP", () => {
  const originalFetch = globalThis.fetch;
  let server: http.Server | undefined;

  afterEach(async () => {
    globalThis.fetch = originalFetch;
    if (server) {
      await close(server);
      server = undefined;
    }
  });

  it("serves GET /health without a secret and rejects a bad or missing secret and a missing token", async () => {
    server = createMcpHttpServer({
      secret: SECRET,
      version: "9.9.9",
      allowWriteTools: false,
      maxResponseChars: 30_000,
    });
    const port = await listen(server);

    const health = await request(port, "GET", "/health", {});
    expect(health.status).toBe(200);
    const healthBody = JSON.parse(health.body) as { status: string; version: string; tools: number; readOnly: boolean };
    expect(healthBody).toEqual({ status: "ok", version: "9.9.9", tools: 23, readOnly: true });
    expect(health.body).not.toContain(SECRET);
    expect(health.body).not.toContain("WB_API_TOKEN");

    const wrongSecret = "wrong-secret-value-zzzz";
    const missingSecret = await request(port, "POST", "/mcp", {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    }, "{}");
    expect(missingSecret.status).toBe(401);
    expect(missingSecret.body).not.toContain(SECRET);

    const badSecret = await request(
      port,
      "POST",
      "/mcp",
      {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "x-mcp-secret": wrongSecret,
        "x-wb-api-token": TOKEN_A,
      },
      "{}",
    );
    expect(badSecret.status).toBe(401);
    expect(badSecret.body).not.toContain(wrongSecret);
    expect(badSecret.body).not.toContain(SECRET);
    expect(badSecret.body).not.toContain(TOKEN_A);

    const missingToken = await request(
      port,
      "POST",
      "/mcp",
      {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "x-mcp-secret": SECRET,
      },
      "{}",
    );
    expect(missingToken.status).toBe(400);
    expect(missingToken.body).toContain("X-WB-API-Token");
    expect(missingToken.body).not.toContain(SECRET);
  });

  it("keeps parallel cabinet requests on their own tokens", async () => {
    const seen: string[] = [];
    globalThis.fetch = vi.fn(async (_url: string, init?: RequestInit) => {
      const auth = (init?.headers as Record<string, string>).Authorization;
      seen.push(auth);
      await new Promise((resolve) => setTimeout(resolve, 40));
      const cabinet = auth === `Bearer ${TOKEN_A}` ? "A" : auth === `Bearer ${TOKEN_B}` ? "B" : "OTHER";
      return new Response(JSON.stringify({ cabinet }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as typeof fetch;

    server = createMcpHttpServer({
      secret: SECRET,
      version: "9.9.9",
      allowWriteTools: false,
      maxResponseChars: 30_000,
    });
    const port = await listen(server);
    const envToken = "env-token-must-not-be-used-zzzz";
    const previous = process.env.WB_API_TOKEN;
    process.env.WB_API_TOKEN = envToken;
    try {
      const [a, b] = await Promise.all([
        mcp(port, { "x-wb-api-token": TOKEN_A, "x-wb-cabinet-id": "cab-a" }, "tools/call", {
          name: "get_warehouses",
          arguments: {},
        }),
        mcp(port, { "x-wb-api-token": TOKEN_B, "x-wb-cabinet-id": "cab-b" }, "tools/call", {
          name: "get_warehouses",
          arguments: {},
        }),
      ]);
      expect(a.status).toBe(200);
      expect(b.status).toBe(200);
      expect(toolText(a.rpc)).toContain('"cabinet": "A"');
      expect(toolText(b.rpc)).toContain('"cabinet": "B"');
      expect(toolText(a.rpc)).not.toContain(TOKEN_B);
      expect(toolText(b.rpc)).not.toContain(TOKEN_A);
      expect(a.body).not.toContain(envToken);
      expect(b.body).not.toContain(envToken);
      expect(seen.sort()).toEqual([`Bearer ${TOKEN_A}`, `Bearer ${TOKEN_B}`].sort());
    } finally {
      if (previous === undefined) delete process.env.WB_API_TOKEN;
      else process.env.WB_API_TOKEN = previous;
    }
  });

  it("rates limits each X-WB-Cabinet-Id separately and hashes a missing id", async () => {
    const store = new CabinetRateLimiterStore({
      configs: { [HOSTS.marketplace]: { rpm: 300, minIntervalMs: 0 } },
      fallback: { rpm: 300, minIntervalMs: 0 },
    });
    let callsA = 0;
    globalThis.fetch = vi.fn(async (_url: string, init?: RequestInit) => {
      const auth = (init?.headers as Record<string, string>).Authorization;
      if (auth === `Bearer ${TOKEN_A}`) {
        callsA += 1;
        if (callsA === 1) {
          return new Response("limited", {
            status: 409,
            headers: {
              "x-ratelimit-remaining": "3",
              "x-ratelimit-retry-after": "0.01",
            },
          });
        }
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as typeof fetch;

    server = createMcpHttpServer({
      secret: SECRET,
      version: "9.9.9",
      allowWriteTools: false,
      maxResponseChars: 30_000,
      rateLimitStore: store,
    });
    const port = await listen(server);

    const penalized = await mcp(port, { "x-wb-api-token": TOKEN_A, "x-wb-cabinet-id": "cab-a" }, "tools/call", {
      name: "get_warehouses",
      arguments: {},
    });
    const other = await mcp(port, { "x-wb-api-token": TOKEN_B, "x-wb-cabinet-id": "cab-b" }, "tools/call", {
      name: "get_warehouses",
      arguments: {},
    });
    expect(penalized.status).toBe(200);
    expect(other.status).toBe(200);
    expect(toolText(penalized.rpc)).not.toContain(TOKEN_A);

    const tokensA = store.poolFor("cab-a").for(HOSTS.marketplace).availableTokens;
    const tokensB = store.poolFor("cab-b").for(HOSTS.marketplace).availableTokens;
    expect(tokensA).toBeLessThan(20);
    expect(tokensB).toBeGreaterThan(290);

    await mcp(port, { "x-wb-api-token": TOKEN_A }, "tools/call", {
      name: "get_new_orders",
      arguments: {},
    });
    expect(store.keys().some((key) => key.includes(TOKEN_A))).toBe(false);
    expect(store.has(cabinetKeyFromToken(TOKEN_A))).toBe(true);
  });

  it("hides write tools by default and exposes them only when enabled", async () => {
    server = createMcpHttpServer({
      secret: SECRET,
      version: "9.9.9",
      allowWriteTools: false,
      maxResponseChars: 30_000,
    });
    const port = await listen(server);
    globalThis.fetch = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 })) as typeof fetch;

    const listed = await mcp(port, { "x-wb-api-token": TOKEN_A }, "tools/list");
    expect(listed.status).toBe(200);
    const names = JSON.stringify(listed.rpc);
    for (const name of [
      "update_prices",
      "update_stocks",
      "create_supply",
      "add_orders_to_supply",
      "deliver_supply",
      "reply_feedback",
      "reply_question",
    ]) {
      expect(names).not.toContain(`"name":"${name}"`);
      expect(names).not.toContain(`"name": "${name}"`);
    }
    const blocked = await mcp(port, { "x-wb-api-token": TOKEN_A }, "tools/call", {
      name: "update_prices",
      arguments: { prices: [{ nmID: 1, price: 10 }] },
    });
    expect(blocked.status).toBe(200);
    const blockedText = `${toolText(blocked.rpc)} ${JSON.stringify(blocked.rpc)}`;
    expect(blockedText.toLowerCase()).toMatch(/not found|unknown tool|disabled/);
    expect(globalThis.fetch).not.toHaveBeenCalled();

    await close(server);
    server = createMcpHttpServer({
      secret: SECRET,
      version: "9.9.9",
      allowWriteTools: true,
      maxResponseChars: 30_000,
    });
    const writePort = await listen(server);
    const health = await request(writePort, "GET", "/health", {});
    expect(JSON.parse(health.body)).toMatchObject({ tools: 30, readOnly: false });
    const enabled = await mcp(writePort, { "x-wb-api-token": TOKEN_A }, "tools/list");
    expect(JSON.stringify(enabled.rpc)).toContain("update_prices");
  });

  it("truncates a large sales payload and does not leak the token from a 401 body", async () => {
    const token = "wb-token-leaked-in-upstream-error";
    globalThis.fetch = vi.fn(async (url: string) => {
      const href = String(url);
      if (href.includes("/supplier/sales")) {
        const rows = Array.from({ length: 50 }, (_, i) => ({
          saleID: `sale-${i}`,
          price: 100,
          quantity: 1,
          pad: "y".repeat(40),
        }));
        return new Response(JSON.stringify(rows), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ errorText: `denied for ${token}`, requestId: "r-1" }), {
        status: 401,
        headers: { "Content-Type": "application/json" },
      });
    }) as typeof fetch;

    server = createMcpHttpServer({
      secret: SECRET,
      version: "9.9.9",
      allowWriteTools: false,
      maxResponseChars: 1500,
    });
    const port = await listen(server);

    const sales = await mcp(port, { "x-wb-api-token": token, "x-wb-cabinet-id": "sales" }, "tools/call", {
      name: "get_sales",
      arguments: { dateFrom: "2024-01-01T00:00:00Z" },
    });
    expect(sales.status).toBe(200);
    const salesText = toolText(sales.rpc);
    const salesPayload = JSON.parse(salesText) as {
      truncated: boolean;
      totalCount: number;
      returnedCount: number;
      items: Array<{ price: number; saleID: string }>;
    };
    expect(salesPayload.truncated).toBe(true);
    expect(salesPayload.totalCount).toBe(50);
    expect(salesPayload.returnedCount).toBe(salesPayload.items.length);
    expect(salesPayload.returnedCount).toBeLessThan(50);
    expect(salesPayload.items[0]!.price).toBe(100);
    expect(salesText.length).toBeLessThanOrEqual(1500);
    expect(salesText).not.toContain(token);

    const denied = await mcp(port, { "x-wb-api-token": token, "x-wb-cabinet-id": "sales" }, "tools/call", {
      name: "get_balance",
      arguments: {},
    });
    const deniedText = toolText(denied.rpc);
    expect(deniedText).toContain("401");
    expect(deniedText).toContain("Реклама");
    expect(deniedText).toContain("[redacted]");
    expect(deniedText).not.toContain(token);
    expect(denied.body).not.toContain(token);
    expect(denied.body).not.toContain(SECRET);
  });
});

describe("process startup", () => {
  const tsx = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../node_modules/tsx/dist/cli.mjs");

  function run(args: string[], env: NodeJS.ProcessEnv): Promise<{ code: number | null; stderr: string }> {
    return new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [tsx, "src/index.ts", ...args], {
        cwd: path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."),
        env,
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stderr = "";
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        reject(new Error(`timed out. stderr=${stderr}`));
      }, 8_000);
      child.stderr.on("data", (chunk) => {
        stderr += String(chunk);
      });
      child.on("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
      child.on("exit", (code) => {
        clearTimeout(timer);
        resolve({ code, stderr });
      });
    });
  }

  function startUntil(args: string[], env: NodeJS.ProcessEnv, ready: string): Promise<string> {
    return new Promise((resolve, reject) => {
      let child: ChildProcessWithoutNullStreams | undefined;
      const timer = setTimeout(() => {
        child?.kill("SIGKILL");
        reject(new Error("timed out waiting for startup"));
      }, 8_000);
      child = spawn(process.execPath, [tsx, "src/index.ts", ...args], {
        cwd: path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."),
        env,
        stdio: ["ignore", "pipe", "pipe"],
      }) as ChildProcessWithoutNullStreams;
      let stderr = "";
      child.stderr.on("data", (chunk) => {
        stderr += String(chunk);
        if (stderr.includes(ready)) {
          clearTimeout(timer);
          child?.kill("SIGTERM");
          resolve(stderr);
        }
      });
      child.on("exit", (code) => {
        if (!stderr.includes(ready)) {
          clearTimeout(timer);
          reject(new Error(`exited ${code} before ready: ${stderr}`));
        }
      });
    });
  }

  const baseEnv = { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "" };

  it("exits when stdio has no token and when HTTP has no secret", async () => {
    const stdio = await run([], baseEnv);
    expect(stdio.code).not.toBe(0);
    expect(stdio.stderr).toContain("WB_API_TOKEN");

    const httpMode = await run(["--http"], { ...baseEnv, WB_API_TOKEN: "should-not-be-required" });
    expect(httpMode.code).not.toBe(0);
    expect(httpMode.stderr).toContain("MCP_INTERNAL_SECRET");
    expect(httpMode.stderr).not.toContain("should-not-be-required");
  });

  it("starts HTTP without WB_API_TOKEN and does not log the secret", async () => {
    const secret = "startup-secret-not-for-logs";
    const stderr = await startUntil(["--http"], { ...baseEnv, MCP_INTERNAL_SECRET: secret, HOST: "127.0.0.1", PORT: "0" }, "Streamable HTTP");
    expect(stderr).toContain("127.0.0.1");
    expect(stderr).toContain("read-only");
    expect(stderr).not.toContain(secret);
  });

  it("starts stdio with a token and does not log that token", async () => {
    const token = "stdio-token-not-for-logs-aaaa";
    const stderr = await startUntil([], { ...baseEnv, WB_API_TOKEN: token }, "Connected via stdio");
    expect(stderr).toContain("stdio");
    expect(stderr).not.toContain(token);
  });
});
