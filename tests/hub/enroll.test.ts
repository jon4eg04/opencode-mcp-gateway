import { writeFile } from "node:fs/promises";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { parseGatewayConfigObject } from "../../src/config/gateway.js";
import { parseHubConfigObject, validateHubConfigValue } from "../../src/hub/config.js";
import {
  addHubNode,
  buildNodeConfigObject,
  parseEnrollmentCliArgs,
  removeHubNode,
  updateProtectedHubConfig,
  withExclusiveConfigLock,
  writeProtectedNodeConfig
} from "../../src/hub/enroll.js";
import {
  createProtectedFile,
  readProtectedFileSync,
  verifyProtectedFile
} from "../../src/security/secure-file.js";
import { makeProjectDir, makeTempDir } from "../stage1/helpers.js";

const tempDirs: string[] = [];
const HUB_TOKEN = "hub-enroll-token-0123456789abcdef0123456789abcdef";
const NODE_A_TOKEN = "node-enroll-a-0123456789abcdef0123456789abcdef01";
const NODE_B_TOKEN = "node-enroll-b-0123456789abcdef0123456789abcdef01";

async function tempDir(): Promise<string> {
  const dir = await makeTempDir("hub-enroll-");
  tempDirs.push(dir);
  return dir;
}

afterAll(async () => {
  await Promise.all(tempDirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

function hubValue(): Record<string, unknown> {
  return {
    mode: "hub",
    server: {
      host: "127.0.0.1",
      port: 8788,
      allowedHosts: ["127.0.0.1", "localhost"]
    },
    auth: { mode: "bearer", token: HUB_TOKEN },
    nodes: [
      {
        nodeId: "node-a",
        name: "Node A",
        endpoint: "http://127.0.0.1:9001/mcp",
        token: NODE_A_TOKEN,
        projects: [{ projectId: "project-a", name: "Project A" }]
      }
    ]
  };
}

describe("Hub/node enrollment helpers", () => {
  it("builds a strict protected node config template without permissions or backend credentials", async () => {
    const root = await tempDir();
    const projectDir = await makeProjectDir(root, "project");
    const raw = buildNodeConfigObject({
      projects: [
        {
          id: "project-a",
          name: "Project A",
          directory: projectDir,
          allowAllSessions: true,
          readDenyPatterns: ["secrets/**"]
        }
      ],
      opencodeBaseUrl: "http://127.0.0.1:4096"
    });
    const parsed = parseGatewayConfigObject(raw) as {
      server: { host: string; port: number; allowedHosts: string[] };
      opencode: { baseUrl: string };
      auth: { mode: string; token: string };
      projects: Array<Record<string, unknown>>;
    };
    expect(parsed.server).toEqual({
      host: "127.0.0.1",
      port: 8787,
      allowedHosts: ["127.0.0.1", "localhost"]
    });
    expect(parsed.opencode).toEqual({ baseUrl: "http://127.0.0.1:4096" });
    expect(parsed.auth).toMatchObject({ mode: "bearer" });
    expect(parsed.auth.token).toMatch(/^[0-9a-f]{64}$/);
    expect(parsed.projects[0]).toMatchObject({
      id: "project-a",
      name: "Project A",
      allowAllSessions: true,
      readDenyPatterns: ["secrets/**"]
    });
    expect(JSON.stringify(raw)).not.toContain("password");
    expect(JSON.stringify(raw)).not.toContain("permissions");
    expect(() =>
      buildNodeConfigObject({
        projects: [{ id: "p", name: "P", directory: projectDir }],
        opencodeBaseUrl: "http://example.com:4096"
      })
    ).toThrow(/loopback|backend/i);
    expect(() =>
      buildNodeConfigObject({
        projects: [{ id: "p", name: "P", directory: projectDir }],
        host: "0.0.0.0"
      })
    ).toThrow(/loopback/i);
    expect(() =>
      buildNodeConfigObject({ projects: [] })
    ).toThrow(/project/i);
  });

  it("adds, checks, preserves and removes Hub nodes with idempotency and no overwrite", () => {
    const skeleton = {
      mode: "hub",
      server: {
        host: "127.0.0.1",
        port: 8788,
        allowedHosts: ["127.0.0.1", "localhost"]
      },
      auth: { mode: "bearer", token: HUB_TOKEN },
      nodes: []
    };
    const first = addHubNode(skeleton, {
      nodeId: "node-a",
      name: "Node A",
      endpoint: "http://127.0.0.1:9001/mcp",
      token: NODE_A_TOKEN,
      projects: [{ projectId: "project-a", name: "Project A" }]
    });
    expect(first.changed).toBe(true);
    expect(validateHubConfigValue(first.value).nodes).toHaveLength(1);
    expect(first.value).toMatchObject({ mode: "hub" });

    const original = hubValue();
    const added = addHubNode(original, {
      nodeId: "node-b",
      name: "Node B",
      endpoint: "http://127.0.0.1:9002/mcp",
      token: NODE_B_TOKEN,
      projects: [{ projectId: "project-beta", name: "Project Beta" }]
    });
    expect(added.changed).toBe(true);
    const validated = validateHubConfigValue(added.value);
    expect(validated.nodes.map((node) => node.nodeId)).toEqual(["node-a", "node-b"]);
    expect(parseHubConfigObject(added.value)).toBeTruthy();

    const same = addHubNode(added.value, {
      nodeId: "node-b",
      name: "Node B",
      endpoint: "http://127.0.0.1:9002/mcp",
      token: NODE_B_TOKEN,
      projects: [{ projectId: "project-beta", name: "Project Beta" }]
    });
    expect(same.changed).toBe(false);
    expect(same.value).toEqual(added.value);

    let overwriteMessage = "";
    try {
      addHubNode(added.value, {
        nodeId: "node-b",
        name: "Changed B",
        endpoint: "http://127.0.0.1:9002/mcp",
        token: NODE_B_TOKEN,
        projects: [{ projectId: "project-beta", name: "Project Beta" }]
      });
    } catch (error) {
      overwriteMessage = error instanceof Error ? error.message : String(error);
    }
    expect(overwriteMessage).toMatch(/already exists|remove.*explicitly/i);
    expect(overwriteMessage).not.toContain(NODE_B_TOKEN);

    for (const conflict of [
      {
        nodeId: "node-c",
        endpoint: "http://127.0.0.1:9001/mcp",
        token: "node-enroll-c-0123456789abcdef0123456789abcdef01",
        projects: [{ projectId: "project-c", name: "C" }]
      },
      {
        nodeId: "node-c",
        endpoint: "http://127.0.0.1:9003/mcp",
        token: NODE_A_TOKEN,
        projects: [{ projectId: "project-c", name: "C" }]
      },
      {
        nodeId: "node-c",
        endpoint: "http://127.0.0.1:9003/mcp",
        token: "node-enroll-c-0123456789abcdef0123456789abcdef01",
        projects: [{ projectId: "project-a", name: "C" }]
      }
    ]) {
      expect(() =>
        addHubNode(added.value, {
          nodeId: conflict.nodeId,
          name: "Node C",
          endpoint: conflict.endpoint,
          token: conflict.token,
          projects: conflict.projects
        })
      ).toThrow(/duplicate|distinct/i);
    }

    const removed = removeHubNode(added.value, "node-b");
    expect(removed.changed).toBe(true);
    expect(parseHubConfigObject(removed.value).nodes.map((node) => node.nodeId)).toEqual([
      "node-a"
    ]);
    const missing = removeHubNode(removed.value, "node-b");
    expect(missing.changed).toBe(false);
    expect(() => removeHubNode(removed.value, "node-a")).toThrow(/last Hub node/i);
  });

  it("parses enrollment flags strictly and rejects unknown, duplicate and conflicting options", () => {
    expect(
      parseEnrollmentCliArgs("add", [
        "--hub-config",
        "hub.json",
        "--node-id",
        "node-b",
        "--name",
        "Node B",
        "--endpoint",
        "http://127.0.0.1:9002/mcp",
        "--project",
        "project-b=Beta",
        "--token-file",
        "node.token",
        "--dry-run"
      ])
    ).toMatchObject({
      flags: {
        "hub-config": "hub.json",
        "node-id": "node-b",
        "token-file": "node.token",
        "dry-run": true
      },
      projects: ["project-b=Beta"]
    });
    expect(() => parseEnrollmentCliArgs("add", ["--unknown", "x"])).toThrow(/unknown|option/i);
    expect(() =>
      parseEnrollmentCliArgs("add", ["--force"])
    ).toThrow(/not allowed|unknown|option/i);
    expect(() =>
      parseEnrollmentCliArgs("check", ["--dry-run"])
    ).toThrow(/not allowed|unknown|option/i);
    expect(() =>
      parseEnrollmentCliArgs("add", ["--node-id", "one", "--node-id", "two"])
    ).toThrow(/duplicate|only.*once/i);
    expect(() =>
      parseEnrollmentCliArgs("add", [
        "--token-file",
        "one",
        "--node-config",
        "two"
      ])
    ).toThrow(/mutually exclusive|token-file|node-config/i);
    expect(() => parseEnrollmentCliArgs("add", ["--project"])).toThrow(/requires a value/i);
    expect(() => parseEnrollmentCliArgs("remove", ["positional"])).toThrow(/unexpected|positional/i);
  });

  it("serializes concurrent protected Hub config updates without silent lost updates", async () => {
    const root = await tempDir();
    const configPath = join(root, "hub.config.json");
    await createProtectedFile(
      configPath,
      JSON.stringify(hubValue(), null, 2) + "\n"
    );
    const addNode = (
      nodeId: string,
      port: number,
      token: string,
      projectId: string
    ) =>
      updateProtectedHubConfig(configPath, (current) =>
        addHubNode(current, {
          nodeId,
          name: nodeId,
          endpoint: `http://127.0.0.1:${port}/mcp`,
          token,
          projects: [{ projectId, name: projectId }]
        })
      );
    const results = await Promise.allSettled([
      addNode(
        "node-b",
        9002,
        "concurrent-node-b-0123456789abcdef0123456789abcdef01",
        "project-b"
      ),
      addNode(
        "node-c",
        9003,
        "concurrent-node-c-0123456789abcdef0123456789abcdef01",
        "project-c"
      )
    ]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    const rejected = results.find(
      (result): result is PromiseRejectedResult => result.status === "rejected"
    );
    expect(rejected).toBeDefined();
    expect(String(rejected?.reason)).toMatch(/lock|progress|concurrent|busy/i);
    const afterFirst = parseHubConfigObject(
      JSON.parse(readProtectedFileSync(configPath))
    );
    const afterIds = afterFirst.nodes.map((node) => node.nodeId).sort();
    expect(afterIds).toHaveLength(2);
    expect(afterIds).toContain("node-a");
    expect(afterIds.some((id) => id === "node-b" || id === "node-c")).toBe(true);
    if (afterIds.includes("node-b")) {
      await addNode(
        "node-c",
        9003,
        "concurrent-node-c-0123456789abcdef0123456789abcdef01",
        "project-c"
      );
    } else {
      await addNode(
        "node-b",
        9002,
        "concurrent-node-b-0123456789abcdef0123456789abcdef01",
        "project-b"
      );
    }
    const final = parseHubConfigObject(JSON.parse(readProtectedFileSync(configPath)));
    expect(final.nodes.map((node) => node.nodeId).sort()).toEqual([
      "node-a",
      "node-b",
      "node-c"
    ]);
  }, 60_000);

  it("rejects concurrent lock acquisition and releases the lock after success and failure", async () => {
    const root = await tempDir();
    const target = join(root, "locked.json");
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let acquired!: () => void;
    const lockAcquired = new Promise<void>((resolve) => {
      acquired = resolve;
    });
    const first = withExclusiveConfigLock(target, async () => {
      acquired();
      await held;
      return "first";
    });
    await lockAcquired;
    await expect(
      withExclusiveConfigLock(target, async () => "second")
    ).rejects.toThrow(/lock|progress|concurrent/i);
    release();
    await expect(first).resolves.toBe("first");
    await expect(withExclusiveConfigLock(target, async () => "third")).resolves.toBe("third");
    await expect(
      withExclusiveConfigLock(target, async () => {
        throw new Error("action failed");
      })
    ).rejects.toThrow(/action failed/i);
    await expect(withExclusiveConfigLock(target, async () => "fourth")).resolves.toBe(
      "fourth"
    );
  });

  it("writes node config and token export transactionally without overwriting or changing tokens on ordinary rerun", async () => {
    const root = await tempDir();
    const projectDir = await makeProjectDir(root, "project");
    const raw = buildNodeConfigObject({
      projects: [{ id: "project-a", name: "Project A", directory: projectDir }]
    });
    const configPath = join(root, "gateway.config.json");
    const tokenOut = join(root, "node.token");
    await writeProtectedNodeConfig(configPath, raw, { tokenOut });
    await verifyProtectedFile(configPath);
    await verifyProtectedFile(tokenOut);
    const token = (raw.auth as { token: string }).token;
    expect(readProtectedFileSync(tokenOut).trim()).toBe(token);
    expect(readProtectedFileSync(configPath)).toContain(token);
    await expect(
      writeProtectedNodeConfig(configPath, raw, { tokenOut })
    ).rejects.toThrow(/already exists|force/i);
    expect(readProtectedFileSync(tokenOut).trim()).toBe(token);
    expect(readProtectedFileSync(configPath)).toContain(token);

    const newTokenOut = join(root, "node-2.token");
    await expect(
      writeProtectedNodeConfig(configPath, raw, { tokenOut: newTokenOut })
    ).rejects.toThrow(/already exists|force/i);
    expect(() => readProtectedFileSync(newTokenOut)).toThrow(/does not exist|private/i);

    const existingToken = join(root, "existing.token");
    await createProtectedFile(existingToken, "sentinel-token\n");
    const freshConfig = join(root, "fresh-gateway.json");
    await expect(
      writeProtectedNodeConfig(freshConfig, raw, { tokenOut: existingToken })
    ).rejects.toThrow(/already exists/i);
    expect(() => readProtectedFileSync(freshConfig)).toThrow(/does not exist/i);
    expect(readProtectedFileSync(existingToken)).toBe("sentinel-token\n");
  }, 60_000);

  it("rolls back a protected token export when the config cannot be written", async () => {
    const root = await tempDir();
    const projectDir = await makeProjectDir(root, "project");
    const raw = buildNodeConfigObject({
      projects: [{ id: "project-a", name: "Project A", directory: projectDir }]
    });
    const blocker = join(root, "not-a-directory");
    await writeFile(blocker, "blocker", "utf8");
    const configPath = join(blocker, "gateway.config.json");
    const tokenOut = join(root, "orphan.token");
    let message = "";
    try {
      await writeProtectedNodeConfig(configPath, raw, { tokenOut });
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toMatch(/could not|failed|config/i);
    expect(message).not.toContain((raw.auth as { token: string }).token);
    await expect(verifyProtectedFile(tokenOut)).rejects.toThrow(/does not exist/i);
  }, 60_000);
});
