import { rm } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  BACKEND_PASSWORD,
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
type ToolResultLike = {
  isError?: boolean;
  structuredContent?: unknown;
  content?: Array<{ type?: string; text?: string }>;
};
type ToolOutcome = { result?: ToolResultLike; error?: unknown };

type Fixture = {
  root: string;
  projectA: string;
  projectB: string;
  forbidden: string;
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
  behavior?: SessionBackendOptions["behavior"];
  seed?: (
    backend: SessionBackend,
    dirs: { projectA: string; projectB: string; forbidden: string }
  ) => void;
  allowedSessionIdsA?: string[];
  allowedSessionIdsB?: string[];
} = {}): Promise<Fixture> {
  const root = await makeTempDir("stage4-delivery-");
  const projectA = await makeProjectDir(root, "project-a");
  const projectB = await makeProjectDir(root, "project-b");
  const forbidden = await makeProjectDir(root, "forbidden");
  const backend = await startSessionBackend({ behavior: options.behavior });
  options.seed?.(backend, { projectA, projectB, forbidden });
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
        : {})
    },
    {
      id: "project-b",
      name: "Project B",
      directory: projectB,
      ...(options.allowedSessionIdsB
        ? { allowedSessionIds: options.allowedSessionIdsB }
        : {})
    }
  ];
  const gateway = await startTestServer(config);
  const connection = await connectMcp(gateway.port, VALID_TOKEN);
  const fixture: Fixture = {
    root,
    projectA,
    projectB,
    forbidden,
    backend,
    gateway,
    connection
  };
  fixtures.push(fixture);
  return fixture;
}

async function callTool(
  connection: McpConnection,
  name: string,
  args: Record<string, unknown>
): Promise<ToolOutcome> {
  try {
    const result = (await connection.client.callTool({ name, arguments: args })) as ToolResultLike;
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

function expectToolError(
  outcome: ToolOutcome,
  allowedCodes: string | string[]
): Record<string, any> {
  const codes = Array.isArray(allowedCodes) ? allowedCodes : [allowedCodes];
  expect(outcome.error).toBeUndefined();
  expect(outcome.result?.isError).toBe(true);
  const structured = outcome.result?.structuredContent as
    | { ok?: boolean; error?: Record<string, any> }
    | undefined;
  expect(structured?.ok).toBe(false);
  expect(codes).toContain(structured?.error?.code);
  expect(typeof structured?.error?.message).toBe("string");
  expect((structured?.error?.message as string).length).toBeGreaterThan(0);
  return structured?.error ?? {};
}

async function createSession(
  fixture: Fixture,
  projectId = "project-a",
  requestId = "req-session-default",
  title = "Stage 4 task session"
): Promise<string> {
  const created = expectSuccess(
    await callTool(fixture.connection, "opencode_create_session", {
      projectId,
      title,
      requestId
    })
  );
  return created.session.sessionId as string;
}

function promptRequests(fixture: Fixture): Array<Record<string, any>> {
  return fixture.backend.requests.filter(
    (request) => request.method === "POST" && request.pathname.endsWith("/prompt")
  );
}

function interruptRequests(fixture: Fixture): Array<Record<string, any>> {
  return fixture.backend.requests.filter(
    (request) => request.method === "POST" && request.pathname.endsWith("/interrupt")
  );
}

function messageRequests(fixture: Fixture): Array<Record<string, any>> {
  return fixture.backend.requests.filter(
    (request) => request.method === "GET" && request.pathname.endsWith("/message")
  );
}

async function sendMessage(
  connection: McpConnection,
  projectId: string,
  sessionId: string,
  text: string,
  requestId: string
): Promise<ToolOutcome> {
  return await callTool(connection, "opencode_send_message", {
    projectId,
    sessionId,
    text,
    requestId
  });
}

describe("stage 4 async message delivery and status", () => {
  it("accepts a queued native prompt asynchronously with explicit queue/resume and idempotent requestId", async () => {
    const fixture = await startFixture();
    const sessionId = await createSession(fixture, "project-a", "req-session-1");

    const acceptedOutcome = await sendMessage(
      fixture.connection,
      "project-a",
      sessionId,
      "Prepare a safe summary without using tools",
      "req-message-1"
    );
    const accepted = expectSuccess(acceptedOutcome);
    expect(accepted).toMatchObject({
      projectId: "project-a",
      sessionId,
      requestId: "req-message-1",
      accepted: true,
      delivery: "queue",
      resume: true,
      reconciled: false
    });
    expect(accepted.messageId).toMatch(/^msg_/);
    expect(JSON.stringify(accepted)).not.toContain("Prepare a safe summary");
    expect(JSON.stringify(accepted)).not.toMatch(/"assistant"|"finalAnswer"|"outcome"/);

    const requests = promptRequests(fixture);
    expect(requests).toHaveLength(1);
    expect(requests[0]!.pathname).toBe(`/api/session/${sessionId}/prompt`);
    expect(requests[0]!.body).toEqual({
      id: accepted.messageId,
      text: "Prepare a safe summary without using tools",
      delivery: "queue",
      resume: true
    });
    expect(fixture.backend.inboxItems.get(sessionId)).toHaveLength(1);
    expect(fixture.backend.historyMessages.get(sessionId) ?? []).toHaveLength(0);

    const repeat = expectSuccess(
      await sendMessage(
        fixture.connection,
        "project-a",
        sessionId,
        "Prepare a safe summary without using tools",
        "req-message-1"
      )
    );
    expect(repeat.messageId).toBe(accepted.messageId);
    expect(repeat.accepted).toBe(true);
    expect(promptRequests(fixture)).toHaveLength(1);
    expect(fixture.backend.inboxItems.get(sessionId)).toHaveLength(1);

    const changedPayload = expectToolError(
      await sendMessage(
        fixture.connection,
        "project-a",
        sessionId,
        "A completely different task",
        "req-message-1"
      ),
      "VALIDATION"
    );
    expect(JSON.stringify(changedPayload)).not.toContain("Prepare a safe summary");
    expect(JSON.stringify(changedPayload)).not.toContain("different task");
    expect(promptRequests(fixture)).toHaveLength(1);

    const otherSession = await createSession(fixture, "project-a", "req-session-2", "Other");
    const crossSession = expectToolError(
      await sendMessage(
        fixture.connection,
        "project-a",
        otherSession,
        "Prepare a safe summary without using tools",
        "req-message-1"
      ),
      "VALIDATION"
    );
    expect(JSON.stringify(crossSession)).not.toContain(sessionId);

    expectToolError(
      await sendMessage(fixture.connection, "project-a", sessionId, "   ", "req-empty-text"),
      "VALIDATION"
    );
    expectToolError(
      await sendMessage(fixture.connection, "project-a", sessionId, "Valid", "bad request id"),
      "VALIDATION"
    );
    const missingRequestId = await callTool(fixture.connection, "opencode_send_message", {
      projectId: "project-a",
      sessionId,
      text: "Missing request id"
    });
    expect(missingRequestId.error !== undefined || missingRequestId.result?.isError === true).toBe(
      true
    );
  });

  it("returns BUSY for active/pending/uncertain sessions and serializes parallel writes across stateless MCP requests", async () => {
    const fixture = await startFixture();
    const sessionId = await createSession(fixture, "project-a", "req-busy-session");
    const first = expectSuccess(
      await sendMessage(fixture.connection, "project-a", sessionId, "First task", "req-busy-1")
    );
    fixture.backend.deliverUserMessage(sessionId, first.messageId);
    fixture.backend.activeSessions.add(sessionId);

    expectToolError(
      await sendMessage(fixture.connection, "project-a", sessionId, "Second task", "req-busy-2"),
      "BUSY"
    );
    expect(promptRequests(fixture)).toHaveLength(1);

    fixture.backend.completeTurn(sessionId, {
      outcome: "succeeded",
      assistantText: "First done"
    });
    expect(fixture.backend.activeSessions.has(sessionId)).toBe(false);
    fixture.backend.seedInboxItem(sessionId, {
      id: "msg_pending_fixture",
      sessionID: sessionId,
      time: { created: 1_700_000_100_000 },
      type: "user",
      payload: { text: "Pending unrelated input" },
      delivery: "queue"
    });
    expectToolError(
      await sendMessage(fixture.connection, "project-a", sessionId, "Third task", "req-busy-3"),
      "BUSY"
    );
    expect(promptRequests(fixture)).toHaveLength(1);

    fixture.backend.inboxItems.delete(sessionId);
    fixture.backend.deliverUserMessage(sessionId, "msg_pending_fixture");
    fixture.backend.completeTurn(sessionId, { outcome: "succeeded", assistantText: "Pending done" });

    const parallelFixture = await startFixture({ behavior: { promptDelayMs: 150 } });
    const parallelSession = await createSession(parallelFixture, "project-a", "req-parallel");
    const secondConnection = await connectMcp(parallelFixture.gateway.port, VALID_TOKEN);
    try {
      const [left, right] = await Promise.all([
        sendMessage(
          parallelFixture.connection,
          "project-a",
          parallelSession,
          "Parallel left",
          "req-parallel-1"
        ),
        sendMessage(
          secondConnection,
          "project-a",
          parallelSession,
          "Parallel right",
          "req-parallel-2"
        )
      ]);
      const successes = [left, right].filter(
        (outcome) => outcome.result?.isError !== true && outcome.error === undefined
      );
      const busy = [left, right].filter((outcome) => {
        const structured = outcome.result?.structuredContent as
          | { error?: { code?: string } }
          | undefined;
        return structured?.error?.code === "BUSY";
      });
      expect(successes).toHaveLength(1);
      expect(busy).toHaveLength(1);
      expect(promptRequests(parallelFixture)).toHaveLength(1);
    } finally {
      await secondConnection.close().catch(() => undefined);
    }
  });

  it("distinguishes queued/running/permission/input/final/stale/interrupted/idle/unknown states with native message correlation", async () => {
    const fixture = await startFixture();
    const sessionId = await createSession(fixture, "project-a", "req-status-session");
    const otherSession = await createSession(fixture, "project-a", "req-idle-session", "Idle one");

    const idleStatus = expectSuccess(
      await callTool(fixture.connection, "opencode_get_session_status", {
        projectId: "project-a",
        sessionId: otherSession
      })
    );
    expect(idleStatus).toMatchObject({
      projectId: "project-a",
      sessionId: otherSession,
      state: "idle",
      source: "session"
    });

    const queuedMessage = expectSuccess(
      await sendMessage(fixture.connection, "project-a", sessionId, "Long task", "req-status-1")
    );
    const queued = expectSuccess(
      await callTool(fixture.connection, "opencode_get_session_status", {
        projectId: "project-a",
        sessionId,
        messageId: queuedMessage.messageId
      })
    );
    expect(queued).toMatchObject({
      state: "queued",
      source: "inbox",
      targetMessageId: queuedMessage.messageId,
      evidence: {
        targetMessageId: queuedMessage.messageId,
        activeInProcess: false,
        inboxCount: 1,
        pendingPermissions: 0,
        pendingForms: 0
      }
    });

    fixture.backend.deliverUserMessage(sessionId, queuedMessage.messageId);
    fixture.backend.activeSessions.add(sessionId);
    const running = expectSuccess(
      await callTool(fixture.connection, "opencode_get_session_status", {
        projectId: "project-a",
        sessionId,
        messageId: queuedMessage.messageId
      })
    );
    expect(running).toMatchObject({
      state: "running",
      source: "active",
      evidence: {
        targetMessageId: queuedMessage.messageId,
        activeInProcess: true,
        inboxCount: 0
      }
    });

    fixture.backend.seedPermission(sessionId, { id: "per_fixture_1" });
    const waiting = expectSuccess(
      await callTool(fixture.connection, "opencode_get_session_status", {
        projectId: "project-a",
        sessionId,
        messageId: queuedMessage.messageId
      })
    );
    expect(waiting).toMatchObject({
      state: "waiting_permission",
      source: "permission",
      evidence: { pendingPermissions: 1 }
    });
    fixture.backend.permissions.delete(sessionId);

    fixture.backend.seedForm(sessionId, { id: "frm_fixture_1" });
    const needsInput = expectSuccess(
      await callTool(fixture.connection, "opencode_get_session_status", {
        projectId: "project-a",
        sessionId,
        messageId: queuedMessage.messageId
      })
    );
    expect(needsInput).toMatchObject({
      state: "needs_input",
      source: "form",
      evidence: { pendingForms: 1 }
    });
    fixture.backend.forms.delete(sessionId);

    const completed = fixture.backend.completeTurn(sessionId, {
      outcome: "succeeded",
      assistantParts: [
        { type: "text", text: "VISIBLE_FINAL_ANSWER" },
        { type: "reasoning", text: "RAW_REASONING_SECRET" },
        {
          type: "tool",
          id: "tool_1",
          name: "shell",
          executed: true,
          state: { status: "completed", input: "RAW_TOOL_PAYLOAD_SECRET" },
          time: { created: 1 }
        }
      ]
    });
    const succeeded = expectSuccess(
      await callTool(fixture.connection, "opencode_get_session_status", {
        projectId: "project-a",
        sessionId,
        messageId: queuedMessage.messageId
      })
    );
    expect(succeeded).toMatchObject({
      state: "succeeded",
      source: "idle_marker",
      evidence: {
        targetMessageId: queuedMessage.messageId,
        assistantMessageId: completed.assistantMessageId,
        idleMessageId: completed.idleMessageId,
        outcome: "succeeded",
        activeInProcess: false
      }
    });
    const succeededJson = JSON.stringify(succeeded);
    expect(succeededJson).not.toContain("VISIBLE_FINAL_ANSWER");
    expect(succeededJson).not.toContain("RAW_REASONING_SECRET");
    expect(succeededJson).not.toContain("RAW_TOOL_PAYLOAD_SECRET");

    const secondMessage = expectSuccess(
      await sendMessage(fixture.connection, "project-a", sessionId, "Second task", "req-status-2")
    );
    fixture.backend.deliverUserMessage(sessionId, secondMessage.messageId);
    fixture.backend.activeSessions.delete(sessionId);
    const stale = expectSuccess(
      await callTool(fixture.connection, "opencode_get_session_status", {
        projectId: "project-a",
        sessionId,
        messageId: secondMessage.messageId
      })
    );
    expect(stale.state).toBe("unknown");
    expect(stale.evidence.outcome).toBeNull();
    expect(stale.evidence.idleMessageId).toBeNull();
    expect(stale.evidence.targetMessageId).toBe(secondMessage.messageId);

    const failed = fixture.backend.completeTurn(sessionId, {
      outcome: "failed",
      assistantText: "Failed answer"
    });
    const failedStatus = expectSuccess(
      await callTool(fixture.connection, "opencode_get_session_status", {
        projectId: "project-a",
        sessionId,
        messageId: secondMessage.messageId
      })
    );
    expect(failedStatus).toMatchObject({
      state: "failed",
      evidence: {
        targetMessageId: secondMessage.messageId,
        idleMessageId: failed.idleMessageId,
        outcome: "failed"
      }
    });
    const firstStillSucceeded = expectSuccess(
      await callTool(fixture.connection, "opencode_get_session_status", {
        projectId: "project-a",
        sessionId,
        messageId: queuedMessage.messageId
      })
    );
    expect(firstStillSucceeded.state).toBe("succeeded");

    const thirdMessage = expectSuccess(
      await sendMessage(fixture.connection, "project-a", sessionId, "Interruptible task", "req-status-3")
    );
    fixture.backend.deliverUserMessage(sessionId, thirdMessage.messageId);
    fixture.backend.completeTurn(sessionId, { outcome: "interrupted", assistantText: "Partial" });
    const interrupted = expectSuccess(
      await callTool(fixture.connection, "opencode_get_session_status", {
        projectId: "project-a",
        sessionId,
        messageId: thirdMessage.messageId
      })
    );
    expect(interrupted.state).toBe("interrupted");
    expect(interrupted.evidence.outcome).toBe("interrupted");

    const unknown = expectSuccess(
      await callTool(fixture.connection, "opencode_get_session_status", {
        projectId: "project-a",
        sessionId,
        messageId: "msg_missing_native_id"
      })
    );
    expect(unknown).toMatchObject({
      state: "unknown",
      source: "unknown",
      evidence: { targetMessageId: "msg_missing_native_id" }
    });
  });

  it("bounds status polling by waitMs and reports timeout without claiming completion", async () => {
    const fixture = await startFixture();
    const sessionId = await createSession(fixture, "project-a", "req-poll-session");
    const message = expectSuccess(
      await sendMessage(fixture.connection, "project-a", sessionId, "Polled task", "req-poll-1")
    );
    const timer = setTimeout(() => {
      fixture.backend.deliverUserMessage(sessionId, message.messageId);
      fixture.backend.completeTurn(sessionId, {
        outcome: "succeeded",
        assistantText: "Polled answer"
      });
    }, 120);
    try {
      const completed = expectSuccess(
        await callTool(fixture.connection, "opencode_get_session_status", {
          projectId: "project-a",
          sessionId,
          messageId: message.messageId,
          waitMs: 1_000
        })
      );
      expect(completed.state).toBe("succeeded");
      expect(completed.polling.timedOut).toBe(false);
      expect(completed.polling.attempts).toBeGreaterThan(1);
      expect(completed.polling.waitedMs).toBeGreaterThanOrEqual(100);
      expect(completed.polling.waitedMs).toBeLessThan(1_000);
    } finally {
      clearTimeout(timer);
    }

    const second = expectSuccess(
      await sendMessage(fixture.connection, "project-a", sessionId, "Still queued", "req-poll-2")
    );
    const started = Date.now();
    const timedOut = expectSuccess(
      await callTool(fixture.connection, "opencode_get_session_status", {
        projectId: "project-a",
        sessionId,
        messageId: second.messageId,
        waitMs: 80
      })
    );
    const elapsed = Date.now() - started;
    expect(timedOut.state).toBe("queued");
    expect(timedOut.polling.timedOut).toBe(true);
    expect(elapsed).toBeLessThan(1_000);
    expect(elapsed).toBeGreaterThanOrEqual(60);
    expectToolError(
      await callTool(fixture.connection, "opencode_get_session_status", {
        projectId: "project-a",
        sessionId,
        messageId: second.messageId,
        waitMs: 60_000
      }),
      "VALIDATION"
    );
  });

  it("returns bounded, paginated, filtered visible history with opaque continuations and safe fields", async () => {
    const fixture = await startFixture();
    const sessionId = await createSession(fixture, "project-a", "req-history-session");
    const otherSession = await createSession(fixture, "project-a", "req-history-other", "Other");

    const messages: BackendMessage[] = [];
    for (let index = 1; index <= 6; index += 1) {
      const created = 1_700_000_000_000 + index * 1000;
      if (index % 2 === 1) {
        messages.push({
          id: `msg_history_user_${index}`,
          time: { created },
          text: `User visible ${index}`,
          type: "user"
        });
      } else {
        messages.push({
          id: `msg_history_assistant_${index}`,
          time: { created, completed: created + 500 },
          type: "assistant",
          agent: "build",
          model: { id: "fixture-model", providerID: "fixture-provider", variant: "default" },
          content: [
            { type: "text", text: `Assistant visible ${index}` },
            { type: "reasoning", text: "RAW_REASONING_SECRET" },
            {
              type: "tool",
              id: "tool_fixture",
              name: "shell",
              executed: true,
              state: { status: "completed", input: "RAW_TOOL_PAYLOAD_SECRET" },
              time: { created }
            }
          ],
          finish: "stop",
          credentialID: "credential-secret-id",
          metadata: { raw: "RAW_METADATA_SECRET" }
        });
      }
    }
    for (const message of messages) fixture.backend.seedHistoryMessage(sessionId, message);
    fixture.backend.seedHistoryMessage(sessionId, {
      id: "msg_history_system",
      time: { created: 1_700_000_010_000 },
      type: "system",
      text: "SYSTEM_SECRET"
    });
    fixture.backend.seedHistoryMessage(sessionId, {
      id: "msg_history_synthetic",
      time: { created: 1_700_000_011_000 },
      type: "synthetic",
      text: "SYNTHETIC_SECRET"
    });
    fixture.backend.seedHistoryMessage(sessionId, {
      id: "msg_history_model_switch",
      time: { created: 1_700_000_012_000 },
      type: "model-switched",
      model: { id: "fixture-model", providerID: "fixture-provider" }
    });
    fixture.backend.seedHistoryMessage(sessionId, {
      id: "msg_history_huge",
      time: { created: 1_700_000_013_000 },
      type: "assistant",
      agent: "build",
      model: { id: "fixture-model", providerID: "fixture-provider" },
      content: [{ type: "text", text: "H".repeat(50_000) }],
      finish: "stop"
    });

    const first = expectSuccess(
      await callTool(fixture.connection, "opencode_get_messages", {
        projectId: "project-a",
        sessionId,
        limit: 2
      })
    );
    expect(first).toMatchObject({
      projectId: "project-a",
      sessionId,
      filter: "all",
      limit: 2
    });
    expect(first.messages.length).toBeLessThanOrEqual(2);
    expect(first.hasMore).toBe(true);
    expect(typeof first.nextCursor).toBe("string");
    expect(first.nextCursor.length).toBeLessThanOrEqual(64);
    expect(first.messages[0]).toMatchObject({ role: "assistant" });
    const firstJson = JSON.stringify(first);
    for (const secret of [
      "RAW_REASONING_SECRET",
      "RAW_TOOL_PAYLOAD_SECRET",
      "RAW_METADATA_SECRET",
      "SYSTEM_SECRET",
      "SYNTHETIC_SECRET",
      "credential-secret-id",
      fixture.projectA
    ]) {
      expect(firstJson).not.toContain(secret);
    }
    expect(firstJson).not.toMatch(/"metadata"|"credentialID"|"tokens"|"cost"/);

    const requestsBeforeInvalid = messageRequests(fixture).length;
    expectToolError(
      await callTool(fixture.connection, "opencode_get_messages", {
        projectId: "project-a",
        sessionId,
        limit: 2,
        cursor: "forged-message-cursor"
      }),
      "VALIDATION"
    );
    expectToolError(
      await callTool(fixture.connection, "opencode_get_messages", {
        projectId: "project-b",
        sessionId,
        limit: 2,
        cursor: first.nextCursor
      }),
      "SCOPE"
    );
    expectToolError(
      await callTool(fixture.connection, "opencode_get_messages", {
        projectId: "project-a",
        sessionId: otherSession,
        limit: 2,
        cursor: first.nextCursor
      }),
      "VALIDATION"
    );
    expectToolError(
      await callTool(fixture.connection, "opencode_get_messages", {
        projectId: "project-a",
        sessionId,
        limit: 3,
        cursor: first.nextCursor
      }),
      "VALIDATION"
    );
    expectToolError(
      await callTool(fixture.connection, "opencode_get_messages", {
        projectId: "project-a",
        sessionId,
        limit: 2,
        filter: "user",
        cursor: first.nextCursor
      }),
      "VALIDATION"
    );
    expect(messageRequests(fixture).length).toBe(requestsBeforeInvalid);

    const collected = new Map<string, Record<string, any>>();
    for (const message of first.messages) collected.set(message.messageId, message);
    let cursor: string | null = first.nextCursor;
    let pages = 1;
    while (cursor && pages < 10) {
      const page = expectSuccess(
        await callTool(fixture.connection, "opencode_get_messages", {
          projectId: "project-a",
          sessionId,
          limit: 2,
          cursor
        })
      );
      for (const message of page.messages) collected.set(message.messageId, message);
      cursor = page.nextCursor;
      pages += 1;
    }
    expect([...collected.keys()].sort()).toEqual(
      [
        "msg_history_user_1",
        "msg_history_assistant_2",
        "msg_history_user_3",
        "msg_history_assistant_4",
        "msg_history_user_5",
        "msg_history_assistant_6",
        "msg_history_huge"
      ].sort()
    );
    const huge = collected.get("msg_history_huge");
    expect(huge).toBeDefined();
    expect(huge?.truncated).toBe(true);
    expect(Buffer.byteLength(huge?.text ?? "", "utf8")).toBeLessThanOrEqual(128 * 1024);
    expect(JSON.stringify([...collected.values()])).not.toContain("RAW_REASONING_SECRET");

    const userOnly = expectSuccess(
      await callTool(fixture.connection, "opencode_get_messages", {
        projectId: "project-a",
        sessionId,
        limit: 10,
        filter: "user"
      })
    );
    expect(userOnly.messages.every((message: { role: string }) => message.role === "user")).toBe(
      true
    );
    expect(userOnly.messages.map((message: { messageId: string }) => message.messageId).sort()).toEqual(
      ["msg_history_user_1", "msg_history_user_3", "msg_history_user_5"]
    );
    const assistantOnly = expectSuccess(
      await callTool(fixture.connection, "opencode_get_messages", {
        projectId: "project-a",
        sessionId,
        limit: 10,
        filter: "assistant"
      })
    );
    expect(
      assistantOnly.messages.every((message: { role: string }) => message.role === "assistant")
    ).toBe(true);
  });

  it("interrupts only scoped work with explicit resume=false and warns about other processes", async () => {
    const fixture = await startFixture();
    const sessionId = await createSession(fixture, "project-a", "req-abort-session");
    const otherSession = await createSession(fixture, "project-a", "req-abort-other", "Other");
    fixture.backend.activeSessions.add(sessionId);

    const interrupted = expectSuccess(
      await callTool(fixture.connection, "opencode_abort", {
        projectId: "project-a",
        sessionId
      })
    );
    expect(interrupted).toMatchObject({
      projectId: "project-a",
      sessionId,
      interrupted: true,
      outcome: "interrupted"
    });
    expect(interrupted.scopeWarning).toMatch(/process|desktop/i);
    expect(fixture.backend.activeSessions.has(sessionId)).toBe(false);
    expect(interruptRequests(fixture)).toHaveLength(1);
    expect(interruptRequests(fixture)[0]!.pathname).toBe(`/api/session/${sessionId}/interrupt`);
    expect(interruptRequests(fixture)[0]!.query.resume).toBe("false");

    const idle = expectSuccess(
      await callTool(fixture.connection, "opencode_abort", {
        projectId: "project-a",
        sessionId
      })
    );
    expect(idle).toMatchObject({
      interrupted: false,
      outcome: "not_running"
    });
    expect(interruptRequests(fixture)).toHaveLength(2);

    const beforeForeign = interruptRequests(fixture).length;
    expectToolError(
      await callTool(fixture.connection, "opencode_abort", {
        projectId: "project-b",
        sessionId: otherSession
      }),
      "SCOPE"
    );
    expect(interruptRequests(fixture)).toHaveLength(beforeForeign);

    fixture.backend.behavior.failInterruptStatus = 503;
    const failure = expectToolError(
      await callTool(fixture.connection, "opencode_abort", {
        projectId: "project-a",
        sessionId
      }),
      "UPSTREAM_UNAVAILABLE"
    );
    expect(JSON.stringify(failure)).not.toContain("interrupt_failed");
    expect(interruptRequests(fixture)).toHaveLength(beforeForeign + 1);
  });

  it("enforces restrictive permission policy and explicit owner allowlist for existing sessions", async () => {
    const fixture = await startFixture({
      seed: (backend, dirs) => {
        backend.seedSession({
          id: "ses_existing_allowed",
          directory: dirs.projectA,
          title: "Existing allowed",
          permissions: [{ action: "*", resource: "*", effect: "deny" }]
        });
        backend.seedSession({
          id: "ses_existing_not_allowed",
          directory: dirs.projectA,
          title: "Existing not allowed",
          permissions: [{ action: "*", resource: "*", effect: "deny" }]
        });
        backend.seedSession({
          id: "ses_existing_incompatible",
          directory: dirs.projectA,
          title: "Existing incompatible policy"
        });
      },
      allowedSessionIdsA: ["ses_existing_allowed", "ses_existing_incompatible"]
    });

    const managedSession = await createSession(fixture, "project-a", "req-policy-managed");
    const createRequest = fixture.backend.requests.find(
      (request) => request.method === "POST" && request.pathname === "/api/session"
    );
    expect(createRequest?.body).toMatchObject({
      permissions: [{ action: "*", resource: "*", effect: "deny" }]
    });
    expect(createRequest?.body).toHaveProperty("metadata");
    const managedSend = expectSuccess(
      await sendMessage(
        fixture.connection,
        "project-a",
        managedSession,
        "Managed task",
        "req-policy-send-1"
      )
    );
    expect(managedSend.accepted).toBe(true);

    const beforeNotAllowed = promptRequests(fixture).length;
    expectToolError(
      await sendMessage(
        fixture.connection,
        "project-a",
        "ses_existing_not_allowed",
        "Not allowed task",
        "req-policy-send-2"
      ),
      "SCOPE"
    );
    expect(promptRequests(fixture)).toHaveLength(beforeNotAllowed);

    const incompatiblePolicy = expectToolError(
      await sendMessage(
        fixture.connection,
        "project-a",
        "ses_existing_incompatible",
        "Incompatible policy task",
        "req-policy-send-3"
      ),
      "SCOPE"
    );
    expect(JSON.stringify(incompatiblePolicy)).not.toContain("Existing incompatible");
    expect(promptRequests(fixture)).toHaveLength(beforeNotAllowed);
    const existingSession = fixture.backend.sessions.find(
      (session) => session.id === "ses_existing_incompatible"
    );
    expect(existingSession?.permissions).toEqual([
      { action: "*", resource: "*", effect: "ask" }
    ]);

    const allowedSend = expectSuccess(
      await sendMessage(
        fixture.connection,
        "project-a",
        "ses_existing_allowed",
        "Explicitly allowed task",
        "req-policy-send-4"
      )
    );
    expect(allowedSend.accepted).toBe(true);
    expect(promptRequests(fixture)).toHaveLength(beforeNotAllowed + 1);
  });

  it("reconciles ambiguous prompt mutations through native message/inbox IDs without retrying POST", async () => {
    const fixture = await startFixture();
    const sessionId = await createSession(fixture, "project-a", "req-ambiguous-session");

    fixture.backend.behavior.commitThenFailPromptStatus = 503;
    const committed = expectSuccess(
      await sendMessage(
        fixture.connection,
        "project-a",
        sessionId,
        "Committed before failure",
        "req-ambiguous-message-1"
      )
    );
    expect(committed.accepted).toBe(true);
    expect(committed.reconciled).toBe(true);
    expect(committed.messageId).toMatch(/^msg_/);
    expect(promptRequests(fixture)).toHaveLength(1);
    expect(fixture.backend.inboxItems.get(sessionId)).toHaveLength(1);

    fixture.backend.deliverUserMessage(sessionId, committed.messageId);
    fixture.backend.completeTurn(sessionId, {
      outcome: "succeeded",
      assistantText: "First ambiguous task finished"
    });
    fixture.backend.behavior.commitThenFailPromptStatus = undefined;
    fixture.backend.behavior.failPromptStatus = 503;
    const failedOutcome = await sendMessage(
      fixture.connection,
      "project-a",
      sessionId,
      "Never committed",
      "req-ambiguous-message-2"
    );
    const failed = expectToolError(failedOutcome, ["TIMEOUT_OR_UNKNOWN", "UPSTREAM_UNAVAILABLE"]);
    expect(failed.message).toMatch(/unknown|unavailable|retry/i);
    expect(promptRequests(fixture)).toHaveLength(2);
    expect(fixture.backend.inboxItems.get(sessionId) ?? []).toHaveLength(0);

    fixture.backend.behavior.failPromptStatus = undefined;
    const retried = expectSuccess(
      await sendMessage(
        fixture.connection,
        "project-a",
        sessionId,
        "Never committed",
        "req-ambiguous-message-2"
      )
    );
    expect(retried.messageId).toMatch(/^msg_/);
    expect(retried.accepted).toBe(true);
    expect(promptRequests(fixture)).toHaveLength(3);
    expect(fixture.backend.inboxItems.get(sessionId)).toHaveLength(1);
  });

  it("recovers native status, visible history and requestId idempotency after Gateway restart", async () => {
    const fixture = await startFixture();
    const sessionId = await createSession(fixture, "project-a", "req-restart-session");
    const first = expectSuccess(
      await sendMessage(
        fixture.connection,
        "project-a",
        sessionId,
        "Persist across restart",
        "req-restart-message"
      )
    );
    fixture.backend.deliverUserMessage(sessionId, first.messageId);
    fixture.backend.completeTurn(sessionId, {
      outcome: "succeeded",
      assistantText: "Persisted native answer"
    });
    await fixture.connection.close();
    await fixture.gateway.close();

    const port = await freePort();
    const config = await makeTestGatewayConfig({
      port,
      projectDir: fixture.projectA,
      stateDir: join(fixture.root, "state-restarted"),
      backendUrl: fixture.backend.url
    });
    config.projects = [
      { id: "project-a", name: "Project A", directory: fixture.projectA },
      { id: "project-b", name: "Project B", directory: fixture.projectB }
    ];
    fixture.gateway = await startTestServer(config);
    fixture.connection = await connectMcp(fixture.gateway.port, VALID_TOKEN);

    const status = expectSuccess(
      await callTool(fixture.connection, "opencode_get_session_status", {
        projectId: "project-a",
        sessionId,
        messageId: first.messageId
      })
    );
    expect(status).toMatchObject({
      state: "succeeded",
      evidence: { targetMessageId: first.messageId, outcome: "succeeded" }
    });

    const history = expectSuccess(
      await callTool(fixture.connection, "opencode_get_messages", {
        projectId: "project-a",
        sessionId,
        limit: 10
      })
    );
    expect(
      history.messages.some(
        (message: { role: string; text: string }) =>
          message.role === "assistant" && message.text === "Persisted native answer"
      )
    ).toBe(true);

    const repeated = expectSuccess(
      await sendMessage(
        fixture.connection,
        "project-a",
        sessionId,
        "Persist across restart",
        "req-restart-message"
      )
    );
    expect(repeated.messageId).toBe(first.messageId);
    expect(promptRequests(fixture)).toHaveLength(1);
    expectToolError(
      await sendMessage(
        fixture.connection,
        "project-a",
        sessionId,
        "Changed after restart",
        "req-restart-message"
      ),
      "VALIDATION"
    );
    expect(promptRequests(fixture)).toHaveLength(1);
  });

  it("enforces session scope for status, history and send across projects and recovered project locations", async () => {
    const fixture = await startFixture({
      seed: (backend, dirs) => {
        backend.seedSession({
          id: "ses_foreign_b",
          directory: dirs.projectB,
          title: "FOREIGN_B_TITLE",
          permissions: [{ action: "*", resource: "*", effect: "deny" }]
        });
      }
    });
    const sessionId = await createSession(fixture, "project-a", "req-scope-session");
    const before = promptRequests(fixture).length;
    expectToolError(
      await sendMessage(
        fixture.connection,
        "project-b",
        sessionId,
        "Cross-project write",
        "req-scope-write"
      ),
      "SCOPE"
    );
    expect(promptRequests(fixture)).toHaveLength(before);
    expectToolError(
      await callTool(fixture.connection, "opencode_get_session_status", {
        projectId: "project-a",
        sessionId: "ses_foreign_b"
      }),
      "SCOPE"
    );
    const messagesError = expectToolError(
      await callTool(fixture.connection, "opencode_get_messages", {
        projectId: "project-a",
        sessionId: "ses_foreign_b"
      }),
      "SCOPE"
    );
    expect(JSON.stringify(messagesError)).not.toContain("FOREIGN_B_TITLE");
  });
});
