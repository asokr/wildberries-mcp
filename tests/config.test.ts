import { describe, it, expect } from "vitest";
import { ConfigError, loadRuntimeConfig } from "../src/config.js";
import { cabinetKeyFromToken, resolveCabinetKey, timingSafeStringEqual } from "../src/tenant.js";

describe("loadRuntimeConfig", () => {
  it("requires WB_API_TOKEN for stdio and ignores HTTP-only settings", () => {
    expect(() => loadRuntimeConfig({}, [])).toThrow(ConfigError);
    expect(() => loadRuntimeConfig({}, [])).toThrow(/WB_API_TOKEN/);

    const config = loadRuntimeConfig({ WB_API_TOKEN: "tok", WB_ALLOW_WRITE_TOOLS: "false" }, []);
    expect(config.mode).toBe("stdio");
    if (config.mode !== "stdio") return;
    expect(config.token).toBe("tok");
    expect(config.allowWriteTools).toBe(false);
    expect(config.maxResponseChars).toBe(30_000);
  });

  it("enables write tools only for the exact value true", () => {
    const config = loadRuntimeConfig({ WB_API_TOKEN: "tok", WB_ALLOW_WRITE_TOOLS: "true" }, []);
    expect(config.allowWriteTools).toBe(true);
    const almost = loadRuntimeConfig({ WB_API_TOKEN: "tok", WB_ALLOW_WRITE_TOOLS: "TRUE" }, []);
    expect(almost.allowWriteTools).toBe(false);
  });

  it("does not require WB_API_TOKEN in HTTP mode and refuses to start without a secret", () => {
    expect(() => loadRuntimeConfig({ WB_API_TOKEN: "tok" }, ["--http"])).toThrow(/MCP_INTERNAL_SECRET/);
    const config = loadRuntimeConfig({ MCP_INTERNAL_SECRET: "s3cret-value" }, ["--http"]);
    expect(config.mode).toBe("http");
    if (config.mode !== "http") return;
    expect(config.secret).toBe("s3cret-value");
    expect(config.host).toBe("127.0.0.1");
    expect(config.port).toBe(3000);
    expect("token" in config).toBe(false);
  });

  it("reads HOST, PORT, and WB_MAX_RESPONSE_CHARS", () => {
    const config = loadRuntimeConfig(
      { MCP_INTERNAL_SECRET: "s3cret-value", HOST: "0.0.0.0", PORT: "8088", WB_MAX_RESPONSE_CHARS: "8000" },
      ["--http"],
    );
    if (config.mode !== "http") throw new Error("expected http");
    expect(config.host).toBe("0.0.0.0");
    expect(config.port).toBe(8088);
    expect(config.maxResponseChars).toBe(8000);
  });

  it("rejects an invalid response budget without echoing a long value", () => {
    const huge = "x".repeat(80);
    expect(() => loadRuntimeConfig({ WB_API_TOKEN: "tok", WB_MAX_RESPONSE_CHARS: huge }, [])).toThrow(
      /WB_MAX_RESPONSE_CHARS/,
    );
    try {
      loadRuntimeConfig({ WB_API_TOKEN: "tok", WB_MAX_RESPONSE_CHARS: huge }, []);
    } catch (err) {
      expect((err as Error).message).not.toContain(huge);
    }
  });
});

describe("tenant identity", () => {
  const token = "cabinet-token-value-0123456789";

  it("compares secrets with timingSafeEqual semantics", () => {
    expect(timingSafeStringEqual("same-secret", "same-secret")).toBe(true);
    expect(timingSafeStringEqual("same-secret", "same-secret-x")).toBe(false);
    expect(timingSafeStringEqual("", "same-secret")).toBe(false);
  });

  it("hashes the token when no safe cabinet id is provided", () => {
    const hashed = cabinetKeyFromToken(token);
    expect(hashed).toHaveLength(16);
    expect(hashed).not.toContain(token);
    expect(resolveCabinetKey(undefined, token)).toBe(hashed);
    expect(resolveCabinetKey("  ", token)).toBe(hashed);
    expect(resolveCabinetKey(token, token)).toBe(hashed);
    expect(resolveCabinetKey(`prefix-${token}`, token)).toBe(hashed);
    expect(resolveCabinetKey("cab-42", token)).toBe("cab-42");
  });
});
