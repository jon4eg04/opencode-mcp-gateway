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

async function startFixture(
  options: {
    behavior?: NonNullable<Parameters<typeof startSessionBackend>[0]>["behavior"];
    seed?: (backend: SessionBackend, dirs: { projectA: string; projectB: string }) => void;
    allowedSessionIdsA?: string[];
    allowAllSessionsA?: boolean;
    allowAllSessionsB?: boolean;
  } = {}
): Promise<Fixture> {
  const root = await makeTempDir("stage11-inherit-");
  const projectA = await makeProjectDir(root, "project-a");
  const projectB = await makeProjectDir(root, "project-b");
  const backend = await startSessionBackend({ behavior: options.behavior });
  options.seed?.(backend, { projectA, projectB });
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
      ...(options.allowedSessionIdsA ? { allowedSessionIds: options.allowedSessionIdsA } : {}),
      ...(options.allowAllSessionsA ? { allowAllSessions: true } : {})
    },
    {
      id: "project-b",
      name: "Project B",
      directory: projectB,
      ...(options.allowAllSessionsB ? { allowAllSessions: true } : {})
    }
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
async function sendMessage(
  fixture: Fixture,
  projectId: string,
  sessionId: string,
  requestId: string
): Promise<ToolOutcome> {
  return await callTool(fixture.connection, "opencode_send_message", {
    projectId,
    sessionId,
    text: `Task ${requestId}`,
    requestId
  });
}
async function createSession(
  fixture: Fixture,
  requestId: string,
  extra: Record<string, unknown> = {}
): Promise<string> {
  const created = expectSuccess(
    await callTool(fixture.connection, "opencode_create_session", {
      projectId: "project-a",
      title: `Native ${requestId}`,
      requestId,
      ...extra
    })
  );
  return created.session.sessionId as string;
}

describe("native OpenCode permission inheritance", () => {
  it("creates sessions without permission overrides and ignores permission arguments", async () => {
    const fixture = await startFixture();
    const capabilities = expectSuccess(
      await callTool(fixture.connection, "opencode_capabilities", { projectId: "project-a" })
    );
    expect(capabilities).not.toHaveProperty("permissionPolicy");
    expect(JSON.stringify(capabilities)).not.toContain('"permissions"');

    const sessionId = await createSession(fixture, "native-create", {
      agent: "plan",
      permissions: [{ action: "*", resource: "*", effect: "allow" }]
    });
    const createRequest = fixture.backend.requests.find(
      (request) => request.method === "POST" && request.pathname === "/api/session"
    );
    expect(createRequest?.body).toMatchObject({ agent: "plan" });
    expect(createRequest?.body).not.toHaveProperty("permissions");

    const created = fixture.backend.sessions.find((session) => session.id === sessionId);
    expect(created).toMatchObject({
      agent: "plan",
      permissions: [{ action: "*", resource: "*", effect: "ask" }]
    });

    expectSuccess(
      await callTool(fixture.connection, "opencode_set_agent", {
        projectId: "project-a",
        sessionId,
        agent: "build",
        permissions: [{ action: "*", resource: "*", effect: "allow" }]
      })
    );
    expectSuccess(
      await callTool(fixture.connection, "opencode_set_model", {
        projectId: "project-a",
        sessionId,
        model: { providerID: "fixture-provider", id: "fixture-alt-model", variant: "fast" },
        permissions: [{ action: "*", resource: "*", effect: "allow" }]
      })
    );
    const agentSwitch = fixture.backend.requests.find(
      (request) => request.method === "POST" && request.pathname.endsWith("/agent")
    );
    expect(agentSwitch?.body).toEqual({ agent: "build" });
    const modelSwitch = fixture.backend.requests.find(
      (request) => request.method === "POST" && request.pathname.endsWith("/model")
    );
    expect(modelSwitch?.body).toEqual({
      model: { providerID: "fixture-provider", id: "fixture-alt-model", variant: "fast" }
    });
    expect(created?.permissions).toEqual([{ action: "*", resource: "*", effect: "ask" }]);
  });

  it("does not block authorized managed sessions when native permissions change", async () => {
    const fixture = await startFixture();
    const sessionId = await createSession(fixture, "native-change");
    const session = fixture.backend.sessions.find((item) => item.id === sessionId)!;
    session.permissions = [{ action: "*", resource: "*", effect: "allow" }];
    expectSuccess(
      await callTool(fixture.connection, "opencode_set_agent", {
        projectId: "project-a",
        sessionId,
        agent: "plan"
      })
    );
    expectSuccess(
      await callTool(fixture.connection, "opencode_set_model", {
        projectId: "project-a",
        sessionId,
        model: { providerID: "fixture-provider", id: "fixture-alt-model" }
      })
    );
    const first = expectSuccess(await sendMessage(fixture, "project-a", sessionId, "native-change-1"));
    expect(first.accepted).toBe(true);
    session.permissions = [{ action: "edit", resource: "*", effect: "deny" }];
    fixture.backend.activeSessions.add(sessionId);
    const aborted = expectSuccess(
      await callTool(fixture.connection, "opencode_abort", {
        projectId: "project-a",
        sessionId
      })
    );
    expect(aborted.interrupted).toBe(true);
    expect(session.permissions).toEqual([{ action: "edit", resource: "*", effect: "deny" }]);
  });

  it("keeps explicit session allowlist scoped to listed sessions", async () => {
    const fixture = await startFixture({
      allowedSessionIdsA: ["ses_existing_explicit"],
      seed: (backend, dirs) => {
        backend.seedSession({
          id: "ses_existing_explicit",
          directory: dirs.projectA,
          title: "Explicit",
          permissions: [{ action: "*", resource: "*", effect: "ask" }]
        });
        backend.seedSession({
          id: "ses_existing_not_listed",
          directory: dirs.projectA,
          title: "Not listed",
          permissions: [{ action: "*", resource: "*", effect: "ask" }]
        });
        backend.seedSession({
          id: "ses_foreign",
          directory: dirs.projectB,
          title: "Foreign"
        });
      }
    });
    const allowed = expectSuccess(
      await sendMessage(fixture, "project-a", "ses_existing_explicit", "explicit-1")
    );
    expect(allowed.accepted).toBe(true);
    expectToolError(
      await sendMessage(fixture, "project-a", "ses_existing_not_listed", "explicit-2"),
      "SCOPE"
    );
    expectToolError(
      await sendMessage(fixture, "project-a", "ses_foreign", "explicit-3"),
      "SCOPE"
    );
    expectToolError(
      await sendMessage(fixture, "project-b", "ses_existing_explicit", "explicit-4"),
      "SCOPE"
    );
  });

  it("allows controlling all verified project sessions with allowAllSessions without weakening scope or busy guards", async () => {
    const fixture = await startFixture({
      allowAllSessionsA: true,
      seed: (backend, dirs) => {
        backend.seedSession({
          id: "ses_desktop",
          directory: dirs.projectA,
          title: "Desktop session",
          permissions: [{ action: "edit", resource: "*", effect: "allow" }]
        });
        backend.seedSession({
          id: "ses_child",
          directory: dirs.projectA,
          title: "Child session",
          parentID: "ses_parent"
        });
        backend.seedSession({
          id: "ses_moved",
          directory: dirs.projectA,
          title: "Moved session",
          permissions: [{ action: "*", resource: "*", effect: "ask" }]
        });
        backend.seedLocationSwitches("ses_moved", [
          {
            id: "msg_switch_foreign",
            type: "location-switched",
            time: { created: 1000 },
            location: { directory: dirs.projectA },
            previous: { location: { directory: dirs.projectB } }
          }
        ]);
        backend.seedSession({
          id: "ses_foreign_b",
          directory: dirs.projectB,
          title: "Foreign B"
        });
      }
    });

    const desktop = fixture.backend.sessions.find((session) => session.id === "ses_desktop")!;
    expectSuccess(
      await callTool(fixture.connection, "opencode_set_model", {
        projectId: "project-a",
        sessionId: "ses_desktop",
        model: { providerID: "fixture-provider", id: "fixture-alt-model" }
      })
    );
    expectSuccess(
      await callTool(fixture.connection, "opencode_set_agent", {
        projectId: "project-a",
        sessionId: "ses_desktop",
        agent: "plan"
      })
    );
    const sent = expectSuccess(await sendMessage(fixture, "project-a", "ses_desktop", "all-1"));
    expect(sent.accepted).toBe(true);
    fixture.backend.activeSessions.add("ses_desktop");
    const aborted = expectSuccess(
      await callTool(fixture.connection, "opencode_abort", {
        projectId: "project-a",
        sessionId: "ses_desktop"
      })
    );
    expect(aborted.interrupted).toBe(true);
    expect(desktop.permissions).toEqual([{ action: "edit", resource: "*", effect: "allow" }]);

    const promptCount = fixture.backend.requests.filter(
      (request) => request.method === "POST" && request.pathname.endsWith("/prompt")
    ).length;
    fixture.backend.seedPermission("ses_desktop");
    expectToolError(
      await sendMessage(fixture, "project-a", "ses_desktop", "all-busy"),
      "BUSY"
    );
    expect(
      fixture.backend.requests.filter(
        (request) => request.method === "POST" && request.pathname.endsWith("/prompt")
      ).length
    ).toBe(promptCount);
    fixture.backend.permissions.delete("ses_desktop");

    for (const protectedSession of ["ses_child", "ses_moved"]) {
      expectToolError(
        await sendMessage(fixture, "project-a", protectedSession, `blocked-${protectedSession}`),
        "SCOPE"
      );
    }
    expectToolError(
      await sendMessage(fixture, "project-a", "ses_foreign_b", "foreign-a"),
      "SCOPE"
    );
    expectToolError(
      await sendMessage(fixture, "project-b", "ses_desktop", "foreign-b"),
      "SCOPE"
    );
  });
});
