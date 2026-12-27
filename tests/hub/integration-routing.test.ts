import { readFileSync } from "node:fs";
import { rename } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  rawHttpRequest,
  initializeBody,
  repoRoot
} from "../stage1/helpers.js";
import {
  startNodeGatewayForTest
} from "./helpers.js";
import {
  NODE_A_MESSAGE_SENTINEL,
  NODE_A_SESSION_SENTINEL,
  NODE_B_MESSAGE_SENTINEL,
  NODE_B_SESSION_SENTINEL,
  OVERLAP_MESSAGE_ID,
  OVERLAP_SESSION_ID,
  createTwoNodeFixture,
  type TwoNodeFixture
} from "./fixture.js";
import {
  HUB_TEST_TOKEN,
  NODE_A_TOKEN,
  NODE_B_TOKEN,
  callTool,
  expectSuccess,
  expectToolError
} from "./helpers.js";

const fixtures: TwoNodeFixture[] = [];

async function fixture(
  options: Parameters<typeof createTwoNodeFixture>[0] = {}
): Promise<TwoNodeFixture> {
  const created = await createTwoNodeFixture(options);
  fixtures.push(created);
  return created;
}

afterEach(async () => {
  while (fixtures.length > 0) {
    await fixtures.pop()!.close();
  }
});

type ContractFixture = {
  tools: Array<{
    name: string;
    inputSchema: unknown;
    annotations?: unknown;
  }>;
};

const baselineContract = JSON.parse(
  readFileSync(join(repoRoot, "tests", "fixtures", "mcp-tools-contract.json"), "utf8")
) as ContractFixture;

function assertNoHubSecrets(value: unknown, fixture: TwoNodeFixture): void {
  const serialized = JSON.stringify(value);
  for (const secret of [
    HUB_TEST_TOKEN,
    NODE_A_TOKEN,
    NODE_B_TOKEN,
    fixture.nodes[0].url,
    fixture.nodes[1].url,
    fixture.projectA,
    fixture.projectB
  ]) {
    expect(serialized).not.toContain(secret);
  }
}

describe("Hub integration routing and aggregation", () => {
  it("exposes the shared 18-tool catalog and Hub-owned initialize identity/instructions", async () => {
    const f = await fixture();
    const listed = await f.connection.client.listTools();
    expect(listed.tools).toHaveLength(18);
    const baselineByName = new Map(
      baselineContract.tools.map((tool) => [tool.name, tool])
    );
    for (const tool of listed.tools) {
      const expected = baselineByName.get(tool.name);
      expect(expected, tool.name).toBeDefined();
      expect(tool.inputSchema, tool.name).toEqual(expected?.inputSchema);
      expect(tool.annotations, tool.name).toEqual(expected?.annotations);
      expect("execution" in tool, tool.name).toBe(false);
    }
    expect(listed.tools.map((tool) => tool.name).sort()).toEqual(
      baselineContract.tools.map((tool) => tool.name).sort()
    );

    const initialize = await rawHttpRequest(f.hub.port, {
      method: "POST",
      path: "/mcp",
      headers: {
        authorization: `Bearer ${HUB_TEST_TOKEN}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream"
      },
      body: initializeBody()
    });
    expect(initialize.status).toBe(200);
    const parsed = JSON.parse(initialize.body) as {
      result: {
        serverInfo: { name: string; version: string };
        instructions: string;
      };
    };
    expect(parsed.result.serverInfo).toEqual({
      name: "opencode-chatgpt-bridge",
      version: "0.1.0"
    });
    expect(parsed.result.instructions).toMatch(/multi-node MCP Hub/i);
    expect(parsed.result.instructions).toMatch(/global projectId/i);
    expect(parsed.result.instructions).toMatch(/offline|partial/i);
    expect(parsed.result.instructions).toMatch(/requestId/i);
    expect(parsed.result.instructions).not.toContain("fixture node instructions");
    assertNoHubSecrets(parsed.result.instructions, f);
  });

  it("keeps public liveness minimal and requires Hub auth distinct from node tokens", async () => {
    const f = await fixture();
    const health = await rawHttpRequest(f.hub.port, { path: "/health" });
    expect(health.status).toBe(200);
    expect(JSON.parse(health.body)).toEqual({ ok: true });

    for (const token of [undefined, NODE_A_TOKEN, NODE_B_TOKEN, "wrong-token"]) {
      const response = await rawHttpRequest(f.hub.port, {
        method: "POST",
        path: "/mcp",
        headers: {
          ...(token ? { authorization: `Bearer ${token}` } : {}),
          "content-type": "application/json",
          accept: "application/json, text/event-stream"
        },
        body: initializeBody()
      });
      expect(response.status, String(token)).toBe(401);
    }
    const metadata = await rawHttpRequest(f.hub.port, {
      path: "/.well-known/oauth-protected-resource"
    });
    expect(metadata.status).toBe(404);
  });

  it("aggregates Hub health and list_projects deterministically with explicit offline fields and no secrets", async () => {
    const f = await fixture();
    const health = expectSuccess(
      await callTool(f.connection, "bridge_health", {})
    );
    expect(health).toMatchObject({
      ok: true,
      mode: "hub",
      authMode: "bearer",
      status: "ok",
      gateway: { name: "opencode-mcp-gateway-hub", version: "0.1.0" },
      summary: {
        nodeCount: 2,
        healthyNodeCount: 2,
        degradedNodeCount: 0,
        unavailableNodeCount: 0,
        projectCount: 2
      }
    });
    expect(health.nodes).toEqual([
      {
        nodeId: "node-alpha",
        nodeName: "Alpha Host",
        status: "ok",
        reachable: true,
        authenticated: true,
        compatible: true,
        version: "0.1.0",
        backend: { available: true, compatible: true, version: "2.6.7" },
        projectCount: 1,
        failureCategory: null
      },
      {
        nodeId: "node-beta",
        nodeName: "Beta Host",
        status: "ok",
        reachable: true,
        authenticated: true,
        compatible: true,
        version: "0.1.0",
        backend: { available: true, compatible: true, version: "2.6.7" },
        projectCount: 1,
        failureCategory: null
      }
    ]);
    expect(health.verification.windowsLive).toBeUndefined();
    expect(health.verification.liveHubAcceptance).toBe("not_claimed");
    expect(JSON.stringify(health.capabilities)).not.toContain('"live"');
    expect(JSON.stringify(health.limitations)).toMatch(/not live acceptance|staged live/i);
    assertNoHubSecrets(health, f);

    const projects = expectSuccess(
      await callTool(f.connection, "list_projects", {})
    );
    expect(projects).toEqual({
      projects: [
        {
          id: "project-alpha",
          name: "Alpha Hub Project",
          available: true,
          nodeId: "node-alpha",
          nodeName: "Alpha Host",
          status: "available",
          issue: null
        },
        {
          id: "project-beta",
          name: "Beta Hub Project",
          available: true,
          nodeId: "node-beta",
          nodeName: "Beta Host",
          status: "available",
          issue: null
        }
      ],
      partial: false,
      nodes: [
        {
          nodeId: "node-alpha",
          nodeName: "Alpha Host",
          status: "available",
          projectCount: 1,
          availableProjectCount: 1,
          issue: null
        },
        {
          nodeId: "node-beta",
          nodeName: "Beta Host",
          status: "available",
          projectCount: 1,
          availableProjectCount: 1,
          issue: null
        }
      ],
      limitations: []
    });
    expect(JSON.stringify(projects)).not.toContain("extra-hidden");
    assertNoHubSecrets(projects, f);
  });

  it("routes overlapping native session and message IDs strictly by projectId", async () => {
    const f = await fixture();
    const alphaSession = expectSuccess(
      await callTool(f.connection, "opencode_get_session", {
        projectId: "project-alpha",
        sessionId: OVERLAP_SESSION_ID
      })
    );
    const betaSession = expectSuccess(
      await callTool(f.connection, "opencode_get_session", {
        projectId: "project-beta",
        sessionId: OVERLAP_SESSION_ID
      })
    );
    expect(alphaSession.projectId).toBe("project-alpha");
    expect(alphaSession.session).toMatchObject({
      sessionId: OVERLAP_SESSION_ID,
      projectId: "project-alpha",
      title: NODE_A_SESSION_SENTINEL
    });
    expect(betaSession.projectId).toBe("project-beta");
    expect(betaSession.session).toMatchObject({
      sessionId: OVERLAP_SESSION_ID,
      projectId: "project-beta",
      title: NODE_B_SESSION_SENTINEL
    });
    expect(JSON.stringify(alphaSession)).not.toContain(NODE_B_SESSION_SENTINEL);
    expect(JSON.stringify(betaSession)).not.toContain(NODE_A_SESSION_SENTINEL);

    const alphaMessages = expectSuccess(
      await callTool(f.connection, "opencode_get_messages", {
        projectId: "project-alpha",
        sessionId: OVERLAP_SESSION_ID,
        limit: 10
      })
    );
    const betaMessages = expectSuccess(
      await callTool(f.connection, "opencode_get_messages", {
        projectId: "project-beta",
        sessionId: OVERLAP_SESSION_ID,
        limit: 10
      })
    );
    expect(alphaMessages).toMatchObject({
      projectId: "project-alpha",
      sessionId: OVERLAP_SESSION_ID
    });
    expect(alphaMessages.messages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          messageId: OVERLAP_MESSAGE_ID,
          text: NODE_A_MESSAGE_SENTINEL
        })
      ])
    );
    expect(JSON.stringify(alphaMessages)).not.toContain(NODE_B_MESSAGE_SENTINEL);
    expect(betaMessages.messages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          messageId: OVERLAP_MESSAGE_ID,
          text: NODE_B_MESSAGE_SENTINEL
        })
      ])
    );
    expect(JSON.stringify(betaMessages)).not.toContain(NODE_A_MESSAGE_SENTINEL);

    const alphaList = expectSuccess(
      await callTool(f.connection, "opencode_list_sessions", {
        projectId: "project-alpha"
      })
    );
    const betaList = expectSuccess(
      await callTool(f.connection, "opencode_list_sessions", {
        projectId: "project-beta"
      })
    );
    expect(alphaList.sessions.map((session: any) => session.title)).toEqual([
      NODE_A_SESSION_SENTINEL
    ]);
    expect(betaList.sessions.map((session: any) => session.title)).toEqual([
      NODE_B_SESSION_SENTINEL
    ]);
  });

  it("rejects unconfigured, extra-node and cross-project session access without exposing node details", async () => {
    const f = await fixture();
    for (const projectId of ["unknown-project", "extra-hidden"]) {
      const error = expectToolError(
        await callTool(f.connection, "opencode_list_sessions", { projectId }),
        "SCOPE"
      );
      expect(error.message).toMatch(/projectid/i);
      expect(JSON.stringify(error)).not.toContain(NODE_A_TOKEN);
    }

    const create = expectSuccess(
      await callTool(f.connection, "opencode_create_session", {
        projectId: "project-alpha",
        title: "Only alpha session",
        requestId: "req-alpha-only"
      })
    );
    const alphaOnlySessionId = create.session.sessionId as string;
    const foreign = await callTool(f.connection, "opencode_get_session", {
      projectId: "project-beta",
      sessionId: alphaOnlySessionId
    });
    expectToolError(foreign, ["NOT_FOUND", "SCOPE", "VALIDATION"]);
  });

  it("isolates an offline node, reports explicit partial state and recovers without rerouting", async () => {
    const f = await fixture();
    const projectAConfig = {
      id: "project-alpha",
      name: "Alpha Project",
      directory: f.projectA,
      allowAllSessions: true,
      readDenyPatterns: ["private/**"]
    };
    const extraConfig = {
      id: "extra-hidden",
      name: "Hidden Extra",
      directory: f.extraProject
    };
    const nodeAPort = f.nodes[0].port;
    await f.nodes[0].gateway.close();

    const alphaUnavailable = expectToolError(
      await callTool(f.connection, "opencode_get_session", {
        projectId: "project-alpha",
        sessionId: OVERLAP_SESSION_ID
      }),
      "UPSTREAM_UNAVAILABLE"
    );
    expect(alphaUnavailable.retryable).toBe(true);

    const betaStillWorks = expectSuccess(
      await callTool(f.connection, "opencode_get_session", {
        projectId: "project-beta",
        sessionId: OVERLAP_SESSION_ID
      })
    );
    expect(betaStillWorks.session.title).toBe(NODE_B_SESSION_SENTINEL);

    const projects = expectSuccess(
      await callTool(f.connection, "list_projects", {})
    );
    expect(projects.partial).toBe(true);
    expect(projects.limitations).toEqual(["some_nodes_or_projects_are_not_available"]);
    expect(projects.projects).toEqual([
      expect.objectContaining({
        id: "project-alpha",
        available: false,
        status: "offline",
        issue: "node_unreachable"
      }),
      expect.objectContaining({
        id: "project-beta",
        available: true,
        status: "available",
        issue: null
      })
    ]);
    expect(projects.nodes).toEqual([
      expect.objectContaining({
        nodeId: "node-alpha",
        status: "offline",
        availableProjectCount: 0,
        issue: "node_unreachable"
      }),
      expect.objectContaining({
        nodeId: "node-beta",
        status: "available",
        availableProjectCount: 1,
        issue: null
      })
    ]);

    const health = expectSuccess(
      await callTool(f.connection, "bridge_health", {})
    );
    expect(health.status).toBe("degraded");
    expect(health.summary).toMatchObject({
      nodeCount: 2,
      healthyNodeCount: 1,
      degradedNodeCount: 0,
      unavailableNodeCount: 1
    });
    expect(health.nodes[0]).toMatchObject({
      nodeId: "node-alpha",
      status: "unavailable",
      reachable: false,
      authenticated: false,
      compatible: false,
      failureCategory: "node_unreachable"
    });
    expect(health.nodes[1]).toMatchObject({ nodeId: "node-beta", status: "ok" });
    assertNoHubSecrets(health, f);
    assertNoHubSecrets(projects, f);

    const replacement = await startNodeGatewayForTest({
      root: f.root,
      backendUrl: f.backends[0].url,
      token: NODE_A_TOKEN,
      port: nodeAPort,
      projects: [projectAConfig, extraConfig]
    });
    try {
      const recovered = expectSuccess(
        await callTool(f.connection, "opencode_get_session", {
          projectId: "project-alpha",
          sessionId: OVERLAP_SESSION_ID
        })
      );
      expect(recovered.session.title).toBe(NODE_A_SESSION_SENTINEL);
      const recoveredHealth = expectSuccess(
        await callTool(f.connection, "bridge_health", {})
      );
      expect(recoveredHealth.status).toBe("ok");
      const recoveredProjects = expectSuccess(
        await callTool(f.connection, "list_projects", {})
      );
      expect(recoveredProjects.partial).toBe(false);
    } finally {
      await replacement.gateway.close();
    }
  });

  it("reports backend failure on one node as degraded without breaking the other node", async () => {
    const f = await fixture();
    f.backends[0].behavior.failInfoStatus = 503;
    const health = expectSuccess(
      await callTool(f.connection, "bridge_health", {})
    );
    expect(health.status).toBe("degraded");
    expect(health.nodes[0]).toMatchObject({
      nodeId: "node-alpha",
      status: "degraded",
      reachable: true,
      authenticated: true,
      compatible: true,
      backend: { available: false, compatible: false, version: null },
      failureCategory: "backend_unavailable"
    });
    expect(health.nodes[1]).toMatchObject({ nodeId: "node-beta", status: "ok" });
    const downProjects = expectSuccess(
      await callTool(f.connection, "list_projects", {})
    );
    expect(downProjects.projects[0]).toMatchObject({
      id: "project-alpha",
      available: false,
      status: "limited",
      issue: "backend_unavailable"
    });
    expect(downProjects.projects[1]).toMatchObject({
      id: "project-beta",
      available: true,
      status: "available"
    });
    expect(downProjects.nodes[0]).toMatchObject({
      nodeId: "node-alpha",
      status: "limited",
      availableProjectCount: 0,
      issue: "backend_unavailable"
    });
    expect(downProjects.partial).toBe(true);
    const beta = expectSuccess(
      await callTool(f.connection, "opencode_get_session", {
        projectId: "project-beta",
        sessionId: OVERLAP_SESSION_ID
      })
    );
    expect(beta.session.title).toBe(NODE_B_SESSION_SENTINEL);
    const alpha = await callTool(f.connection, "opencode_list_sessions", {
      projectId: "project-alpha"
    });
    expectToolError(alpha, "UPSTREAM_UNAVAILABLE");
  });

  it("reports missing project directories as limited/unavailable consistently in health and list_projects", async () => {
    const f = await fixture();
    const moved = `${f.projectA}-moved`;
    await rename(f.projectA, moved);
    try {
      const projects = expectSuccess(
        await callTool(f.connection, "list_projects", {})
      );
      expect(projects.projects[0]).toMatchObject({
        id: "project-alpha",
        available: false,
        status: "limited",
        issue: "project_unavailable"
      });
      expect(projects.projects[1]).toMatchObject({
        id: "project-beta",
        available: true,
        status: "available"
      });
      expect(projects.partial).toBe(true);
      const health = expectSuccess(
        await callTool(f.connection, "bridge_health", {})
      );
      expect(health.status).toBe("degraded");
      expect(health.nodes[0]).toMatchObject({
        nodeId: "node-alpha",
        status: "degraded",
        failureCategory: "project_unavailable"
      });
      expect(health.nodes[1]).toMatchObject({ nodeId: "node-beta", status: "ok" });
    } finally {
      await rename(moved, f.projectA);
    }
  });
});
