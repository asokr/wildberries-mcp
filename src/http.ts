/**
 * Stateless Streamable HTTP transport for multi-tenant deployments.
 *
 * Every POST /mcp builds its own server, transport, and WBClient from that
 * request's headers, then closes them when the response finishes. The only
 * process-wide state is the per-cabinet rate-limiter store, which holds
 * token buckets — never API tokens or the internal secret.
 */
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { Server } from "node:http";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { HOST_LIMITS, WBClient } from "./client.js";
import { CabinetRateLimiterStore } from "./rate-limiter.js";
import { createServer } from "./server.js";
import { visibleToolCount } from "./tools.js";
import { redactSecrets, resolveCabinetKey, timingSafeStringEqual } from "./tenant.js";

export interface McpHttpServerOptions {
  /** Shared secret required in `X-MCP-Secret` (except GET /health). */
  secret: string;
  version: string;
  allowWriteTools: boolean;
  maxResponseChars: number;
  /** Injected in tests. Production creates one store for the process. */
  rateLimitStore?: CabinetRateLimiterStore;
  /** Per-request timeout forwarded to WBClient. */
  timeoutMs?: number;
}

export interface HealthBody {
  status: "ok";
  version: string;
  tools: number;
  readOnly: boolean;
}

export function healthBody(version: string, allowWriteTools: boolean): HealthBody {
  return {
    status: "ok",
    version,
    tools: visibleToolCount(allowWriteTools),
    readOnly: !allowWriteTools,
  };
}

function headerValue(req: IncomingMessage, name: string): string | undefined {
  const value = req.headers[name];
  return typeof value === "string" ? value : undefined;
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "Content-Length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

export function createMcpHttpServer(options: McpHttpServerOptions): Server {
  const store =
    options.rateLimitStore ??
    new CabinetRateLimiterStore({
      configs: HOST_LIMITS,
      fallback: { rpm: 300, minIntervalMs: 200 },
    });

  return createHttpServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");

    if (req.method === "GET" && url.pathname === "/health") {
      sendJson(res, 200, healthBody(options.version, options.allowWriteTools));
      return;
    }

    if (!(req.method === "POST" && url.pathname === "/mcp")) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Not found");
      return;
    }

    // Compare even when the header is missing so the missing-vs-wrong path
    // both go through timingSafeEqual.
    const providedSecret = headerValue(req, "x-mcp-secret") ?? "";
    if (!timingSafeStringEqual(providedSecret, options.secret)) {
      sendJson(res, 401, { error: "Unauthorized" });
      return;
    }

    const token = headerValue(req, "x-wb-api-token")?.trim() ?? "";
    if (!token) {
      sendJson(res, 400, { error: "X-WB-API-Token header is required" });
      return;
    }

    const cabinetKey = resolveCabinetKey(headerValue(req, "x-wb-cabinet-id"), token);
    const client = new WBClient({
      token,
      cabinetKey,
      rateLimitStore: store,
      redactSecrets: [options.secret],
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    });

    const server = createServer(client, options.version, {
      allowWriteTools: options.allowWriteTools,
      maxResponseChars: options.maxResponseChars,
    });
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
    });

    let closed = false;
    const close = () => {
      if (closed) return;
      closed = true;
      void transport.close();
      void server.close();
    };
    res.on("close", close);

    try {
      await server.connect(transport);
      await transport.handleRequest(req, res);
    } catch (err) {
      const raw = err instanceof Error ? err.message : "Internal error";
      if (!res.headersSent) {
        sendJson(res, 500, { error: redactSecrets(raw, [token, options.secret]) });
      }
      close();
    }
  });
}
