import { afterEach, describe, expect, it } from "vitest";
import type { HubConfig } from "../../src/hub/config.js";
import { HubRuntime, type HubRuntimeOptions } from "../../src/hub/runtime.js";
import {
  jsonRpcSuccess,
  startFakeNode,
  toolErrorBody,
  toolSuccessBody,
  VALID_INITIALIZE_RESULT
} from "./fake-node.js";
import { freePort } from "../stage1/helpers.js";
import { makeRuntimeHubConfig } from "./helpers.js";

type FakeHandle = Awaited<ReturnType<typeof startFakeNode>>;
type FakeNodeTools = {
  health?: () => unknown;
  projects?: () => unknown;
};
const handles: FakeHandle[] = [];
const runtimes: HubRuntime[] = [];

afterEach(async () => {
  while (runtimes.length > 0) runtimes.pop()!.close();
  while (handles.length > 0) await handles.pop()!.close();
});

const NODE_HEALTH_OK = {
  ok: true,
  gateway: { name: "opencode-mcp-gateway", version: "0.1.0" },
  authMode: "bearer",
  backend: { available: true, compatible: true, version: "2.6.7" },
  capabilities: [],
  verification: { windowsLive: [], ciOnly: [], pending: [] },
  limitations: [],
  projectCount: 1
};

function toolCallHandler(
  nodeToken: string,
  tools: FakeNodeTools,
  configuredProjects: Array<{ projectId: string; name: string }>
): NonNullable<Parameters<typeof startFakeNode>[0]["toolCall"]> {
  return (body) => {
    void nodeToken;
    const params = (body.params ?? {}) as {
      name?: string;
      arguments?: Record<string, unknown>;
    };
    if (params.name === "bridge_health") {
      const value = tools.health?.() ?? NODE_HEALTH_OK;
      return { body: jsonRpcSuccess(body.id, toolSuccessBody(value)) };
    }
    if (params.name === "list_projects") {
      const value = tools.projects?.() ?? {
        projects: configuredProjects.map((project) => ({
          id: project.projectId,
          name: project.name,
          available: true
        }))
      };
      return { body: jsonRpcSuccess(body.id, toolSuccessBody(value)) };
    }
    return { body: jsonRpcSuccess(body.id, toolErrorBody("SCOPE", "unexpected")) };
  };
}

async function makeRuntime(
  specs: Array<{
    projects: Array<{ projectId: string; name: string }>;
    token?: string;
    initialize?: NonNullable<Parameters<typeof startFakeNode>[0]["initialize"]>;
    tools?: FakeNodeTools;
    endpoint?: string;
  }>,
  options: HubRuntimeOptions = {}
): Promise<{ runtime: HubRuntime; fakeNodes: Array<FakeHandle | undefined>; config: HubConfig }> {
  const fakeNodes: Array<FakeHandle | undefined> = [];
  const nodes = [];
  for (let index = 0; index < specs.length; index += 1) {
    const spec = specs[index]!;
    const token = spec.token ?? `node-token-${index}-${"x".repeat(48)}`;
    let fake: FakeHandle | undefined;
    let endpoint = spec.endpoint;
    if (!endpoint) {
      fake = await startFakeNode({
        token,
        initialize: spec.initialize,
        toolCall: toolCallHandler(token, spec.tools ?? {}, spec.projects)
      });
      handles.push(fake);
      fakeNodes.push(fake);
      endpoint = fake.url;
    } else {
      fakeNodes.push(undefined);
    }
    nodes.push({
      nodeId: `node-${index + 1}`,
      name: `Node ${index + 1}`,
      endpoint,
      token,
      projects: spec.projects
    });
  }
  const config = await makeRuntimeHubConfig({ nodes });
  const runtime = new HubRuntime(config, options);
  runtimes.push(runtime);
  return { runtime, fakeNodes, config };
}

describe("Hub health and project aggregation edge cases", () => {
  it("ignores extra node project IDs and fails closed for duplicate, missing, malformed and secret-bearing project lists", async () => {
    const { runtime, config } = await makeRuntime([
      {
        projects: [
          { projectId: "alpha-one", name: "Alpha One" },
          { projectId: "alpha-two", name: "Alpha Two" }
        ],
        tools: {
          projects: () => ({
            projects: [
              { id: "alpha-one", name: "Node-supplied alpha", available: true },
              { id: "extra-node-project", name: "Not in Hub allowlist", available: true }
            ]
          })
        }
      },
      {
        projects: [{ projectId: "beta-one", name: "Beta One" }],
        tools: {
          projects: () => ({
            projects: [{ id: "beta-one", name: "Beta", available: true }]
          })
        }
      }
    ]);
    const projects = await runtime.listProjects();
    expect(projects.projects).toEqual([
      {
        id: "alpha-one",
        name: "Alpha One",
        available: true,
        nodeId: "node-1",
        nodeName: "Node 1",
        status: "available",
        issue: null
      },
      {
        id: "alpha-two",
        name: "Alpha Two",
        available: false,
        nodeId: "node-1",
        nodeName: "Node 1",
        status: "limited",
        issue: "project_missing"
      },
      {
        id: "beta-one",
        name: "Beta One",
        available: true,
        nodeId: "node-2",
        nodeName: "Node 2",
        status: "available",
        issue: null
      }
    ]);
    expect(projects.partial).toBe(true);
    expect(projects.nodes).toEqual([
      {
        nodeId: "node-1",
        nodeName: "Node 1",
        status: "limited",
        projectCount: 2,
        availableProjectCount: 1,
        issue: "project_missing"
      },
      {
        nodeId: "node-2",
        nodeName: "Node 2",
        status: "available",
        projectCount: 1,
        availableProjectCount: 1,
        issue: null
      }
    ]);
    expect(JSON.stringify(projects)).not.toContain("extra-node-project");
    expect(JSON.stringify(projects)).not.toContain(config.nodes[0]!.token);
    const degradedHealth = await runtime.getHealth();
    expect(degradedHealth.status).toBe("degraded");
    expect(degradedHealth.nodes[0]).toMatchObject({
      status: "degraded",
      failureCategory: "project_missing"
    });
    expect(degradedHealth.nodes[1]).toMatchObject({ status: "ok" });

    const duplicate = await makeRuntime([
      {
        projects: [{ projectId: "dup-project", name: "Duplicate Project" }],
        tools: {
          projects: () => ({
            projects: [
              { id: "dup-project", name: "One", available: true },
              { id: "dup-project", name: "Two", available: true }
            ]
          })
        }
      }
    ]);
    const duplicateResult = await duplicate.runtime.listProjects();
    expect(duplicateResult.projects[0]).toMatchObject({
      id: "dup-project",
      available: false,
      status: "limited",
      issue: "duplicate_project_entry"
    });
    expect(duplicateResult.partial).toBe(true);
    expect((await duplicate.runtime.getHealth()).nodes[0]).toMatchObject({
      status: "degraded",
      failureCategory: "duplicate_project_entry"
    });

    const malformed = await makeRuntime([
      {
        projects: [{ projectId: "bad-project", name: "Bad Project" }],
        tools: {
          projects: () => ({
            projects: [
              { id: "bad-project", name: 123, available: true },
              { id: "bad-project", name: "extra", available: true, raw: "secret" }
            ]
          })
        }
      }
    ]);
    const malformedResult = await malformed.runtime.listProjects();
    expect(malformedResult.projects[0]).toMatchObject({
      id: "bad-project",
      available: false,
      status: "limited",
      issue: "project_list_invalid"
    });
    expect((await malformed.runtime.getHealth()).nodes[0]).toMatchObject({
      status: "degraded",
      failureCategory: "project_list_invalid"
    });

    const secretNodeToken = "secret-project-node-token-0123456789abcdef";
    const secretProjects = await makeRuntime([
      {
        token: secretNodeToken,
        projects: [{ projectId: "secret-project", name: "Secret Project" }],
        tools: {
          projects: () => ({
            projects: [
              {
                id: "secret-project",
                name: `leak ${secretNodeToken}`,
                available: true
              }
            ]
          })
        }
      }
    ]);
    const secretResult = await secretProjects.runtime.listProjects();
    expect(secretResult.projects[0]).toMatchObject({
      id: "secret-project",
      available: false,
      status: "limited",
      issue: "project_list_invalid"
    });
    expect(JSON.stringify(secretResult)).not.toContain(secretNodeToken);
  });

  it("reports offline, auth, incompatibility, timeout and tool-error categories safely", async () => {
    const closedPort = await freePort();
    const offline = await makeRuntime([
      {
        projects: [{ projectId: "offline-project", name: "Offline" }],
        endpoint: `http://127.0.0.1:${closedPort}/mcp`
      },
      {
        projects: [{ projectId: "auth-project", name: "Auth" }],
        token: "right-token-0123456789abcdef0123456789abcdef",
        tools: {
          projects: () => ({ projects: [] })
        }
      }
    ]);
    // Change the configured token for node-2 after creating? Instead build separately below.
    const offlineResult = await offline.runtime.listProjects();
    expect(offlineResult.projects[0]).toMatchObject({
      available: false,
      status: "offline",
      issue: "node_unreachable"
    });
    expect(JSON.stringify(offlineResult)).not.toContain(`127.0.0.1:${closedPort}`);

    const authFake = await startFakeNode({
      token: "real-node-token-0123456789abcdef0123456789abcdef"
    });
    handles.push(authFake);
    const authConfig = await makeRuntimeHubConfig({
      nodes: [
        {
          nodeId: "auth-node",
          name: "Auth Node",
          endpoint: authFake.url,
          token: "wrong-node-token-0123456789abcdef0123456789abcdef",
          projects: [{ projectId: "auth-project", name: "Auth Project" }]
        }
      ]
    });
    const authRuntime = new HubRuntime(authConfig);
    runtimes.push(authRuntime);
    const authResult = await authRuntime.listProjects();
    expect(authResult.projects[0]).toMatchObject({
      available: false,
      status: "offline",
      issue: "node_auth_failed"
    });
    expect(JSON.stringify(authResult)).not.toContain(
      "wrong-node-token-0123456789abcdef0123456789abcdef"
    );

    const incompatible = await makeRuntime([
      {
        projects: [{ projectId: "incompatible-project", name: "Incompatible" }],
        initialize: (body) => ({
          body: jsonRpcSuccess(body.id, {
            ...VALID_INITIALIZE_RESULT,
            serverInfo: { name: "other", version: "0.1.0" }
          })
        })
      }
    ]);
    const incompatibleResult = await incompatible.runtime.listProjects();
    expect(incompatibleResult.projects[0]).toMatchObject({
      available: false,
      status: "offline",
      issue: "node_incompatible"
    });

    const timeout = await makeRuntime(
      [
        {
          projects: [{ projectId: "timeout-project", name: "Timeout" }],
          initialize: (body) => ({
            body: jsonRpcSuccess(body.id, VALID_INITIALIZE_RESULT),
            delayMs: 300
          })
        }
      ],
      { probeDeadlineMs: 60 }
    );
    const timeoutResult = await timeout.runtime.listProjects();
    expect(timeoutResult.projects[0]).toMatchObject({
      available: false,
      status: "offline",
      issue: "node_timeout"
    });

    const toolError = await makeRuntime([
      {
        projects: [{ projectId: "error-project", name: "Error Project" }]
      }
    ]);
    const errorFake = toolError.fakeNodes[0]!;
    errorFake.requests.length = 0;
    // Override behavior is not available after creation; use a dedicated fake below.
    const errorNodeToken = "error-node-token-0123456789abcdef0123456789abcdef";
    const errorNode = await startFakeNode({
      token: errorNodeToken,
      toolCall: (body) => {
        const params = (body.params ?? {}) as { name?: string };
        if (params.name === "list_projects") {
          return {
            body: jsonRpcSuccess(
              body.id,
              toolErrorBody("UNKNOWN", "Node project list failed", false)
            )
          };
        }
        return {
          body: jsonRpcSuccess(body.id, toolSuccessBody(NODE_HEALTH_OK))
        };
      }
    });
    handles.push(errorNode);
    const errorConfig = await makeRuntimeHubConfig({
      nodes: [
        {
          nodeId: "error-node",
          name: "Error Node",
          endpoint: errorNode.url,
          token: errorNodeToken,
          projects: [{ projectId: "error-project", name: "Error Project" }]
        }
      ]
    });
    const errorRuntime = new HubRuntime(errorConfig);
    runtimes.push(errorRuntime);
    const errorResult = await errorRuntime.listProjects();
    expect(errorResult.projects[0]).toMatchObject({
      available: false,
      status: "limited",
      issue: "node_project_list_error"
    });
  });

  it("aggregates health as unavailable when no node is healthy and rejects malformed or secret-bearing node health evidence", async () => {
    const secretNodeToken = "secret-node-token-0123456789abcdef0123456789abcdef";
    const secretFake = await startFakeNode({
      token: secretNodeToken,
      toolCall: (body) => {
        const params = (body.params ?? {}) as { name?: string };
        if (params.name === "bridge_health") {
          return {
            body: jsonRpcSuccess(
              body.id,
              toolSuccessBody({
                ...NODE_HEALTH_OK,
                backend: {
                  available: true,
                  compatible: true,
                  version: `2.6.7 ${secretNodeToken}`
                }
              })
            )
          };
        }
        return { body: jsonRpcSuccess(body.id, toolSuccessBody({ projects: [] })) };
      }
    });
    handles.push(secretFake);
    const secretConfig = await makeRuntimeHubConfig({
      nodes: [
        {
          nodeId: "secret-node",
          name: "Secret Node",
          endpoint: secretFake.url,
          token: secretNodeToken,
          projects: [{ projectId: "secret-project", name: "Secret" }]
        }
      ]
    });
    const secretRuntime = new HubRuntime(secretConfig);
    runtimes.push(secretRuntime);
    const secretHealth = await secretRuntime.getHealth();
    expect(secretHealth.status).toBe("unavailable");
    expect(secretHealth.nodes[0]).toMatchObject({
      nodeId: "secret-node",
      status: "degraded",
      reachable: true,
      authenticated: true,
      compatible: true,
      backend: null,
      failureCategory: "node_protocol"
    });
    expect(JSON.stringify(secretHealth)).not.toContain(secretNodeToken);

    const malformedFake = await startFakeNode({
      token: "malformed-token-0123456789abcdef0123456789abcdef",
      toolCall: (body) => {
        const params = (body.params ?? {}) as { name?: string };
        if (params.name === "bridge_health") {
          return {
            body: jsonRpcSuccess(
              body.id,
              toolSuccessBody({ ...NODE_HEALTH_OK, extraField: "not allowed" })
            )
          };
        }
        return { body: jsonRpcSuccess(body.id, toolSuccessBody({ projects: [] })) };
      }
    });
    handles.push(malformedFake);
    const malformedConfig = await makeRuntimeHubConfig({
      nodes: [
        {
          nodeId: "malformed-node",
          name: "Malformed Node",
          endpoint: malformedFake.url,
          token: "malformed-token-0123456789abcdef0123456789abcdef",
          projects: [{ projectId: "malformed-project", name: "Malformed" }]
        }
      ]
    });
    const malformedRuntime = new HubRuntime(malformedConfig);
    runtimes.push(malformedRuntime);
    const malformedHealth = await malformedRuntime.getHealth();
    expect(malformedHealth.status).toBe("unavailable");
    expect(malformedHealth.nodes[0]).toMatchObject({
      status: "degraded",
      backend: null,
      failureCategory: "node_protocol"
    });

    const unavailable = await makeRuntime(
      [
        {
          projects: [{ projectId: "backend-down", name: "Backend Down" }],
          tools: {
            health: () => ({
              ...NODE_HEALTH_OK,
              backend: { available: false, compatible: false }
            })
          }
        },
        {
          projects: [{ projectId: "incompatible-backend", name: "Backend Incompatible" }],
          tools: {
            health: () => ({
              ...NODE_HEALTH_OK,
              backend: { available: true, compatible: false }
            })
          }
        }
      ]
    );
    const health = await unavailable.runtime.getHealth();
    expect(health.status).toBe("unavailable");
    expect(health.summary).toEqual({
      nodeCount: 2,
      healthyNodeCount: 0,
      degradedNodeCount: 2,
      unavailableNodeCount: 0,
      projectCount: 2
    });
    expect(health.nodes[0]).toMatchObject({
      status: "degraded",
      backend: { available: false, compatible: false, version: null },
      failureCategory: "backend_unavailable"
    });
    expect(health.nodes[1]).toMatchObject({
      status: "degraded",
      backend: { available: true, compatible: false, version: null },
      failureCategory: "backend_incompatible"
    });
    expect(health.capabilities.every((capability) => !capability.available || capability.id === "hub_routing" || capability.id === "project_registry")).toBe(true);
    expect(health.verification.liveHubAcceptance).toBe("not_claimed");
  });

  it("requires backend readiness for project availability and probes each node once in getStatus", async () => {
    const unhealthy = await makeRuntime([
      {
        projects: [{ projectId: "project-down", name: "Project Down" }],
        tools: {
          health: () => ({
            ...NODE_HEALTH_OK,
            backend: { available: false, compatible: false }
          }),
          projects: () => ({
            projects: [
              { id: "project-down", name: "Project Down", available: true }
            ]
          })
        }
      }
    ]);
    const unhealthyStatus = await unhealthy.runtime.getStatus();
    expect(unhealthyStatus.health.status).toBe("unavailable");
    expect(unhealthyStatus.health.nodes[0]).toMatchObject({
      status: "degraded",
      failureCategory: "backend_unavailable",
      backend: { available: false, compatible: false, version: null }
    });
    expect(unhealthyStatus.projects.projects[0]).toMatchObject({
      id: "project-down",
      available: false,
      status: "limited",
      issue: "backend_unavailable"
    });
    expect(unhealthyStatus.projects.nodes[0]).toMatchObject({
      status: "limited",
      availableProjectCount: 0,
      issue: "backend_unavailable"
    });
    expect(unhealthyStatus.projects.partial).toBe(true);
    const unhealthyMethods = unhealthy.fakeNodes[0]!.requests.map(
      (request) => (request.body as { method?: string } | undefined)?.method
    );
    expect(unhealthyMethods.filter((method) => method === "initialize")).toHaveLength(1);
    expect(
      unhealthy.fakeNodes[0]!.requests.filter(
        (request) =>
          (request.body as { method?: string; params?: { name?: string } } | undefined)
            ?.method === "tools/call" &&
          (
            request.body as { params?: { name?: string } }
          ).params?.name === "list_projects"
      )
    ).toHaveLength(0);

    const healthy = await makeRuntime([
      {
        projects: [{ projectId: "project-up", name: "Project Up" }]
      }
    ]);
    const healthyStatus = await healthy.runtime.getStatus();
    expect(healthyStatus.health.status).toBe("ok");
    expect(healthyStatus.projects.projects[0]).toMatchObject({
      id: "project-up",
      available: true,
      status: "available"
    });
    expect(healthyStatus.projects.partial).toBe(false);
    expect(healthyStatus.health.nodes[0]).toMatchObject({
      status: "ok",
      failureCategory: null
    });
    const healthyMethods = healthy.fakeNodes[0]!.requests.map(
      (request) => (request.body as { method?: string } | undefined)?.method
    );
    expect(healthyMethods.filter((method) => method === "initialize")).toHaveLength(1);
    expect(healthyMethods.filter((method) => method === "tools/call")).toHaveLength(2);
  });
});
