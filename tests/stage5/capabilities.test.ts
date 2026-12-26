import { rm } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../../src/config/env.js";
import { validateConfiguredPermissionRules } from "../../src/security/permissions.js";
import { MAX_SERIALIZED_TOOL_RESULT_BYTES } from "../../src/mcp/results.js";
import {
  BACKEND_PASSWORD,
  VALID_TOKEN,
  connectMcp,
  freePort,
  makeProjectDir,
  makeTempDir,
  makeTestGatewayConfig,
  startTestServer,
  validConfigObject,
  writeJson,
  type TestServer
} from "../stage1/helpers.js";
import {
  startSessionBackend,
  type BackendMessage,
  type SessionBackend
} from "../helpers/opencode-v2-session-server.js";

type McpConnection = Awaited<ReturnType<typeof connectMcp>>;
type ToolOutcome = { result?: any; error?: unknown };
type Fixture = {
  root: string;
  projectA: string;
  projectB: string;
  backend: SessionBackend;
  gateway: TestServer;
  connection: McpConnection;
};
const fixtures: Fixture[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
  while (fixtures.length > 0) {
    const fixture = fixtures.pop()!;
    await fixture.connection.close().catch(() => undefined);
    await fixture.gateway.close().catch(() => undefined);
    await fixture.backend.close().catch(() => undefined);
    await rm(fixture.root, { recursive: true, force: true }).catch(() => undefined);
  }
});
afterAll(async () => {
  await Promise.all(tempDirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

async function startFixture(options: {
  behavior?: NonNullable<Parameters<typeof startSessionBackend>[0]>["behavior"];
  projectPermissions?: Array<{ action: string; resource: string; effect: "allow" | "deny" | "ask" }>;
  allowedSessionIdsA?: string[];
} = {}): Promise<Fixture> {
  const root = await makeTempDir("stage5-caps-");
  const projectA = await makeProjectDir(root, "project-a");
  const projectB = await makeProjectDir(root, "project-b");
  const backend = await startSessionBackend({ behavior: options.behavior });
  const port = await freePort();
  const config = await makeTestGatewayConfig({
    port,
    projectDir: projectA,
    stateDir: join(root, "state"),
    backendUrl: backend.url
  });
  config.projects = [
    {
      id: "project-a",
      name: "Project A",
      directory: projectA,
      ...(options.allowedSessionIdsA
        ? { allowedSessionIds: options.allowedSessionIdsA }
        : {}),
      ...(options.projectPermissions ? { permissions: options.projectPermissions } : {})
    },
    { id: "project-b", name: "Project B", directory: projectB }
  ];
  const gateway = await startTestServer(config);
  const connection = await connectMcp(gateway.port, VALID_TOKEN);
  const fixture = { root, projectA, projectB, backend, gateway, connection };
  fixtures.push(fixture);
  return fixture;
}

async function callTool(
  connection: McpConnection,
  name: string,
  args: Record<string, unknown>
): Promise<ToolOutcome> {
  try {
    const result = await connection.client.callTool({ name, arguments: args });
    return { result };
  } catch (error) {
    return { error };
  }
}
function expectSuccess(outcome: ToolOutcome): Record<string, any> {
  expect(outcome.error).toBeUndefined();
  expect(outcome.result?.isError).not.toBe(true);
  expect(outcome.result?.structuredContent).toBeTruthy();
  return outcome.result?.structuredContent as Record<string, any>;
}
function expectToolError(outcome: ToolOutcome, codes: string | string[]): Record<string, any> {
  const allowed = Array.isArray(codes) ? codes : [codes];
  expect(outcome.error).toBeUndefined();
  expect(outcome.result?.isError).toBe(true);
  const error = outcome.result?.structuredContent?.error;
  expect(allowed).toContain(error?.code);
  return error;
}
async function createSession(
  fixture: Fixture,
  requestId = "caps-session",
  extra: Record<string, unknown> = {}
): Promise<string> {
  const created = expectSuccess(
    await callTool(fixture.connection, "opencode_create_session", {
      projectId: "project-a",
      title: `Stage 5 ${requestId}`,
      requestId,
      ...extra
    })
  );
  return created.session.sessionId as string;
}
function switchRequests(fixture: Fixture, segment: "model" | "agent"): Array<Record<string, any>> {
  return fixture.backend.requests.filter(
    (request) => request.method === "POST" && request.pathname.endsWith(`/${segment}`)
  );
}
function assistantMessage(id: string, created: number, content: unknown[]): BackendMessage {
  return {
    id,
    type: "assistant",
    time: { created, completed: created + 10 },
    agent: "build",
    model: { id: "fixture-model", providerID: "fixture-provider", variant: "low" },
    content,
    finish: "stop"
  };
}

describe("stage 5 models agents permissions and forms", () => {
  it("discovers only safe allowlisted model and agent DTOs with availability and effective policy", async () => {
    const fixture = await startFixture();
    const capabilities = expectSuccess(
      await callTool(fixture.connection, "opencode_capabilities", { projectId: "project-a" })
    );
    expect(capabilities.projectId).toBe("project-a");
    expect(capabilities.models).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: "fixture-model",
          providerID: "fixture-provider",
          label: "Fixture Model",
          variants: ["low", "high"],
          available: true
        }),
        expect.objectContaining({
          id: "fixture-alt-model",
          providerID: "fixture-provider",
          label: "Alternate Fixture Model",
          variants: ["fast"],
          available: true
        }),
        expect.objectContaining({
          id: "fixture-disabled-model",
          available: false
        }),
        expect.objectContaining({
          id: "fixture-deprecated-model",
          available: false
        })
      ])
    );
    expect(capabilities.agents).toEqual(
      expect.arrayContaining([
        {
          id: "build",
          label: "Build",
          description: "Fixture build agent",
          available: true
        },
        {
          id: "plan",
          label: "Plan",
          description: "Fixture plan agent",
          available: true
        },
        expect.objectContaining({ id: "explore", available: false }),
        expect.objectContaining({ id: "title", available: false })
      ])
    );
    expect(capabilities.permissionPolicy).toEqual({
      rules: [{ action: "*", resource: "*", effect: "deny" }]
    });
    const serialized = JSON.stringify(capabilities);
    for (const secret of [
      "MODEL_SETTINGS_SENTINEL",
      "MODEL_HEADER_SENTINEL",
      "fixture-provider-package-secret",
      "AGENT_REQUEST_SENTINEL",
      "AGENT_SYSTEM_SENTINEL",
      "AGENT_SELECTED_SENTINEL",
      "AGENT_UNSELECTED_SENTINEL",
      "PLAN_PERMISSION_SENTINEL",
      VALID_TOKEN,
      BACKEND_PASSWORD,
      fixture.projectA
    ]) {
      expect(serialized).not.toContain(secret);
    }
    expect(serialized).not.toMatch(/settings|headers|system|instructions|apiKey|permissions"/);
  });

  it("handles a large legitimate model and agent catalog within endpoint bounds without loosening the MCP result cap", async () => {
    const fixture = await startFixture();
    const modelTemplate = fixture.backend.models[0]!;
    const agentTemplate = fixture.backend.agents[0]!;
    for (let index = 0; index < 420; index += 1) {
      fixture.backend.seedModel({
        ...structuredClone(modelTemplate),
        id: `catalog-model-${index}`,
        modelID: `catalog-model-${index}`,
        providerID: "catalog-provider",
        name: `Catalog Model ${index}`,
        package: `BIG_MODEL_PACKAGE_SENTINEL-${index}-${"P".repeat(360)}`,
        settings: { apiKey: `BIG_MODEL_SETTINGS_SENTINEL_${index}` },
        headers: { Authorization: `Bearer BIG_MODEL_HEADER_SENTINEL_${index}` },
        variants: [{ id: "low" }, { id: "high" }]
      });
    }
    for (let index = 0; index < 180; index += 1) {
      fixture.backend.seedAgent({
        ...structuredClone(agentTemplate),
        id: `catalog-agent-${index}`,
        name: `Catalog Agent ${index}`,
        description: `Catalog agent ${index}`,
        system: `BIG_AGENT_SYSTEM_SENTINEL_${index} ${"A".repeat(700)}`,
        request: { apiKey: `BIG_AGENT_REQUEST_SENTINEL_${index}` }
      });
    }

    const outcome = await callTool(
      fixture.connection,
      "opencode_capabilities",
      { projectId: "project-a" }
    );
    const capabilities = expectSuccess(outcome);
    expect(capabilities.models.length).toBeGreaterThanOrEqual(424);
    expect(capabilities.agents.length).toBeGreaterThanOrEqual(184);
    const serializedResult = JSON.stringify(outcome.result);
    expect(Buffer.byteLength(serializedResult, "utf8")).toBeLessThanOrEqual(
      MAX_SERIALIZED_TOOL_RESULT_BYTES
    );
    expect(serializedResult).not.toContain("BIG_MODEL_PACKAGE_SENTINEL");
    expect(serializedResult).not.toContain("BIG_MODEL_SETTINGS_SENTINEL");
    expect(serializedResult).not.toContain("BIG_MODEL_HEADER_SENTINEL");
    expect(serializedResult).not.toContain("BIG_AGENT_SYSTEM_SENTINEL");
    expect(serializedResult).not.toContain("BIG_AGENT_REQUEST_SENTINEL");
    expect(serializedResult).not.toContain(fixture.projectA);
    expect(serializedResult).not.toMatch(/settings|headers|system|apiKey/);
  });

  it("validates optional verified model/agent on create and includes them in idempotency", async () => {
    const fixture = await startFixture();
    const created = expectSuccess(
      await callTool(fixture.connection, "opencode_create_session", {
        projectId: "project-a",
        title: "Verified model and agent",
        requestId: "create-verified-1",
        model: { providerID: "fixture-provider", id: "fixture-alt-model", variant: "fast" },
        agent: "plan"
      })
    );
    const sessionId = created.session.sessionId as string;
    expect(created.session).toMatchObject({
      sessionId,
      agent: "plan",
      model: { id: "fixture-alt-model", providerID: "fixture-provider", variant: "fast" }
    });
    const createRequest = fixture.backend.requests.find(
      (request) => request.method === "POST" && request.pathname === "/api/session"
    );
    expect(createRequest?.body).toMatchObject({
      agent: "plan",
      model: { providerID: "fixture-provider", id: "fixture-alt-model", variant: "fast" }
    });
    const backendSession = fixture.backend.sessions.find((session) => session.id === sessionId);
    expect(backendSession).toMatchObject({
      agent: "plan",
      model: { providerID: "fixture-provider", id: "fixture-alt-model", variant: "fast" },
      permissions: [{ action: "*", resource: "*", effect: "deny" }]
    });

    const repeat = expectSuccess(
      await callTool(fixture.connection, "opencode_create_session", {
        projectId: "project-a",
        title: "Verified model and agent",
        requestId: "create-verified-1",
        model: { providerID: "fixture-provider", id: "fixture-alt-model", variant: "fast" },
        agent: "plan"
      })
    );
    expect(repeat.session.sessionId).toBe(sessionId);
    expect(fixture.backend.sessions).toHaveLength(1);

    expectToolError(
      await callTool(fixture.connection, "opencode_create_session", {
        projectId: "project-a",
        title: "Verified model and agent",
        requestId: "create-verified-1",
        model: { providerID: "fixture-provider", id: "fixture-model", variant: "low" },
        agent: "plan"
      }),
      "VALIDATION"
    );
    expectToolError(
      await callTool(fixture.connection, "opencode_create_session", {
        projectId: "project-a",
        title: "Verified model and agent",
        requestId: "create-verified-1",
        model: { providerID: "fixture-provider", id: "fixture-alt-model", variant: "fast" },
        agent: "build"
      }),
      "VALIDATION"
    );
    expect(fixture.backend.sessions).toHaveLength(1);

    const postCountBeforeInvalid = fixture.backend.requests.filter(
      (request) => request.method === "POST" && request.pathname === "/api/session"
    ).length;
    for (const [extra, expectedCode] of [
      [{ model: { providerID: "fixture-provider", id: "missing-model" } }, "NOT_FOUND"],
      [{ model: { providerID: "fixture-provider", id: "fixture-disabled-model" } }, "VALIDATION"],
      [{ model: { providerID: "fixture-provider", id: "fixture-deprecated-model" } }, "VALIDATION"],
      [{ model: { providerID: "fixture-provider", id: "fixture-model", variant: "missing" } }, "VALIDATION"],
      [{ agent: "missing-agent" }, "NOT_FOUND"],
      [{ agent: "explore" }, "VALIDATION"],
      [{ agent: "title" }, "VALIDATION"]
    ] as const) {
      expectToolError(
        await callTool(fixture.connection, "opencode_create_session", {
          projectId: "project-a",
          title: "Invalid verified selection",
          requestId: `create-invalid-${Math.random().toString(16).slice(2)}`,
          ...(extra as Record<string, unknown>)
        }),
        expectedCode
      );
    }
    expect(
      fixture.backend.requests.filter(
        (request) => request.method === "POST" && request.pathname === "/api/session"
      ).length
    ).toBe(postCountBeforeInvalid);
  });

  it("switches model and agent explicitly in idle sessions with read-only verification and preserved restrictive policy", async () => {
    const fixture = await startFixture();
    const sessionId = await createSession(fixture, "switch-idle");
    const modelResult = expectSuccess(
      await callTool(fixture.connection, "opencode_set_model", {
        projectId: "project-a",
        sessionId,
        model: { providerID: "fixture-provider", id: "fixture-alt-model", variant: "fast" }
      })
    );
    expect(modelResult).toMatchObject({
      projectId: "project-a",
      sessionId,
      model: { providerID: "fixture-provider", id: "fixture-alt-model", variant: "fast" },
      changed: true,
      verified: true,
      reconciled: false
    });
    expect(switchRequests(fixture, "model")).toHaveLength(1);
    expect(switchRequests(fixture, "model")[0]!.pathname).toBe(`/api/session/${sessionId}/model`);
    expect(switchRequests(fixture, "model")[0]!.body).toEqual({
      model: { providerID: "fixture-provider", id: "fixture-alt-model", variant: "fast" }
    });
    const afterModel = expectSuccess(
      await callTool(fixture.connection, "opencode_get_session", {
        projectId: "project-a",
        sessionId
      })
    );
    expect(afterModel.session.model).toEqual({
      id: "fixture-alt-model",
      providerID: "fixture-provider",
      variant: "fast"
    });

    const agentResult = expectSuccess(
      await callTool(fixture.connection, "opencode_set_agent", {
        projectId: "project-a",
        sessionId,
        agent: "plan"
      })
    );
    expect(agentResult).toMatchObject({
      projectId: "project-a",
      sessionId,
      agent: {
        id: "plan",
        label: "Plan",
        description: "Fixture plan agent",
        available: true
      },
      changed: true,
      verified: true,
      reconciled: false
    });
    expect(switchRequests(fixture, "agent")).toHaveLength(1);
    expect(switchRequests(fixture, "agent")[0]!.body).toEqual({ agent: "plan" });
    const afterAgent = expectSuccess(
      await callTool(fixture.connection, "opencode_get_session", {
        projectId: "project-a",
        sessionId
      })
    );
    expect(afterAgent.session.agent).toBe("plan");
    const backendSession = fixture.backend.sessions.find((session) => session.id === sessionId);
    expect(backendSession?.permissions).toEqual([
      { action: "*", resource: "*", effect: "deny" }
    ]);

    const beforeInvalid = switchRequests(fixture, "model").length + switchRequests(fixture, "agent").length;
    expectToolError(
      await callTool(fixture.connection, "opencode_set_model", {
        projectId: "project-a",
        sessionId,
        model: { providerID: "fixture-provider", id: "missing-model" }
      }),
      "NOT_FOUND"
    );
    expectToolError(
      await callTool(fixture.connection, "opencode_set_model", {
        projectId: "project-a",
        sessionId,
        model: { providerID: "fixture-provider", id: "fixture-disabled-model" }
      }),
      "VALIDATION"
    );
    expectToolError(
      await callTool(fixture.connection, "opencode_set_agent", {
        projectId: "project-a",
        sessionId,
        agent: "explore"
      }),
      "VALIDATION"
    );
    expectToolError(
      await callTool(fixture.connection, "opencode_set_agent", {
        projectId: "project-a",
        sessionId,
        agent: "missing-agent"
      }),
      "NOT_FOUND"
    );
    expect(switchRequests(fixture, "model").length + switchRequests(fixture, "agent").length).toBe(
      beforeInvalid
    );
  });

  it("enforces authorization, idle checks, shared write guard, verification and ambiguous reconciliation for switches", async () => {
    const fixture = await startFixture();
    const sessionId = await createSession(fixture, "switch-busy");
    fixture.backend.activeSessions.add(sessionId);
    expectToolError(
      await callTool(fixture.connection, "opencode_set_model", {
        projectId: "project-a",
        sessionId,
        model: { providerID: "fixture-provider", id: "fixture-alt-model" }
      }),
      "BUSY"
    );
    fixture.backend.activeSessions.delete(sessionId);
    fixture.backend.seedInboxItem(sessionId, {
      id: "msg_pending_switch",
      sessionID: sessionId,
      time: { created: 1 },
      type: "user",
      payload: { text: "pending" },
      delivery: "queue"
    });
    expectToolError(
      await callTool(fixture.connection, "opencode_set_agent", {
        projectId: "project-a",
        sessionId,
        agent: "plan"
      }),
      "BUSY"
    );
    fixture.backend.inboxItems.delete(sessionId);
    fixture.backend.seedPermission(sessionId);
    expectToolError(
      await callTool(fixture.connection, "opencode_set_model", {
        projectId: "project-a",
        sessionId,
        model: { providerID: "fixture-provider", id: "fixture-alt-model" }
      }),
      "BUSY"
    );
    fixture.backend.permissions.delete(sessionId);
    fixture.backend.seedForm(sessionId);
    expectToolError(
      await callTool(fixture.connection, "opencode_set_agent", {
        projectId: "project-a",
        sessionId,
        agent: "plan"
      }),
      "BUSY"
    );
    fixture.backend.forms.delete(sessionId);
    fixture.backend.seedHistoryMessage(sessionId, {
      id: "msg_unfinished_user",
      type: "user",
      text: "unfinished",
      time: { created: 1700000000000 }
    });
    expectToolError(
      await callTool(fixture.connection, "opencode_set_model", {
        projectId: "project-a",
        sessionId,
        model: { providerID: "fixture-provider", id: "fixture-alt-model" }
      }),
      "BUSY"
    );
    expect(switchRequests(fixture, "model")).toHaveLength(0);
    expect(switchRequests(fixture, "agent")).toHaveLength(0);

    const readOnlyFixture = await startFixture({ projectPermissions: [] });
    readOnlyFixture.backend.seedSession({
      id: "ses_readonly_deny",
      directory: readOnlyFixture.projectA,
      title: "Read only",
      permissions: [{ action: "*", resource: "*", effect: "deny" }]
    });
    expectToolError(
      await callTool(readOnlyFixture.connection, "opencode_set_model", {
        projectId: "project-a",
        sessionId: "ses_readonly_deny",
        model: { providerID: "fixture-provider", id: "fixture-alt-model" }
      }),
      "SCOPE"
    );
    expectToolError(
      await callTool(readOnlyFixture.connection, "opencode_set_agent", {
        projectId: "project-a",
        sessionId: "ses_readonly_deny",
        agent: "plan"
      }),
      "SCOPE"
    );
    expect(switchRequests(readOnlyFixture, "model")).toHaveLength(0);
    expect(switchRequests(readOnlyFixture, "agent")).toHaveLength(0);

    const guardFixture = await startFixture({ behavior: { switchModelDelayMs: 150 } });
    const guardSession = await createSession(guardFixture, "switch-guard");
    const secondConnection = await connectMcp(guardFixture.gateway.port, VALID_TOKEN);
    try {
      const [left, right] = await Promise.all([
        callTool(guardFixture.connection, "opencode_set_model", {
          projectId: "project-a",
          sessionId: guardSession,
          model: { providerID: "fixture-provider", id: "fixture-alt-model" }
        }),
        callTool(secondConnection, "opencode_set_model", {
          projectId: "project-a",
          sessionId: guardSession,
          model: { providerID: "fixture-provider", id: "fixture-alt-model" }
        })
      ]);
      const successes = [left, right].filter(
        (outcome) => outcome.result?.isError !== true && outcome.error === undefined
      );
      const busy = [left, right].filter(
        (outcome) => outcome.result?.structuredContent?.error?.code === "BUSY"
      );
      expect(successes).toHaveLength(1);
      expect(busy).toHaveLength(1);
      expect(switchRequests(guardFixture, "model")).toHaveLength(1);
    } finally {
      await secondConnection.close().catch(() => undefined);
    }

    const verifyFixture = await startFixture({ behavior: { ignoreSwitchModel: true } });
    const verifySession = await createSession(verifyFixture, "switch-verify");
    const verifyError = expectToolError(
      await callTool(verifyFixture.connection, "opencode_set_model", {
        projectId: "project-a",
        sessionId: verifySession,
        model: { providerID: "fixture-provider", id: "fixture-alt-model" }
      }),
      ["PROTOCOL", "SCOPE"]
    );
    expect(String(verifyError.message)).toMatch(/model|verified|apply|match/i);
    expect(switchRequests(verifyFixture, "model")).toHaveLength(1);

    const reconcileFixture = await startFixture({
      behavior: { commitThenFailSwitchAgentStatus: 503 }
    });
    const reconcileSession = await createSession(reconcileFixture, "switch-reconcile");
    const reconciled = expectSuccess(
      await callTool(reconcileFixture.connection, "opencode_set_agent", {
        projectId: "project-a",
        sessionId: reconcileSession,
        agent: "plan"
      })
    );
    expect(reconciled).toMatchObject({
      changed: true,
      verified: true,
      reconciled: true,
      agent: { id: "plan", available: true }
    });
    expect(switchRequests(reconcileFixture, "agent")).toHaveLength(1);
  });

  it("ignores non-null native boundary cursors on short event-only pages for idle checks and message continuations", async () => {
    const fixture = await startFixture({
      behavior: { persistentMessageCursor: true }
    });
    const sessionId = await createSession(fixture, "cursor-boundary");
    fixture.backend.seedHistoryMessage(sessionId, {
      id: "msg_model_switched_event",
      type: "model-switched",
      time: { created: 1_700_000_000_000 }
    } as any);

    const status = expectSuccess(
      await callTool(fixture.connection, "opencode_get_session_status", {
        projectId: "project-a",
        sessionId
      })
    );
    expect(status).toMatchObject({ state: "idle", source: "session" });

    const messages = expectSuccess(
      await callTool(fixture.connection, "opencode_get_messages", {
        projectId: "project-a",
        sessionId,
        limit: 20
      })
    );
    expect(messages).toMatchObject({
      returned: 0,
      hasMore: false,
      nextCursor: null
    });

    const switched = expectSuccess(
      await callTool(fixture.connection, "opencode_set_agent", {
        projectId: "project-a",
        sessionId,
        agent: "plan"
      })
    );
    expect(switched).toMatchObject({
      verified: true,
      agent: { id: "plan" }
    });
  });

  it("enforces operator permission rules appended to deny-all and prevents MCP arguments from widening policy", async () => {
    const fixture = await startFixture({
      projectPermissions: [{ action: "edit", resource: "safe.txt", effect: "allow" }]
    });
    const capabilities = expectSuccess(
      await callTool(fixture.connection, "opencode_capabilities", { projectId: "project-a" })
    );
    expect(capabilities.permissionPolicy.rules).toEqual([
      { action: "*", resource: "*", effect: "deny" },
      { action: "edit", resource: "safe.txt", effect: "allow" }
    ]);
    const sessionId = await createSession(fixture, "policy-custom", {
      permissions: [{ action: "*", resource: "*", effect: "allow" }]
    });
    const backendSession = fixture.backend.sessions.find((session) => session.id === sessionId);
    expect(backendSession?.permissions).toEqual([
      { action: "*", resource: "*", effect: "deny" },
      { action: "edit", resource: "safe.txt", effect: "allow" }
    ]);
    const createRequest = fixture.backend.requests.find(
      (request) => request.method === "POST" && request.pathname === "/api/session"
    );
    expect(createRequest?.body).toMatchObject({
      permissions: [
        { action: "*", resource: "*", effect: "deny" },
        { action: "edit", resource: "safe.txt", effect: "allow" }
      ]
    });
    expectSuccess(
      await callTool(fixture.connection, "opencode_set_agent", {
        projectId: "project-a",
        sessionId,
        agent: "build",
        permissions: [{ action: "*", resource: "*", effect: "allow" }]
      })
    );
    const afterAgent = fixture.backend.sessions.find((session) => session.id === sessionId);
    expect(afterAgent?.permissions).toEqual([
      { action: "*", resource: "*", effect: "deny" },
      { action: "edit", resource: "safe.txt", effect: "allow" }
    ]);
    // Existing session with the old default deny-only policy is not compatible.
    fixture.backend.seedSession({
      id: "ses_old_policy",
      directory: fixture.projectA,
      title: "Old policy",
      permissions: [{ action: "*", resource: "*", effect: "deny" }]
    });
    expect(
      (
        await callTool(fixture.connection, "opencode_capabilities", { projectId: "project-a" })
      ).result?.structuredContent?.permissionPolicy.rules
    ).toEqual([
      { action: "*", resource: "*", effect: "deny" },
      { action: "edit", resource: "safe.txt", effect: "allow" }
    ]);
    expectToolError(
      await callTool(fixture.connection, "opencode_send_message", {
        projectId: "project-a",
        sessionId: "ses_old_policy",
        text: "Policy mismatch",
        requestId: "policy-old-send"
      }),
      "SCOPE"
    );
  });

  it("lists only owned safe bounded permissions and forms and exposes no approval tools", async () => {
    const fixture = await startFixture();
    const sessionId = await createSession(fixture, "lists-safe");
    fixture.backend.seedPermission(sessionId, {
      id: "per_owned_1",
      action: "shell",
      resources: [`echo ${VALID_TOKEN}`, "short-resource"],
      save: ["SAVE_MODE_SENTINEL"],
      metadata: { secret: "PERMISSION_METADATA_SENTINEL" },
      source: { type: "tool", messageID: "msg_source", id: "TOOL_SOURCE_SENTINEL" },
      message: `Approve ${BACKEND_PASSWORD} ` + "P".repeat(3000)
    });
    const ownedPermissions = fixture.backend.permissions.get(sessionId)!;
    ownedPermissions.push({
      id: "per_foreign_1",
      sessionID: "ses_other_owner",
      action: "secret-action-sentinel",
      resources: ["FOREIGN_PERMISSION_SENTINEL"]
    });
    fixture.backend.seedForm(sessionId, {
      id: "frm_owned_1",
      title: `Form ${VALID_TOKEN}`,
      metadata: { secret: "FORM_METADATA_SENTINEL" },
      fields: [
        {
          key: "answer",
          title: `Answer ${BACKEND_PASSWORD}`,
          description: "FIELD_DESCRIPTION_SENTINEL",
          required: true,
          type: "string",
          default: "FIELD_DEFAULT_SENTINEL",
          options: [{ value: "v", label: "OPTION_SENTINEL" }]
        },
        {
          key: "external",
          title: "External",
          type: "external",
          url: "https://external.example/FIELD_URL_SENTINEL"
        }
      ]
    });
    const ownedForms = fixture.backend.forms.get(sessionId)!;
    ownedForms.push({
      id: "frm_foreign_1",
      sessionID: "ses_other_owner",
      title: "FOREIGN_FORM_SENTINEL",
      fields: [{ key: "x", type: "string", title: "x" }]
    });

    const permissionList = expectSuccess(
      await callTool(fixture.connection, "opencode_list_permissions", {
        projectId: "project-a",
        sessionId
      })
    );
    expect(permissionList).toMatchObject({
      projectId: "project-a",
      sessionId,
      returned: 1,
      truncated: true
    });
    expect(permissionList.permissions).toHaveLength(1);
    expect(permissionList.permissions[0]).toMatchObject({
      requestId: "per_owned_1",
      action: "shell",
      resources: expect.any(Array)
    });
    expect(permissionList.permissions[0].message).toContain("[REDACTED]");
    const permissionJson = JSON.stringify(permissionList);
    for (const secret of [
      VALID_TOKEN,
      BACKEND_PASSWORD,
      "SAVE_MODE_SENTINEL",
      "PERMISSION_METADATA_SENTINEL",
      "TOOL_SOURCE_SENTINEL",
      "FOREIGN_PERMISSION_SENTINEL"
    ]) {
      expect(permissionJson).not.toContain(secret);
    }
    expect(Buffer.byteLength(permissionJson, "utf8")).toBeLessThanOrEqual(128 * 1024);

    const formList = expectSuccess(
      await callTool(fixture.connection, "opencode_list_forms", {
        projectId: "project-a",
        sessionId
      })
    );
    expect(formList).toMatchObject({
      projectId: "project-a",
      sessionId,
      returned: 1,
      truncated: true
    });
    expect(formList.forms).toHaveLength(1);
    expect(formList.forms[0]).toMatchObject({
      formId: "frm_owned_1",
      fields: expect.arrayContaining([
        expect.objectContaining({
          key: "answer",
          type: "string",
          required: true
        })
      ])
    });
    const formJson = JSON.stringify(formList);
    for (const secret of [
      VALID_TOKEN,
      BACKEND_PASSWORD,
      "FORM_METADATA_SENTINEL",
      "FIELD_DESCRIPTION_SENTINEL",
      "FIELD_DEFAULT_SENTINEL",
      "OPTION_SENTINEL",
      "FIELD_URL_SENTINEL",
      "FOREIGN_FORM_SENTINEL"
    ]) {
      expect(formJson).not.toContain(secret);
    }
    expect(Buffer.byteLength(formJson, "utf8")).toBeLessThanOrEqual(128 * 1024);

    expectToolError(
      await callTool(fixture.connection, "opencode_list_permissions", {
        projectId: "project-b",
        sessionId
      }),
      "SCOPE"
    );
    expectToolError(
      await callTool(fixture.connection, "opencode_list_forms", {
        projectId: "project-b",
        sessionId
      }),
      "SCOPE"
    );

    const foreignOnlySession = await createSession(fixture, "lists-foreign-only");
    fixture.backend.permissions.set(foreignOnlySession, [
      {
        id: "per_foreign_only",
        sessionID: "ses_someone_else",
        action: "shell",
        resources: ["FOREIGN_ONLY_SENTINEL"]
      }
    ]);
    fixture.backend.forms.set(foreignOnlySession, [
      {
        id: "frm_foreign_only",
        sessionID: "ses_someone_else",
        title: "FOREIGN_ONLY_FORM",
        fields: [{ key: "x", type: "string" }]
      }
    ]);
    const status = expectSuccess(
      await callTool(fixture.connection, "opencode_get_session_status", {
        projectId: "project-a",
        sessionId: foreignOnlySession
      })
    );
    expect(status.evidence).toMatchObject({ pendingPermissions: 0, pendingForms: 0 });
    expect(status.state).toBe("idle");

    const listedTools = await fixture.connection.client.listTools();
    const names = listedTools.tools.map((tool) => tool.name);
    for (const required of [
      "opencode_capabilities",
      "opencode_set_model",
      "opencode_set_agent",
      "opencode_list_permissions",
      "opencode_list_forms"
    ]) {
      expect(names).toContain(required);
    }
    expect(names.some((name) => /respond|reply|approve/i.test(name))).toBe(false);
    for (const readOnlyName of ["opencode_capabilities", "opencode_list_permissions", "opencode_list_forms"]) {
      expect(listedTools.tools.find((tool) => tool.name === readOnlyName)?.annotations?.readOnlyHint).toBe(true);
    }
    for (const writeName of ["opencode_set_model", "opencode_set_agent"]) {
      expect(listedTools.tools.find((tool) => tool.name === writeName)?.annotations?.readOnlyHint).toBe(false);
    }
  });
});

describe("stage 5 permission configuration", () => {
  beforeEach(() => {
    vi.stubEnv("OPENCODE_SERVER_PASSWORD", BACKEND_PASSWORD);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("loads valid additional operator permission rules and rejects unsafe/ambiguous rules", async () => {
    const root = await makeTempDir("stage5-config-");
    tempDirs.push(root);
    const projectDir = await makeProjectDir(root);
    const configPath = join(root, "gateway.config.json");
    await writeJson(configPath, {
      ...validConfigObject({ projectDir }),
      projects: [
        {
          id: "project-a",
          name: "Project A",
          directory: projectDir,
          permissions: [{ action: "edit", resource: "safe.txt", effect: "allow" }]
        }
      ]
    });
    const loaded = loadConfig(["--config", configPath]) as any;
    expect(loaded.projects[0].permissions).toEqual([
      { action: "edit", resource: "safe.txt", effect: "allow" }
    ]);

    const invalidPath = join(root, "invalid-wildcard-allow.json");
    await writeJson(invalidPath, {
      ...validConfigObject({ projectDir }),
      projects: [
        {
          id: "project-a",
          name: "Project A",
          directory: projectDir,
          permissions: [{ action: "*", resource: "*", effect: "allow" }]
        }
      ]
    });
    expect(() => loadConfig(["--config", invalidPath])).toThrow(
      /permission|config|invalid|allow/i
    );

    for (const invalidRules of [
      [{ action: "*", resource: "*", effect: "allow" }],
      [{ action: "", resource: "*", effect: "deny" }],
      [{ action: "*", resource: "*", effect: "admin" }],
      "not-an-array"
    ]) {
      expect(() => validateConfiguredPermissionRules(invalidRules)).toThrow(
        /permission|config|invalid|allow/i
      );
    }
  }, 45_000);
});
