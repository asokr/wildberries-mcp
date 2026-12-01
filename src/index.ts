#!/usr/bin/env node
/**
 * Wildberries Seller API MCP Server.
 *
 * Usage:
 *   WB_API_TOKEN=... wildberries-mcp
 *       stdio transport. One token from the environment.
 *   MCP_INTERNAL_SECRET=... wildberries-mcp --http
 *       Streamable HTTP. WB_API_TOKEN is not used. Each request carries
 *       X-MCP-Secret, X-WB-API-Token, and optionally X-WB-Cabinet-Id.
 *       Binds to HOST (default 127.0.0.1) and PORT (default 3000).
 */
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { WBClient } from "./client.js";
import { loadRuntimeConfig } from "./config.js";
import { createMcpHttpServer } from "./http.js";
import { createServer } from "./server.js";
import { visibleToolCount } from "./tools.js";

export const VERSION = "1.1.0";

let config;
try {
  config = loadRuntimeConfig(process.env, process.argv.slice(2));
} catch (err) {
  const message = err instanceof Error ? err.message : String(err);
  process.stderr.write(`ERROR: ${message}\n`);
  process.exit(1);
}

if (config.mode === "http") {
  const httpServer = createMcpHttpServer({
    secret: config.secret,
    version: VERSION,
    allowWriteTools: config.allowWriteTools,
    maxResponseChars: config.maxResponseChars,
  });
  const activeTools = visibleToolCount(config.allowWriteTools);
  httpServer.listen(config.port, config.host, () => {
    const address = httpServer.address();
    const boundPort = typeof address === "object" && address ? address.port : config.port;
    const readOnly = config.allowWriteTools ? "write-enabled" : "read-only";
    process.stderr.write(
      `[wildberries-mcp] Streamable HTTP server on http://${config.host}:${boundPort}/mcp (${activeTools} tools, ${readOnly})\n`,
    );
  });
} else {
  const client = new WBClient({ token: config.token });
  const server = createServer(client, VERSION, {
    allowWriteTools: config.allowWriteTools,
    maxResponseChars: config.maxResponseChars,
  });
  const transport = new StdioServerTransport();
  await server.connect(transport);
  const activeTools = visibleToolCount(config.allowWriteTools);
  process.stderr.write(`[wildberries-mcp] Connected via stdio (${activeTools} tools)\n`);
}
