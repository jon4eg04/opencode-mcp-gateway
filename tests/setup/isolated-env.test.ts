import { homedir } from "node:os";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

describe("isolated test environment", () => {
  it("uses a temporary home and clears ambient legacy bridge settings", () => {
    expect(process.env.HOME).toBeTruthy();
    expect(process.env.USERPROFILE).toBe(process.env.HOME);
    expect(resolve(homedir())).toBe(resolve(process.env.HOME ?? ""));
    expect(process.env.OPENCODE_BRIDGE_STATE_DIR).toBeUndefined();
    expect(process.env.OPENCODE_BRIDGE_TOKEN).toBeUndefined();
    expect(process.env.OPENCODE_SERVER_PASSWORD).toBeUndefined();
    expect(process.env.OPENCODE_GATEWAY_CONFIG).toBeUndefined();
    expect(process.env.OPENCODE_GATEWAY_TOKEN).toBeUndefined();
  });
});
