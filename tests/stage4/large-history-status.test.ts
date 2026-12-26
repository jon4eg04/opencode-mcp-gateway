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
  type BackendMessage,
  type SessionBackend,
  type SessionBackendOptions
} from "../helpers/opencode-v2-session-server.js";

type McpConnection = Awaited<ReturnType<typeof connectMcp>>;
type ToolOutcome = { result?: any; error?: unknown };
type Fixture = {
  root: string;
  projectA: string;
  backend: SessionBackend;
  gateway: TestServer;
  connection: McpConnection;
};

const fixtures: Fixture[] = [];
const HUGE_SECRET = "HUGE_TOOL_PAYLOAD_SECRET_";
const OLD_USER_SECRET = "OLD_USER_SECRET_DO_NOT_EXPOSE";
const LARGE_CORRELATION_LIMITATION = "large_history_bounded_correlation";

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
  behavior?: SessionBackendOptions["behavior"];
} = {}): Promise<Fixture> {
  const root = await makeTempDir("stage4-large-history-");
  const projectA = await makeProjectDir(root, "project-a");
  const backend = await startSessionBackend({ behavior: options.behavior });
  const port = await freePort();
  const config = await makeTestGatewayConfig({
    port,
    projectDir: projectA,
    stateDir: join(root, "state"),
    backendUrl: backend.url
  });
  config.projects = [{ id: "project-a", name: "Project A", directory: projectA }];
  const gateway = await startTestServer(config);
  const connection = await connectMcp(gateway.port, VALID_TOKEN);
  const fixture = { root, projectA, backend, gateway, connection };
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

async function createManaged(fixture: Fixture, requestId: string): Promise<string> {
  const created = expectSuccess(
    await callTool(fixture.connection, "opencode_create_session", {
      projectId: "project-a",
      title: `Large history ${requestId}`,
      requestId
    })
  );
  return created.session.sessionId as string;
}

function userMessage(id: string, created: number, text = "task text"): BackendMessage {
  return { id, time: { created }, text, type: "user" };
}

function idleMessage(
  id: string,
  created: number,
  outcome: "succeeded" | "failed" | "interrupted"
): BackendMessage {
  return { id, time: { created }, type: "idle", outcome };
}

function assistantMessage(
  id: string,
  created: number,
  text = "visible answer"
): BackendMessage {
  return {
    id,
    type: "assistant",
    time: { created, completed: created + 1 },
    agent: "build",
    model: { id: "fixture-model", providerID: "fixture-provider", variant: "default" },
    content: [
      { type: "text", text }
    ],
    finish: "stop"
  };
}

function hugeAssistant(id: string, created: number): BackendMessage {
  return {
    id,
    type: "assistant",
    time: { created, completed: created + 1 },
    agent: "build",
    model: { id: "fixture-model", providerID: "fixture-provider", variant: "default" },
    content: [
      { type: "text", text: "VISIBLE" },
      {
        type: "tool",
        id: `tool_${id}`,
        name: "shell",
        executed: true,
        state: { status: "completed", input: HUGE_SECRET + "X".repeat(600 * 1024) },
        time: { created }
      }
    ],
    finish: "stop"
  };
}

function promptRequests(fixture: Fixture): Array<Record<string, any>> {
  return fixture.backend.requests.filter(
    (request) => request.method === "POST" && request.pathname.endsWith("/prompt")
  );
}

function assertNoSensitiveHistory(fixture: Fixture, value: unknown): void {
  const serialized = JSON.stringify(value);
  expect(serialized).not.toContain(HUGE_SECRET);
  expect(serialized).not.toContain(OLD_USER_SECRET);
  const messageRequests = fixture.backend.requests.filter(
    (request) => request.method === "GET" && /\/message$/.test(request.pathname)
  );
  for (const request of messageRequests) {
    if (request.query.type !== undefined) {
      expect(["user", "idle", "assistant", "system", "location-switched"]).toContain(request.query.type);
    }
  }
}

async function seedLargeCompletedNativeHistory(
  fixture: Fixture,
  sessionId: string,
  outcome: "succeeded" | "failed" | "interrupted"
): Promise<{ latestUserId: string; latestIdleId: string }> {
  fixture.backend.seedHistoryMessage(
    sessionId,
    userMessage("msg_old_target", 9000, OLD_USER_SECRET)
  );
  fixture.backend.seedHistoryMessage(sessionId, hugeAssistant("msg_huge_old", 10));
  fixture.backend.seedHistoryMessage(sessionId, idleMessage("msg_idle_old", 5, "succeeded"));
  fixture.backend.seedHistoryMessage(
    sessionId,
    userMessage("msg_latest_user", 100, "latest task text")
  );
  fixture.backend.seedHistoryMessage(sessionId, hugeAssistant("msg_huge_latest", 20));
  const latestIdleId = `msg_idle_latest_${outcome}`;
  fixture.backend.seedHistoryMessage(
    sessionId,
    idleMessage(latestIdleId, 1, outcome)
  );
  return { latestUserId: "msg_latest_user", latestIdleId };
}

describe("stage 4 large history status and write safety", () => {
  it.each(["succeeded", "failed", "interrupted"] as const)(
    "correlates the latest target's %s outcome from native newest order despite oversized tool records and non-monotonic timestamps",
    async (outcome) => {
      const fixture = await startFixture({ behavior: { messageOrder: "insertion" } });
      const sessionId = await createManaged(fixture, `large-correlate-${outcome}`);
      const { latestUserId, latestIdleId } = await seedLargeCompletedNativeHistory(
        fixture,
        sessionId,
        outcome
      );

      const latest = expectSuccess(
        await callTool(fixture.connection, "opencode_get_session_status", {
          projectId: "project-a",
          sessionId,
          messageId: latestUserId
        })
      );
      expect(latest).toMatchObject({
        state: outcome,
        source: "idle_marker",
        limitation: LARGE_CORRELATION_LIMITATION,
        evidence: {
          targetMessageId: latestUserId,
          assistantMessageId: null,
          idleMessageId: latestIdleId,
          outcome
        }
      });
      assertNoSensitiveHistory(fixture, latest);

      const noTarget = expectSuccess(
        await callTool(fixture.connection, "opencode_get_session_status", {
          projectId: "project-a",
          sessionId
        })
      );
      expect(noTarget).toMatchObject({
        state: outcome,
        source: "idle_marker",
        limitation: LARGE_CORRELATION_LIMITATION,
        evidence: { idleMessageId: latestIdleId, outcome }
      });
      assertNoSensitiveHistory(fixture, noTarget);

      const staleOldTarget = expectSuccess(
        await callTool(fixture.connection, "opencode_get_session_status", {
          projectId: "project-a",
          sessionId,
          messageId: "msg_old_target"
        })
      );
      expect(staleOldTarget.state).toBe("unknown");
      expect(staleOldTarget.evidence.outcome).toBeNull();
      expect(staleOldTarget.evidence.idleMessageId).toBeNull();
      expect(staleOldTarget.evidence.targetMessageId).toBe("msg_old_target");
      assertNoSensitiveHistory(fixture, staleOldTarget);
    }
  );

  it("does not let a delayed type-filtered newest-user/oldest-idle race turn an old target into success", async () => {
    const fixture = await startFixture({ behavior: { messageOrder: "insertion" } });
    const sessionId = await createManaged(fixture, "large-native-race");
    const { latestUserId } = await seedLargeCompletedNativeHistory(
      fixture,
      sessionId,
      "succeeded"
    );
    let raced = false;
    fixture.backend.behavior.onRequest = (method, pathname, query) => {
      if (
        !raced &&
        method === "GET" &&
        pathname === `/api/session/${sessionId}/message` &&
        query.type === "user"
      ) {
        raced = true;
        fixture.backend.seedHistoryMessage(
          sessionId,
          userMessage("msg_race_newer_user", 1, "appeared during anchor check")
        );
      }
    };

    const status = expectSuccess(
      await callTool(fixture.connection, "opencode_get_session_status", {
        projectId: "project-a",
        sessionId,
        messageId: latestUserId
      })
    );
    expect(raced).toBe(true);
    expect(status.state).toBe("unknown");
    expect(status.evidence.outcome).toBeNull();
    expect(status.evidence.idleMessageId).toBeNull();
    fixture.backend.behavior.onRequest = undefined;
  });

  it("rechecks the native head after latest-user read and does not attribute the old idle outcome to a user that appeared between requests", async () => {
    const fixture = await startFixture({ behavior: { messageOrder: "insertion" } });
    const sessionId = await createManaged(fixture, "large-head-recheck-race");
    const { latestUserId } = await seedLargeCompletedNativeHistory(
      fixture,
      sessionId,
      "succeeded"
    );
    let unfilteredHeadReads = 0;
    fixture.backend.behavior.onRequest = (method, pathname, query) => {
      if (
        method === "GET" &&
        pathname === `/api/session/${sessionId}/message` &&
        query.type === undefined &&
        query.limit === "1"
      ) {
        unfilteredHeadReads += 1;
        if (unfilteredHeadReads === 2) {
          fixture.backend.seedHistoryMessage(
            sessionId,
            userMessage("msg_between_requests_user", 1, "new user between head checks")
          );
        }
      }
    };

    const status = expectSuccess(
      await callTool(fixture.connection, "opencode_get_session_status", {
        projectId: "project-a",
        sessionId,
        messageId: latestUserId
      })
    );
    expect(unfilteredHeadReads).toBe(2);
    expect(status.state).toBe("unknown");
    expect(status.evidence.outcome).toBeNull();
    expect(status.evidence.idleMessageId).toBeNull();
    expect(status.evidence.targetMessageId).toBe(latestUserId);
    fixture.backend.behavior.onRequest = undefined;
  });

  it("adapts page size down for a long history of individually bounded records without losing native order", async () => {
    const fixture = await startFixture();
    const sessionId = await createManaged(fixture, "large-many-records");
    for (let index = 0; index < 60; index += 1) {
      fixture.backend.seedHistoryMessage(
        sessionId,
        assistantMessage(
          `msg_many_${index}`,
          1_700_000_000_000 + index * 1000,
          `OLD_${index}_` + "M".repeat(12 * 1024)
        )
      );
    }
    fixture.backend.seedHistoryMessage(
      sessionId,
      userMessage("msg_latest_bounded", 1_700_000_100_000, "latest bounded task")
    );
    fixture.backend.seedHistoryMessage(
      sessionId,
      assistantMessage("msg_answer_bounded", 1_700_000_101_000, "LATEST_VISIBLE")
    );
    fixture.backend.seedHistoryMessage(
      sessionId,
      idleMessage("msg_idle_bounded", 1_700_000_102_000, "succeeded")
    );

    const status = expectSuccess(
      await callTool(fixture.connection, "opencode_get_session_status", {
        projectId: "project-a",
        sessionId,
        messageId: "msg_latest_bounded"
      })
    );
    expect(status).toMatchObject({
      state: "succeeded",
      source: "idle_marker",
      evidence: {
        targetMessageId: "msg_latest_bounded",
        assistantMessageId: "msg_answer_bounded",
        idleMessageId: "msg_idle_bounded",
        outcome: "succeeded"
      }
    });
    const messageRequests = fixture.backend.requests.filter(
      (request) =>
        request.method === "GET" &&
        request.pathname === `/api/session/${sessionId}/message`
    );
    expect(
      messageRequests.some(
        (request) => request.query.type === undefined && request.query.limit !== "50"
      )
    ).toBe(true);
  });

  it("preserves reliable running/permission/form evidence only for the latest target when the newest record itself exceeds the cap", async () => {
    const fixture = await startFixture({ behavior: { messageOrder: "insertion" } });
    const activeSession = await createManaged(fixture, "large-active-session");
    fixture.backend.seedHistoryMessage(
      activeSession,
      userMessage("msg_active_old", 500, OLD_USER_SECRET)
    );
    fixture.backend.seedHistoryMessage(
      activeSession,
      userMessage("msg_active_latest", 1, "latest active task")
    );
    fixture.backend.seedHistoryMessage(
      activeSession,
      hugeAssistant("msg_active_huge_newest", 2)
    );
    fixture.backend.activeSessions.add(activeSession);

    const latestRunning = expectSuccess(
      await callTool(fixture.connection, "opencode_get_session_status", {
        projectId: "project-a",
        sessionId: activeSession,
        messageId: "msg_active_latest"
      })
    );
    expect(latestRunning).toMatchObject({
      state: "running",
      source: "active",
      evidence: { targetMessageId: "msg_active_latest", activeInProcess: true }
    });
    assertNoSensitiveHistory(fixture, latestRunning);
    expect(
      (
        await callTool(fixture.connection, "opencode_get_session_status", {
          projectId: "project-a",
          sessionId: activeSession
        })
      ).result?.structuredContent
    ).toMatchObject({ state: "running", source: "active" });
    expect(
      (
        await callTool(fixture.connection, "opencode_get_session_status", {
          projectId: "project-a",
          sessionId: activeSession,
          messageId: "msg_active_old"
        })
      ).result?.structuredContent
    ).toMatchObject({ state: "unknown" });

    const permissionSession = await createManaged(fixture, "large-permission-session");
    fixture.backend.seedHistoryMessage(
      permissionSession,
      userMessage("msg_permission_old", 500)
    );
    fixture.backend.seedHistoryMessage(
      permissionSession,
      userMessage("msg_permission_latest", 1)
    );
    fixture.backend.seedHistoryMessage(
      permissionSession,
      hugeAssistant("msg_permission_huge_newest", 2)
    );
    fixture.backend.seedPermission(permissionSession, { id: "per_large_1" });
    const latestWaiting = expectSuccess(
      await callTool(fixture.connection, "opencode_get_session_status", {
        projectId: "project-a",
        sessionId: permissionSession,
        messageId: "msg_permission_latest"
      })
    );
    expect(latestWaiting).toMatchObject({
      state: "waiting_permission",
      source: "permission",
      evidence: { pendingPermissions: 1 }
    });
    expect(
      (
        await callTool(fixture.connection, "opencode_get_session_status", {
          projectId: "project-a",
          sessionId: permissionSession,
          messageId: "msg_permission_old"
        })
      ).result?.structuredContent
    ).toMatchObject({ state: "unknown", evidence: { pendingPermissions: 1 } });

    fixture.backend.permissions.delete(permissionSession);
    fixture.backend.seedForm(permissionSession, { id: "frm_large_1" });
    const latestNeedsInput = expectSuccess(
      await callTool(fixture.connection, "opencode_get_session_status", {
        projectId: "project-a",
        sessionId: permissionSession,
        messageId: "msg_permission_latest"
      })
    );
    expect(latestNeedsInput).toMatchObject({
      state: "needs_input",
      source: "form",
      evidence: { pendingForms: 1 }
    });
  });

  it("keeps oversized/ambiguous writes BUSY, does not auto-retry, and allows an idempotent write only after a native newest-idle proof", async () => {
    const fixture = await startFixture({ behavior: { messageOrder: "insertion" } });
    const incompleteSession = await createManaged(fixture, "large-write-incomplete");
    fixture.backend.seedHistoryMessage(
      incompleteSession,
      userMessage("msg_incomplete_user", 100, "unfinished")
    );
    fixture.backend.seedHistoryMessage(
      incompleteSession,
      hugeAssistant("msg_incomplete_huge_newest", 200)
    );
    const incompleteError = expectToolError(
      await callTool(fixture.connection, "opencode_send_message", {
        projectId: "project-a",
        sessionId: incompleteSession,
        text: "Must remain blocked",
        requestId: "large-write-incomplete-1"
      }),
      "BUSY"
    );
    expect(String(incompleteError.message)).toMatch(/history|safe response limit/i);
    expect(promptRequests(fixture)).toHaveLength(0);

    const pendingSession = await createManaged(fixture, "large-write-pending");
    fixture.backend.seedHistoryMessage(
      pendingSession,
      userMessage("msg_pending_large_user", 100, "completed")
    );
    fixture.backend.seedHistoryMessage(
      pendingSession,
      hugeAssistant("msg_pending_large_huge", 200)
    );
    fixture.backend.seedHistoryMessage(
      pendingSession,
      idleMessage("msg_pending_large_idle", 300, "succeeded")
    );
    fixture.backend.seedPermission(pendingSession, { id: "per_large_write" });
    expectToolError(
      await callTool(fixture.connection, "opencode_send_message", {
        projectId: "project-a",
        sessionId: pendingSession,
        text: "Must remain blocked by permission",
        requestId: "large-write-pending-1"
      }),
      "BUSY"
    );
    expect(promptRequests(fixture)).toHaveLength(0);

    const allowedSession = await createManaged(fixture, "large-write-allowed");
    fixture.backend.seedHistoryMessage(
      allowedSession,
      userMessage("msg_allowed_user", 300, "old task")
    );
    fixture.backend.seedHistoryMessage(
      allowedSession,
      hugeAssistant("msg_allowed_huge", 10)
    );
    fixture.backend.seedHistoryMessage(
      allowedSession,
      idleMessage("msg_allowed_idle", 1, "succeeded")
    );
    const first = expectSuccess(
      await callTool(fixture.connection, "opencode_send_message", {
        projectId: "project-a",
        sessionId: allowedSession,
        text: "Exactly once after oversized completed history",
        requestId: "large-write-allowed-1"
      })
    );
    expect(first).toMatchObject({
      sessionId: allowedSession,
      accepted: true,
      delivery: "queue",
      resume: true,
      reconciled: false
    });
    expect(promptRequests(fixture)).toHaveLength(1);

    const repeat = expectSuccess(
      await callTool(fixture.connection, "opencode_send_message", {
        projectId: "project-a",
        sessionId: allowedSession,
        text: "Exactly once after oversized completed history",
        requestId: "large-write-allowed-1"
      })
    );
    expect(repeat.messageId).toBe(first.messageId);
    expect(repeat.reconciled).toBe(true);
    expect(promptRequests(fixture)).toHaveLength(1);

    expectToolError(
      await callTool(fixture.connection, "opencode_send_message", {
        projectId: "project-a",
        sessionId: allowedSession,
        text: "Changed payload with same requestId",
        requestId: "large-write-allowed-1"
      }),
      "VALIDATION"
    );
    expect(promptRequests(fixture)).toHaveLength(1);
    assertNoSensitiveHistory(fixture, first);
  });
});
