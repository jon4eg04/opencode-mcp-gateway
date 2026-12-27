import { readFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../../src/config/env.js";
import {
  buildInitialHubConfigObject,
  loadHubConfig,
  validateHubConfigValue
} from "../../src/hub/config.js";
import {
  BACKEND_PASSWORD,
  makeProjectDir,
  makeTempDir,
  repoRoot,
  validConfigObject,
  writeJson,
  writeUnprotectedJson
} from "../stage1/helpers.js";

const tempDirs: string[] = [];
const HUB_TOKEN = "hub-token-0123456789abcdef0123456789abcdef0123456789abcdef";
const NODE_TOKEN_A = "node-token-a-0123456789abcdef0123456789abcdef0123456789";
const NODE_TOKEN_B = "node-token-b-0123456789abcdef0123456789abcdef0123456789";

async function tempDir(): Promise<string> {
  const dir = await makeTempDir("hub-config-");
  tempDirs.push(dir);
  return dir;
}

function validHubConfig(overrides: Record<string, unknown> = {}): Record<string, unknown> {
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
        token: NODE_TOKEN_A,
        projects: [{ projectId: "project-a", name: "Project A" }]
      },
      {
        nodeId: "node-b",
        name: "Node B",
        endpoint: "http://127.0.0.1:9002/mcp",
        token: NODE_TOKEN_B,
        projects: [{ projectId: "project-b", name: "Project B" }]
      }
    ],
    ...overrides
  };
}

function singleNode(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    mode: "hub",
    auth: { mode: "bearer", token: HUB_TOKEN },
    nodes: [
      {
        nodeId: "node-a",
        name: "Node A",
        endpoint: "http://127.0.0.1:9001/mcp",
        token: NODE_TOKEN_A,
        projects: [{ projectId: "project-a", name: "Project A" }],
        ...overrides
      }
    ]
  };
}

function expectValidationError(value: unknown, pattern: RegExp): string {
  let message = "";
  let failed = false;
  try {
    validateHubConfigValue(value);
  } catch (error) {
    failed = true;
    message = error instanceof Error ? error.message : String(error);
  }
  expect(failed).toBe(true);
  expect(message).toMatch(pattern);
  expect(message).not.toContain(NODE_TOKEN_A);
  expect(message).not.toContain(NODE_TOKEN_B);
  expect(message).not.toContain(HUB_TOKEN);
  return message;
}

async function writeHubConfig(value: unknown): Promise<{ root: string; path: string }> {
  const root = await tempDir();
  const path = join(root, "hub.config.json");
  await writeJson(path, value);
  return { root, path };
}

function expectLoadError(
  path: string,
  pattern: RegExp,
  env: NodeJS.ProcessEnv = {},
  extraArgs: string[] = []
): void {
  let message = "";
  let failed = false;
  try {
    loadHubConfig(["--config", path, ...extraArgs], env);
  } catch (error) {
    failed = true;
    message = error instanceof Error ? error.message : String(error);
  }
  expect(failed).toBe(true);
  expect(message).toMatch(pattern);
}

afterAll(async () => {
  await Promise.all(tempDirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("Hub configuration validation", () => {
  it("loads a strict protected Hub config with global project IDs and no backend credentials", async () => {
    const { path } = await writeHubConfig(validHubConfig());
    const config = loadHubConfig(["--config", path], {});
    expect(config.mode).toBe("hub");
    expect(config.server).toMatchObject({
      host: "127.0.0.1",
      port: 8788,
      allowedHosts: ["127.0.0.1", "localhost"]
    });
    expect(config.auth).toEqual({ mode: "bearer", token: HUB_TOKEN });
    expect(config.nodes).toEqual([
      {
        nodeId: "node-a",
        name: "Node A",
        endpoint: "http://127.0.0.1:9001/mcp",
        token: NODE_TOKEN_A,
        projects: [{ projectId: "project-a", name: "Project A" }]
      },
      {
        nodeId: "node-b",
        name: "Node B",
        endpoint: "http://127.0.0.1:9002/mcp",
        token: NODE_TOKEN_B,
        projects: [{ projectId: "project-b", name: "Project B" }]
      }
    ]);
    expect(config.instructions.source).toBe("default");
    expect(config.instructions.text).toMatch(/global projectId|multi-node/i);
  });

  it("supports OAuth resource-server auth and strict IPv6 loopback endpoints", () => {
    const value = validHubConfig({
      auth: {
        mode: "oauth2",
        resource: "https://mcp.example.com/mcp",
        authorizationServers: ["https://auth.example.com/"],
        audience: "https://mcp.example.com/mcp",
        requiredScopes: ["gateway.use"],
        allowedSubjects: [
          { issuer: "https://auth.example.com/", subject: "owner-1" }
        ]
      },
      nodes: [
        {
          nodeId: "node-a",
          name: "Node A",
          endpoint: "http://[::1]:9001/mcp",
          token: NODE_TOKEN_A,
          projects: [{ projectId: "project-a", name: "Project A" }]
        }
      ]
    });
    const validated = validateHubConfigValue(value);
    expect(validated.auth.mode).toBe("oauth2");
    expect(validated.nodes[0]?.endpoint).toBe("http://[::1]:9001/mcp");
  });

  it("keeps standalone configs and Hub configs mutually exclusive", async () => {
    const root = await tempDir();
    const projectDir = await makeProjectDir(root);
    const nodeConfigPath = join(root, "gateway.config.json");
    await writeJson(nodeConfigPath, validConfigObject({ projectDir }));
    const hubConfigPath = join(root, "hub.config.json");
    await writeJson(hubConfigPath, validHubConfig());

    expectLoadError(nodeConfigPath, /mode|hub|invalid/i);

    vi.stubEnv("OPENCODE_SERVER_PASSWORD", BACKEND_PASSWORD);
    try {
      expect(() => loadConfig(["--config", hubConfigPath])).toThrow(
        /config|mode|unrecognized|invalid/i
      );
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("rejects legacy permissions and unknown Hub keys instead of silently reinterpreting them", () => {
    expectValidationError(
      singleNode({
        projects: [
          {
            projectId: "project-a",
            name: "Project A",
            permissions: [{ action: "*", resource: "*", effect: "allow" }]
          }
        ]
      }),
      /invalid hub configuration|unrecognized|permissions/i
    );
    for (const extra of [
      { opencode: { baseUrl: "http://127.0.0.1:4096" } },
      { projects: [{ id: "x", name: "X", directory: "/tmp" }] },
      { mode: "standalone" }
    ]) {
      expectValidationError(
        { ...validHubConfig(), ...extra },
        /invalid hub configuration|unrecognized|mode/i
      );
    }
  });

  it("requires a protected regular config file", async () => {
    const root = await tempDir();
    const unprotected = join(root, "unprotected.json");
    await writeUnprotectedJson(unprotected, validHubConfig());
    expectLoadError(unprotected, /permission|acl|private|protect/i);
  });

  it("rejects duplicate node IDs, endpoints, ports, tokens and global project IDs", () => {
    const duplicate = (nodes: unknown[]) =>
      expectValidationError(
        validHubConfig({ nodes }),
        /duplicate|distinct/i
      );
    const nodeA = {
      nodeId: "node-a",
      name: "Node A",
      endpoint: "http://127.0.0.1:9001/mcp",
      token: NODE_TOKEN_A,
      projects: [{ projectId: "project-a", name: "Project A" }]
    };
    const nodeB = {
      nodeId: "node-b",
      name: "Node B",
      endpoint: "http://127.0.0.1:9002/mcp",
      token: NODE_TOKEN_B,
      projects: [{ projectId: "project-b", name: "Project B" }]
    };

    duplicate([nodeA, { ...nodeB, nodeId: "node-a" }]);
    duplicate([nodeA, { ...nodeB, endpoint: nodeA.endpoint }]);
    duplicate([nodeA, { ...nodeB, endpoint: "http://127.0.0.2:9001/mcp" }]);
    duplicate([nodeA, { ...nodeB, token: NODE_TOKEN_A }]);
    duplicate([
      { ...nodeA, token: HUB_TOKEN },
      nodeB
    ]);
    duplicate([
      nodeA,
      {
        ...nodeB,
        projects: [{ projectId: "project-a", name: "Project B" }]
      }
    ]);

    const message = expectValidationError(
      singleNode({ token: "WEAK_NODE_SECRET_SENTINEL" }),
      /token|32|ascii/i
    );
    expect(message).not.toContain("WEAK_NODE_SECRET_SENTINEL");
  });

  it("rejects remote, non-canonical, credential-bearing and query/fragment node endpoints", () => {
    const badEndpoints = [
      "http://example.com:9001/mcp",
      "https://127.0.0.1:9001/mcp",
      "http://localhost.evil.example:9001/mcp",
      "http://127.0.0.1.evil.example:9001/mcp",
      "http://127.evil.example:9001/mcp",
      "http://user:pass@127.0.0.1:9001/mcp",
      "http://127.0.0.1:9001/mcp?x=1",
      "http://127.0.0.1:9001/mcp#frag",
      "http://127.0.0.1:9001/other",
      "http://127.0.0.1/mcp",
      "http://127.0.0.1:9001/mcp/",
      "HTTP://127.0.0.1:9001/mcp",
      "http://127.0.0.1:9001/%6dcp",
      "http://127.0.0.1:9001/mcp "
    ];
    for (const endpoint of badEndpoints) {
      expectValidationError(singleNode({ endpoint }), /endpoint|loopback|url|mcp/i);
    }
  });

  it("bounds node/project counts and display identifiers", () => {
    const tooManyNodes = Array.from({ length: 17 }, (_, index) => ({
      nodeId: `node-${index}`,
      name: `Node ${index}`,
      endpoint: `http://127.0.0.1:${9100 + index}/mcp`,
      token: `node-token-${index}-${"x".repeat(48)}`,
      projects: [{ projectId: `project-${index}`, name: `Project ${index}` }]
    }));
    expectValidationError(validHubConfig({ nodes: tooManyNodes }), /at most 16 nodes/i);

    const tooManyProjects = Array.from({ length: 129 }, (_, index) => ({
      projectId: `project-${index}`,
      name: `Project ${index}`
    }));
    expectValidationError(
      singleNode({ projects: tooManyProjects }),
      /project limit|total projects/i
    );
    expectValidationError(singleNode({ projects: [] }), /at least one project/i);
    expectValidationError(
      singleNode({ name: "bad\u0000name" }),
      /printable|invalid hub configuration/i
    );
    expectValidationError(singleNode({ nodeId: "../node" }), /nodeid/i);
    expectValidationError(
      singleNode({ projects: [{ projectId: "../project", name: "Project" }] }),
      /projectid/i
    );
  });

  it("keeps Hub server bind loopback and rejects standalone env/CLI overrides", async () => {
    const { path: badHostPath } = await writeHubConfig(
      validHubConfig({
        server: { host: "0.0.0.0", port: 8788, allowedHosts: ["127.0.0.1"] }
      })
    );
    expectLoadError(badHostPath, /loopback/i);

    const { path: validPath } = await writeHubConfig(validHubConfig());
    expect(() =>
      loadHubConfig(
        ["--config", validPath, "--opencode-url", "http://127.0.0.1:4096"],
        {}
      )
    ).toThrow(/unknown|disallowed|opencode-url/i);
    expect(() => loadHubConfig(["--config", validPath, "--token", HUB_TOKEN], {})).toThrow(
      /token|legacy|disallowed/i
    );
    for (const envKey of [
      "OPENCODE_GATEWAY_TOKEN",
      "OPENCODE_GATEWAY_CONFIG",
      "OPENCODE_SERVER_PASSWORD",
      "OPENCODE_BASE_URL"
    ]) {
      expect(() =>
        loadHubConfig(["--config", validPath], { [envKey]: "env-secret-sentinel" })
      ).toThrow(/standalone|not used by Hub/i);
    }
    expect(() =>
      loadHubConfig(["--config", validPath], { OPENCODE_BRIDGE_TOKEN: "x" })
    ).toThrow(/legacy|migrat/i);
    const envPathConfig = loadHubConfig([], { OPENCODE_HUB_CONFIG: validPath });
    expect(envPathConfig.nodes).toHaveLength(2);
  });

  it("rejects OAuth configuration mistakes and weak Hub auth tokens", () => {
    expectValidationError(
      validHubConfig({ auth: { mode: "bearer", token: "too-short" } }),
      /token|32/i
    );
    expectValidationError(
      validHubConfig({
        auth: { mode: "oauth2", resource: "https://mcp.example.com/mcp" }
      }),
      /authorization|oauth/i
    );
  });

  it("builds a neutral protected init skeleton with a generated Hub secret and no implicit node routes", () => {
    const initial = buildInitialHubConfigObject();
    expect(initial).toMatchObject({ mode: "hub", readOnly: true, nodes: [] });
    const parsed = initial as { auth: { token: string }; nodes: unknown[] };
    expect(parsed.nodes).toEqual([]);
    expect(parsed.auth.token).toMatch(/^[0-9a-f]{64}$/);
  });

  it("keeps the public Hub example config valid and placeholder-only", () => {
    const example = JSON.parse(
      readFileSync(join(repoRoot, "hub.config.example.json"), "utf8")
    ) as unknown;
    const validated = validateHubConfigValue(example);
    expect(validated.nodes).toHaveLength(1);
    expect((example as { readOnly?: unknown }).readOnly).toBe(true);
    expect(JSON.stringify(example)).toMatch(/REPLACE_WITH_/);
    expect(JSON.stringify(example)).not.toMatch(/auth0|password|C:\\\\Users|\/home\//i);
  });

  it("requires literal loopback IP endpoints and rejects self-route port conflicts", async () => {
    expectValidationError(
      singleNode({ endpoint: "http://localhost:9001/mcp" }),
      /endpoint|loopback/i
    );
    expectValidationError(
      singleNode({ endpoint: "http://[::ffff:127.0.0.1]:9001/mcp" }),
      /endpoint|loopback|canonical/i
    );
    expectValidationError(
      validHubConfig({
        server: { host: "127.0.0.1", port: 9001, allowedHosts: ["127.0.0.1"] },
        nodes: [
          {
            nodeId: "self-route",
            name: "Self route",
            endpoint: "http://127.0.0.1:9001/mcp",
            token: NODE_TOKEN_A,
            projects: [{ projectId: "project-a", name: "Project A" }]
          }
        ]
      }),
      /port|overlap|self|hub/i
    );

    const { path } = await writeHubConfig(validHubConfig());
    expectLoadError(path, /port|overlap|self|hub/i, {}, ["--port", "9001"]);
    expectLoadError(path, /port|overlap|self|hub/i, { OPENCODE_HUB_PORT: "9001" });
  });

  it("defaults readOnly to true, preserves explicit writable false and rejects non-booleans", () => {
    const defaulted = validateHubConfigValue(validHubConfig());
    expect(defaulted.readOnly).toBe(true);
    const writable = validateHubConfigValue(validHubConfig({ readOnly: false }));
    expect(writable.readOnly).toBe(false);
    expectValidationError(
      validHubConfig({ readOnly: "false" }),
      /readOnly|boolean|invalid hub configuration/i
    );
  });

  it("rejects unsafe bearer token characters for node and Hub tokens without echoing them", () => {
    const escapedBackslash = `${"A".repeat(16)}\\${"B".repeat(16)}`;
    const escapedQuote = `${"C".repeat(16)}"${"D".repeat(16)}`;
    for (const token of [escapedBackslash, escapedQuote]) {
      const nodeMessage = expectValidationError(
        singleNode({ token }),
        /token|ascii|alphabet|invalid/i
      );
      expect(nodeMessage).not.toContain(token);
      const hubMessage = expectValidationError(
        validHubConfig({ auth: { mode: "bearer", token } }),
        /token|ascii|alphabet|invalid/i
      );
      expect(hubMessage).not.toContain(token);
    }
  });

  it("rejects configs whose worst-case aggregate list_projects envelope would exceed 256 KiB", () => {
    const longName = "漢".repeat(128);
    const longNodeId = (prefix: string) => `${prefix}${"_".repeat(64 - prefix.length)}`;
    const longProjectId = (prefix: string) => `${prefix}${"_".repeat(64 - prefix.length)}`;
    const nodes = Array.from({ length: 16 }, (_, nodeIndex) => {
      const nodeId = longNodeId(`node${nodeIndex}`);
      return {
        nodeId,
        name: longName,
        endpoint: `http://127.0.0.1:${9100 + nodeIndex}/mcp`,
        token: `node-token-${nodeIndex}-${"x".repeat(48)}`,
        projects: Array.from({ length: 8 }, (_, projectIndex) => ({
          projectId: longProjectId(`project${nodeIndex}x${projectIndex}`),
          name: longName
        }))
      };
    });
    const message = expectValidationError(
      validHubConfig({ nodes }),
      /aggregate|output|256|size|large|bound/i
    );
    expect(message).not.toContain("node-token-");

    const maxAllowedSingle = validateHubConfigValue(
      singleNode({
        nodeId: longNodeId("node"),
        name: longName,
        projects: [
          { projectId: longProjectId("project"), name: longName }
        ]
      })
    );
    expect(maxAllowedSingle.nodes[0]?.name).toBe(longName);

    const maxCountsShortNames = Array.from({ length: 16 }, (_, nodeIndex) => ({
      nodeId: `n${nodeIndex}`,
      name: `N${nodeIndex}`,
      endpoint: `http://127.0.0.1:${9200 + nodeIndex}/mcp`,
      token: `short-node-token-${nodeIndex}-${"y".repeat(48)}`,
      projects: Array.from({ length: 8 }, (_, projectIndex) => ({
        projectId: `p${nodeIndex}x${projectIndex}`,
        name: `P${nodeIndex}x${projectIndex}`
      }))
    }));
    expect(validateHubConfigValue(validHubConfig({ nodes: maxCountsShortNames })).nodes).toHaveLength(16);
  });

  it("rejects configured operator display data containing known tokens or endpoints without echoing secrets", () => {
    const nameMessage = expectValidationError(
      singleNode({ name: `Operator ${NODE_TOKEN_A}` }),
      /display|protected|secret|token/i
    );
    expect(nameMessage).not.toContain(NODE_TOKEN_A);
    const projectMessage = expectValidationError(
      singleNode({
        projects: [
          { projectId: "project-a", name: `Leak ${HUB_TOKEN}` }
        ]
      }),
      /display|protected|secret|token/i
    );
    expect(projectMessage).not.toContain(HUB_TOKEN);
    const endpointMessage = expectValidationError(
      singleNode({ name: "Leak http://127.0.0.1:9001/mcp" }),
      /display|protected|secret|endpoint/i
    );
    expect(endpointMessage).not.toContain("http://127.0.0.1:9001/mcp");
  });
});
