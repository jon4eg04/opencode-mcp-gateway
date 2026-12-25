import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadConfig, maskToken } from "../src/config/env.js";

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("loadConfig", () => {
  it("parses CLI arguments", () => {
    const config = loadConfig([
      "--host",
      "0.0.0.0",
      "--port",
      "9999",
      "--allowed-roots",
      "/tmp:/var/tmp",
      "--token",
      "secret-token",
      "--tunnel",
      "cloudflare"
    ]);
    expect(config.host).toBe("0.0.0.0");
    expect(config.port).toBe(9999);
    expect(config.allowedRoots).toContain(resolve("/tmp"));
    expect(config.allowedRoots).toContain(resolve("/var/tmp"));
    expect(config.bridgeToken).toBe("secret-token");
    expect(config.tunnel).toBe("cloudflare");
  });

  it("prefers explicit CLI values over environment values", () => {
    vi.stubEnv("OPENCODE_BRIDGE_PORT", "8888");
    vi.stubEnv("OPENCODE_BRIDGE_ALLOWED_ROOTS", "/tmp/from-env");
    const config = loadConfig(["--port", "9999", "--allowed-roots", "/tmp/from-cli"]);
    expect(config.port).toBe(9999);
    expect(config.allowedRoots).toEqual([resolve("/tmp/from-cli")]);
  });

  it("masks tokens", () => {
    expect(maskToken("abcdefghijk")).toBe("abcd…hijk");
    expect(maskToken("short")).toBe("********");
  });
});
