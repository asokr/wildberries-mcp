import { describe, it, expect, vi, afterEach } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer, TOOL_COUNT } from "../src/server.js";
import { toolDefinitions, WRITE_TOOL_NAMES, visibleToolCount } from "../src/tools.js";
import { HOSTS, type WBClient } from "../src/client.js";

function mockClient(): WBClient {
  return {
    get: vi.fn().mockResolvedValue({ ok: true }),
    post: vi.fn().mockResolvedValue({ ok: true }),
    put: vi.fn().mockResolvedValue({ ok: true }),
    patch: vi.fn().mockResolvedValue({ ok: true }),
    request: vi.fn().mockResolvedValue({ ok: true }),
    pollUntil: vi.fn(),
    redact: (text: string) => text,
  } as unknown as WBClient;
}

async function connectedClient(
  wb: WBClient,
  options?: { allowWriteTools?: boolean; maxResponseChars?: number },
) {
  const server = createServer(wb, "0.0.0-test", options);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "0.0.0" });
  await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
  return { client, server };
}

const previousWriteFlag = process.env.WB_ALLOW_WRITE_TOOLS;

afterEach(() => {
  if (previousWriteFlag === undefined) delete process.env.WB_ALLOW_WRITE_TOOLS;
  else process.env.WB_ALLOW_WRITE_TOOLS = previousWriteFlag;
});

describe("createServer", () => {
  it("registers all tools without throwing (regression guard for SDK Zod-schema requirement)", () => {
    expect(() => createServer(mockClient(), "0.0.0-test")).not.toThrow();
    expect(TOOL_COUNT).toBe(Object.keys(toolDefinitions).length);
  });

  it("advertises every tool with a valid input schema via tools/list when writes are enabled", async () => {
    const { client, server } = await connectedClient(mockClient(), { allowWriteTools: true });
    try {
      const { tools } = await client.listTools();
      expect(tools).toHaveLength(TOOL_COUNT);
      for (const tool of tools) {
        expect(tool.name).toBeTruthy();
        expect(tool.description).toBeTruthy();
        // The SDK converts the Zod shape into a JSON Schema object per tool.
        expect(tool.inputSchema).toBeDefined();
        expect(tool.inputSchema.type).toBe("object");
      }
      const names = tools.map((t) => t.name);
      expect(names).toContain("list_products");
      expect(names).toContain("get_balance");
      for (const name of WRITE_TOOL_NAMES) expect(names).toContain(name);
    } finally {
      await server.close();
    }
  });

  it("hides and rejects all 7 write tools unless WB_ALLOW_WRITE_TOOLS=true", async () => {
    delete process.env.WB_ALLOW_WRITE_TOOLS;
    const wb = mockClient();
    const hidden = await connectedClient(wb);
    try {
      const { tools } = await hidden.client.listTools();
      expect(tools).toHaveLength(visibleToolCount(false));
      expect(tools).toHaveLength(TOOL_COUNT - WRITE_TOOL_NAMES.length);
      const names = tools.map((t) => t.name);
      for (const name of WRITE_TOOL_NAMES) expect(names).not.toContain(name);
      expect(names).toContain("get_sales");

      const blocked = await hidden.client.callTool({
        name: "update_prices",
        arguments: { prices: [{ nmID: 1, price: 10 }] },
      });
      expect(blocked.isError).toBe(true);
      expect(wb.post).not.toHaveBeenCalled();
    } finally {
      await hidden.server.close();
    }

    process.env.WB_ALLOW_WRITE_TOOLS = "true";
    const wbOn = mockClient();
    const enabled = await connectedClient(wbOn);
    try {
      const { tools } = await enabled.client.listTools();
      expect(tools.map((t) => t.name)).toContain("update_prices");
      const res = await enabled.client.callTool({
        name: "update_prices",
        arguments: { prices: [{ nmID: 1, price: 10 }] },
      });
      expect(res.isError).toBeFalsy();
      expect(wbOn.post).toHaveBeenCalled();
    } finally {
      await enabled.server.close();
    }
  });

  it("truncates a large tool payload and keeps numeric values exact", async () => {
    const wb = mockClient();
    const rows = Array.from({ length: 40 }, (_, i) => ({
      saleID: `s-${i}`,
      nmId: 1000 + i,
      price: 1990,
      finishedPrice: 1490.5,
      quantity: 2,
    }));
    (wb.get as ReturnType<typeof vi.fn>).mockResolvedValueOnce(rows);
    const { client, server } = await connectedClient(wb, { maxResponseChars: 2500 });
    try {
      const res = (await client.callTool({
        name: "get_sales",
        arguments: { dateFrom: "2024-01-01T00:00:00Z" },
      })) as { isError?: boolean; content: Array<{ type: string; text: string }> };
      expect(res.isError).toBeFalsy();
      const payload = JSON.parse(res.content[0]!.text) as {
        truncated: boolean;
        totalCount: number;
        returnedCount: number;
        items: Array<{ price: number; finishedPrice: number }>;
        numericTotals: { price: number; finishedPrice: number; quantity: number };
      };
      expect(payload.truncated).toBe(true);
      expect(payload.totalCount).toBe(40);
      expect(payload.returnedCount).toBeGreaterThan(0);
      expect(payload.returnedCount).toBeLessThan(40);
      expect(payload.items).toHaveLength(payload.returnedCount);
      expect(payload.items[0]!.price).toBe(1990);
      expect(payload.items[0]!.finishedPrice).toBe(1490.5);
      expect(payload.numericTotals.price).toBe(1990 * 40);
      expect(payload.numericTotals.quantity).toBe(80);
      expect(payload.numericTotals.finishedPrice).toBeCloseTo(1490.5 * 40, 5);
      expect(res.content[0]!.text.length).toBeLessThanOrEqual(2500);
      expect(res.content[0]!.text).not.toContain("s-39");
    } finally {
      await server.close();
    }
  });

  it("routes a tools/call to the correct host and returns its result", async () => {
    const wb = mockClient();
    const { client, server } = await connectedClient(wb);
    try {
      const res = await client.callTool({ name: "get_warehouses", arguments: {} });
      expect(wb.get).toHaveBeenCalledWith(HOSTS.marketplace, "/api/v3/offices");
      expect(res.isError).toBeFalsy();
    } finally {
      await server.close();
    }
  });

  it("validates tool inputs (rejects out-of-range values before the handler runs)", async () => {
    const wb = mockClient();
    const { client, server } = await connectedClient(wb);
    try {
      const res = await client.callTool({ name: "get_product", arguments: { nmIDs: [] } });
      // minItems:1 violated -> SDK returns an error result, handler never called
      expect(res.isError).toBe(true);
      expect(wb.post).not.toHaveBeenCalled();
    } finally {
      await server.close();
    }
  });

  it("surfaces handler errors as MCP error results", async () => {
    const wb = mockClient();
    (wb.get as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error("WB API down"));
    const { client, server } = await connectedClient(wb);
    try {
      const res = (await client.callTool({ name: "get_warehouses", arguments: {} })) as {
        isError?: boolean;
        content: Array<{ type: string; text: string }>;
      };
      expect(res.isError).toBe(true);
      expect(res.content[0].text).toContain("WB API down");
    } finally {
      await server.close();
    }
  });
});
