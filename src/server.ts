/**
 * Wildberries MCP server factory.
 *
 * Tools are declared as JSON Schema in tools.ts and converted to Zod shapes at
 * registration (see schema.ts). The Zod shape is required by the MCP SDK
 * (`server.tool()` rejects raw JSON Schema) and gives automatic input
 * validation. Extracted into a factory so it can be unit-tested with an
 * injected WBClient and an in-memory transport.
 *
 * Write tools are omitted unless `allowWriteTools` is set. Tool results are
 * bounded by `maxResponseChars` before they reach the model.
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { allowWriteToolsFromEnv } from "./config.js";
import { WBClient } from "./client.js";
import { handleTool, toolDefinitions, visibleToolNames, type ToolName } from "./tools.js";
import { toolSchemaToZodShape } from "./schema.js";
import { boundToolResult, DEFAULT_MAX_RESPONSE_CHARS, serializeToolResult } from "./truncate.js";

/** Full catalog size, including write tools that may be hidden at runtime. */
export const TOOL_COUNT = Object.keys(toolDefinitions).length;

export interface CreateServerOptions {
  /** Defaults to `WB_ALLOW_WRITE_TOOLS=true`. */
  allowWriteTools?: boolean;
  /** Pretty-printed JSON budget. Defaults to 30000. */
  maxResponseChars?: number;
}

export function createServer(
  client: WBClient,
  version: string,
  options: CreateServerOptions = {},
): McpServer {
  const allowWriteTools = options.allowWriteTools ?? allowWriteToolsFromEnv(process.env.WB_ALLOW_WRITE_TOOLS);
  const maxResponseChars = options.maxResponseChars ?? DEFAULT_MAX_RESPONSE_CHARS;
  const server = new McpServer({ name: "wildberries-mcp", version });
  for (const toolName of visibleToolNames(allowWriteTools)) {
    const def = toolDefinitions[toolName];
    server.tool(
      toolName,
      def.description,
      toolSchemaToZodShape(def.inputSchema),
      async (args: Record<string, unknown>) => {
        try {
          const result = await handleTool(client, toolName, args, { allowWriteTools });
          const bounded = boundToolResult(result, maxResponseChars);
          return {
            content: [
              {
                type: "text" as const,
                text: serializeToolResult(bounded),
              },
            ],
          };
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          return {
            content: [{ type: "text" as const, text: `Error: ${client.redact(message)}` }],
            isError: true,
          };
        }
      },
    );
  }

  return server;
}
