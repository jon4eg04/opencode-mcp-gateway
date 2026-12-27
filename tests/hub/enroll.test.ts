import { rm } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { parseGatewayConfigObject } from "../../src/config/gateway.js";
import { parseHubConfigObject, validateHubConfigValue } from "../../src/hub/config.js";
import {
  addHubNode,
  buildNodeConfigObject,
  removeHubNode
} from "../../src/hub/enroll.js";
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
});
