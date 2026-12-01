/**
 * Process argv / env → runtime config.
 *
 * HTTP mode (`--http`) does not read `WB_API_TOKEN`. Each request carries its
 * own cabinet token. stdio mode still requires `WB_API_TOKEN`.
 */
import { parseMaxResponseChars } from "./truncate.js";

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

export interface StdioRuntimeConfig {
  mode: "stdio";
  token: string;
  allowWriteTools: boolean;
  maxResponseChars: number;
}

export interface HttpRuntimeConfig {
  mode: "http";
  secret: string;
  host: string;
  port: number;
  allowWriteTools: boolean;
  maxResponseChars: number;
}

export type RuntimeConfig = StdioRuntimeConfig | HttpRuntimeConfig;

export function allowWriteToolsFromEnv(value: string | undefined): boolean {
  return value === "true";
}

export function parsePort(raw: string | undefined): number {
  const source = raw ?? "3000";
  const port = Number(source);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new ConfigError(`Invalid PORT. Expected an integer between 0 and 65535.`);
  }
  return port;
}

export function parseHost(raw: string | undefined): string {
  const host = (raw ?? "127.0.0.1").trim();
  if (!host) return "127.0.0.1";
  return host;
}

export function loadRuntimeConfig(env: NodeJS.ProcessEnv, args: readonly string[]): RuntimeConfig {
  const allowWriteTools = allowWriteToolsFromEnv(env.WB_ALLOW_WRITE_TOOLS);
  let maxResponseChars: number;
  try {
    maxResponseChars = parseMaxResponseChars(env.WB_MAX_RESPONSE_CHARS);
  } catch (err) {
    throw new ConfigError(err instanceof Error ? err.message : String(err));
  }

  if (args.includes("--http")) {
    const secret = env.MCP_INTERNAL_SECRET;
    if (!secret) {
      throw new ConfigError(
        "MCP_INTERNAL_SECRET is required in HTTP mode (--http). " +
          "Generate a long random secret and send it on every request (except GET /health) in the X-MCP-Secret header. " +
          "WB_API_TOKEN is not used in HTTP mode; pass the cabinet token per request in X-WB-API-Token.",
      );
    }
    return {
      mode: "http",
      secret,
      host: parseHost(env.HOST),
      port: parsePort(env.PORT),
      allowWriteTools,
      maxResponseChars,
    };
  }

  const token = env.WB_API_TOKEN;
  if (!token) {
    throw new ConfigError(
      "WB_API_TOKEN environment variable is required.\n" +
        "Get your API token at https://seller.wildberries.ru/supplier-settings/access-to-api",
    );
  }
  return { mode: "stdio", token, allowWriteTools, maxResponseChars };
}
