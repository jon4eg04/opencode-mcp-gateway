import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../../src/config/env.js";
import { safeTool } from "../../src/mcp/results.js";
import { checkOpencodeCli } from "../../src/opencode/setup.js";
import { validateRepoPath } from "../../src/security/paths.js";
import type { BridgeConfig } from "../../src/types.js";

const itWindowsExpectedFail = process.platform === "win32" ? it.fails : it.skip;

function testConfig(overrides: Partial<BridgeConfig> = {}): BridgeConfig {
  return {
    host: "127.0.0.1",
    port: 8787,
    autoPort: false,
    allowedHosts: ["127.0.0.1", "localhost"],
    allowedRoots: ["/tmp"],
    opencodeBin: "opencode-definitely-missing-for-test",
    opencodeHost: "127.0.0.1",
    opencodePortStart: 4096,
    opencodeUsername: "opencode",
    stateDir: join(tmpdir(), "bridge-regression-state"),
    tunnel: "none",
    tailscaleBin: "tailscale",
    cloudflaredBin: "cloudflared",
    ...overrides
  };
}

describe("baseline characterization", () => {
  it("preserves realpath scope for nested directories and rejects a sibling prefix", async () => {
    const parent = await mkdtemp(join(tmpdir(), "bridge-scope-"));
    const root = join(parent, "root");
    const nested = join(root, "nested");
    const sibling = join(parent, "root-sibling");
    try {
      await mkdir(nested, { recursive: true });
      await mkdir(sibling, { recursive: true });
      await expect(validateRepoPath(nested, [root])).resolves.toBe(await realpath(nested));
      await expect(validateRepoPath(sibling, [root])).rejects.toThrow(/outside allowed roots/);
    } finally {
      await rm(parent, { recursive: true, force: true });
    }
  });
});

describe("known baseline regressions (stage 0 characterization)", () => {
  itWindowsExpectedFail(
    "Windows drive-letter allowed roots are not parsed from a path list",
    () => {
      const config = loadConfig(["--allowed-roots", "C:\\repo-one:D:\\repo-two"]);
      expect(config.allowedRoots).toEqual(["C:\\repo-one", "D:\\repo-two"]);
    }
  );

  it.fails("a child directory whose name starts with '..' is rejected as outside scope", async () => {
    const root = await mkdtemp(join(tmpdir(), "bridge-dotdot-"));
    const child = join(root, "..cache");
    try {
      await mkdir(child, { recursive: true });
      await expect(validateRepoPath(child, [root])).resolves.toBe(await realpath(child));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it.fails("a missing OpenCode CLI is currently reported as installed", async () => {
    const status = await checkOpencodeCli(testConfig());
    expect(status.installed).toBe(false);
  });

  it.fails("tool failures currently do not set the MCP isError flag", async () => {
    const result = await safeTool(async () => {
      throw new Error("fixture failure");
    });
    expect((result as { isError?: boolean }).isError).toBe(true);
  });
});
