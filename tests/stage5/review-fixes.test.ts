import { rm } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  VALID_TOKEN,
  connectMcp,
  freePort,
  makeProjectDir,
  makeTempDir,
  makeTestGatewayConfig,
  startTestServer,
  type TestServer
} from "../stage1/helpers.js";
import {
  startSessionBackend,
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

afterEach(async () => {
  while (fixtures.length > 0) {
    const fixture = fixtures.pop()!;
    await fixture.connection.close().catch(() => undefined);
    await fixture.gateway.close().catch(() => undefined);
    await fixture.backend.close().catch(() => undefined);
    await rm(fixture.root, { recursive: true, force: true }).catch(() => undefined);
  }
});

async function startFixture(options: {
  projectPermissions?: Array<{ action: string; resource: string; effect: "allow" | "deny" | "ask" }>;
  allowedSessionIdsA?: string[];
  behavior?: NonNullable<Parameters<typeof startSessionBackend>[0]>["behavior"];
} = {}): Promise<Fixture> {
  const root = await makeTempDir("stage5-review-");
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
  return outcome.result?.structuredContent as Record<string, any>;
}
function expectToolError(outcome: ToolOutcome, code: string): Record<string, any> {
  expect(outcome.error).toBeUndefined();
  expect(outcome.result?.isError).toBe(true);
  const error = outcome.result?.structuredContent?.error;
  expect(error?.code).toBe(code);
  return error;
}
function createPostCount(fixture: Fixture): number {
  return fixture.backend.requests.filter(
    (request) => request.method === "POST" && request.pathname === "/api/session"
  ).length;
}

describe("stage 5 residual review fixes", () => {
  it("treats create_session repeats as idempotent replays after legitimate model/agent switches without resetting them", async () => {
    const fixture = await startFixture();
    const payload = {
      projectId: "project-a",
      title: "Idempotent switched session",
      requestId: "idem-switch-1",
      model: { providerID: "fixture-provider", id: "fixture-alt-model", variant: "fast" },
      agent: "plan"
    };
    const created = expectSuccess(
      await callTool(fixture.connection, "opencode_create_session", payload)
    );
    const sessionId = created.session.sessionId as string;
    expect(createPostCount(fixture)).toBe(1);

    expectSuccess(
      await callTool(fixture.connection, "opencode_set_model", {
        projectId: "project-a",
        sessionId,
        model: { providerID: "fixture-provider", id: "fixture-model", variant: "low" }
      })
    );
    expectSuccess(
      await callTool(fixture.connection, "opencode_set_agent", {
        projectId: "project-a",
        sessionId,
        agent: "build"
      })
    );

    const repeat = expectSuccess(
      await callTool(fixture.connection, "opencode_create_session", payload)
    );
    expect(repeat.session.sessionId).toBe(sessionId);
    expect(repeat.session).toMatchObject({
      agent: "build",
      model: { providerID: "fixture-provider", id: "fixture-model", variant: "low" }
    });
    expect(fixture.backend.sessions).toHaveLength(1);
    expect(createPostCount(fixture)).toBe(1);

    for (const incompatible of [
      { ...payload, title: "Different title" },
      {
        ...payload,
        model: { providerID: "fixture-provider", id: "fixture-model", variant: "low" }
      },
      { ...payload, agent: "build" }
    ]) {
      expectToolError(
        await callTool(fixture.connection, "opencode_create_session", incompatible),
        "VALIDATION"
      );
    }
    expect(fixture.backend.sessions).toHaveLength(1);
    expect(createPostCount(fixture)).toBe(1);

    const current = expectSuccess(
      await callTool(fixture.connection, "opencode_get_session", {
        projectId: "project-a",
        sessionId
      })
    );
    expect(current.session).toMatchObject({
      agent: "build",
      model: { providerID: "fixture-provider", id: "fixture-model", variant: "low" }
    });
  });

  it("keeps conservative replay validation for legacy create responses without a fingerprint and strict validation for new responses", async () => {
    const fixture = await startFixture();
    const legacyPayload = {
      projectId: "project-a",
      title: "Legacy idempotent",
      requestId: "legacy-idem-1",
      model: { providerID: "fixture-provider", id: "fixture-alt-model" },
      agent: "plan"
    };
    const created = expectSuccess(
      await callTool(fixture.connection, "opencode_create_session", legacyPayload)
    );
    const sessionId = created.session.sessionId as string;
    const backendSession = fixture.backend.sessions.find((session) => session.id === sessionId)!;
    delete (backendSession.metadata as any)["opencode-mcp-gateway"].fingerprint;

    expectSuccess(
      await callTool(fixture.connection, "opencode_set_agent", {
        projectId: "project-a",
        sessionId,
        agent: "build"
      })
    );
    expectToolError(
      await callTool(fixture.connection, "opencode_create_session", legacyPayload),
      "VALIDATION"
    );

    const ignoredModel = await startFixture({ behavior: { ignoreCreateModel: true } });
    expectToolError(
      await callTool(ignoredModel.connection, "opencode_create_session", {
        projectId: "project-a",
        title: "Ignored model",
        requestId: "strict-model-1",
        model: { providerID: "fixture-provider", id: "fixture-alt-model" }
      }),
      "PROTOCOL"
    );
    const ignoredAgent = await startFixture({ behavior: { ignoreCreateAgent: true } });
    expectToolError(
      await callTool(ignoredAgent.connection, "opencode_create_session", {
        projectId: "project-a",
        title: "Ignored agent",
        requestId: "strict-agent-1",
        agent: "plan"
      }),
      "PROTOCOL"
    );
  });

  it("allows aborting a managed or owner-allowed session after an operator policy change while writes still require the current policy", async () => {
    const fixture = await startFixture({
      projectPermissions: [{ action: "edit", resource: "safe.txt", effect: "allow" }],
      allowedSessionIdsA: ["ses_allowed_old_policy"]
    });
    const oldPolicy = [{ action: "*", resource: "*", effect: "deny" }];
    for (const [id, metadata] of [
      [
        "ses_managed_old_policy",
        {
          "opencode-mcp-gateway": {
            managed: true,
            version: 1
          }
        }
      ],
      ["ses_allowed_old_policy", {}]
    ] as const) {
      fixture.backend.seedSession({
        id,
        directory: fixture.projectA,
        title: id,
        permissions: oldPolicy,
        metadata
      });
    }
    fixture.backend.seedSession({
      id: "ses_foreign_readonly",
      directory: fixture.projectA,
      title: "Foreign read-only",
      permissions: oldPolicy
    });

    fixture.backend.activeSessions.add("ses_managed_old_policy");
    fixture.backend.activeSessions.add("ses_allowed_old_policy");
    const managed = expectSuccess(
      await callTool(fixture.connection, "opencode_abort", {
        projectId: "project-a",
        sessionId: "ses_managed_old_policy"
      })
    );
    expect(managed).toMatchObject({ interrupted: true, outcome: "interrupted" });
    const allowed = expectSuccess(
      await callTool(fixture.connection, "opencode_abort", {
        projectId: "project-a",
        sessionId: "ses_allowed_old_policy"
      })
    );
    expect(allowed).toMatchObject({ interrupted: true, outcome: "interrupted" });

    expectToolError(
      await callTool(fixture.connection, "opencode_abort", {
        projectId: "project-a",
        sessionId: "ses_foreign_readonly"
      }),
      "SCOPE"
    );
    expect(
      fixture.backend.requests.filter(
        (request) => request.method === "POST" && request.pathname.endsWith("/interrupt")
      )
    ).toHaveLength(2);

    expectToolError(
      await callTool(fixture.connection, "opencode_send_message", {
        projectId: "project-a",
        sessionId: "ses_managed_old_policy",
        text: "Policy changed; must not send",
        requestId: "old-policy-send"
      }),
      "SCOPE"
    );
    expectToolError(
      await callTool(fixture.connection, "opencode_set_agent", {
        projectId: "project-a",
        sessionId: "ses_managed_old_policy",
        agent: "plan"
      }),
      "SCOPE"
    );
  });
});
