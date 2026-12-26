import { createHash } from "node:crypto";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { OpencodeClient } from "../../src/opencode/client.js";
import { ProjectRegistry } from "../../src/security/projects.js";
import { SessionAccessor } from "../../src/sessions/accessor.js";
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
  seed?: (backend: SessionBackend, dirs: { projectA: string; projectB: string }) => void;
  allowedSessionIdsA?: string[];
} = {}): Promise<Fixture> {
  const root = await makeTempDir("stage4-review-");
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
      ...(options.allowedSessionIdsA
        ? { allowedSessionIds: options.allowedSessionIdsA }
        : {})
    },
    { id: "project-b", name: "Project B", directory: projectB }
  ];
  const gateway = await startTestServer(config);
  const connection = await connectMcp(gateway.port, VALID_TOKEN);
  const fixture: Fixture = { root, projectA, projectB, backend, gateway, connection };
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

function expectSuccess(outcome: ToolOutcome): ToolResultLike & {
  structuredContent: Record<string, any>;
} {
  expect(outcome.error).toBeUndefined();
  expect(outcome.result?.isError).not.toBe(true);
  expect(outcome.result?.structuredContent).toBeTruthy();
  return outcome.result as ToolResultLike & { structuredContent: Record<string, any> };
}

function expectToolError(outcome: ToolOutcome, allowedCodes: string | string[]): Record<string, any> {
  const codes = Array.isArray(allowedCodes) ? allowedCodes : [allowedCodes];
  expect(outcome.error).toBeUndefined();
  expect(outcome.result?.isError).toBe(true);
  const structured = outcome.result?.structuredContent as
    | { ok?: boolean; error?: Record<string, any> }
    | undefined;
  expect(structured?.ok).toBe(false);
  expect(codes).toContain(structured?.error?.code);
  expect(typeof structured?.error?.message).toBe("string");
  return structured?.error ?? {};
}

async function rejection(promise: Promise<unknown>): Promise<Record<string, any>> {
  try {
    await promise;
  } catch (error) {
    return error as Record<string, any>;
  }
  throw new Error("Expected operation to reject");
}

async function createManagedSession(
  fixture: Fixture,
  requestId = "review-session-1",
  title = "Review session"
): Promise<string> {
  const created = expectSuccess(
    await callTool(fixture.connection, "opencode_create_session", {
      projectId: "project-a",
      title,
      requestId
    })
  );
  return created.structuredContent.session.sessionId as string;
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

function nativeMessageId(projectId: string, requestId: string): string {
  const digest = createHash("sha256")
    .update(`opencode-mcp-gateway:send-message:v1\0${projectId}\0${requestId}`, "utf8")
    .digest("hex");
  return `msg_${digest.slice(0, 40)}`;
}

function assistantMessage(
  id: string,
  created: number,
  content: unknown[]
): BackendMessage {
  return {
    id,
    type: "assistant",
    time: { created, completed: created + 10 },
    agent: "build",
    model: { id: "fixture-model", providerID: "fixture-provider", variant: "default" },
    content,
    finish: "stop"
  };
}

describe("stage 4 review fixes", () => {
  it("requires the unified managed/explicitly-allowed authorization for abort and keeps interrupt outside the write lock", async () => {
    const fixture = await startFixture({
      seed: (backend, dirs) => {
        backend.seedSession({
          id: "ses_readonly_not_allowed",
          directory: dirs.projectA,
          title: "Read only",
          permissions: [{ action: "*", resource: "*", effect: "deny" }]
        });
        backend.seedSession({
          id: "ses_allowed_existing",
          directory: dirs.projectA,
          title: "Allowed existing",
          permissions: [{ action: "*", resource: "*", effect: "deny" }]
        });
        backend.seedSession({
          id: "ses_allowed_incompatible",
          directory: dirs.projectA,
          title: "Allowed but incompatible"
        });
      },
      allowedSessionIdsA: ["ses_allowed_existing", "ses_allowed_incompatible"]
    });

    const before = interruptRequests(fixture).length;
    expectToolError(
      await callTool(fixture.connection, "opencode_abort", {
        projectId: "project-a",
        sessionId: "ses_readonly_not_allowed"
      }),
      "SCOPE"
    );
    expect(interruptRequests(fixture)).toHaveLength(before);

    fixture.backend.activeSessions.add("ses_allowed_incompatible");
    const allowedIncompatiblePolicy = expectSuccess(
      await callTool(fixture.connection, "opencode_abort", {
        projectId: "project-a",
        sessionId: "ses_allowed_incompatible"
      })
    );
    expect(allowedIncompatiblePolicy.structuredContent).toMatchObject({
      interrupted: true,
      outcome: "interrupted"
    });
    expect(interruptRequests(fixture)).toHaveLength(before + 1);

    fixture.backend.activeSessions.add("ses_allowed_existing");
    const allowed = expectSuccess(
      await callTool(fixture.connection, "opencode_abort", {
        projectId: "project-a",
        sessionId: "ses_allowed_existing"
      })
    );
    expect(allowed.structuredContent).toMatchObject({
      interrupted: true,
      outcome: "interrupted"
    });
    expect(interruptRequests(fixture)).toHaveLength(before + 2);

    const managedSession = await createManagedSession(fixture, "req-managed-abort");
    fixture.backend.activeSessions.add(managedSession);
    const managed = expectSuccess(
      await callTool(fixture.connection, "opencode_abort", {
        projectId: "project-a",
        sessionId: managedSession
      })
    );
    expect(managed.structuredContent.interrupted).toBe(true);

    const concurrentFixture = await startFixture({ behavior: { promptDelayMs: 220 } });
    const sessionId = await createManagedSession(concurrentFixture, "req-abort-concurrency");
    const secondConnection = await connectMcp(concurrentFixture.gateway.port, VALID_TOKEN);
    try {
      const sendPromise = callTool(concurrentFixture.connection, "opencode_send_message", {
        projectId: "project-a",
        sessionId,
        text: "Run slowly enough to interrupt control check",
        requestId: "req-abort-concurrency-send"
      });
      await new Promise((resolve) => setTimeout(resolve, 60));
      const abortDuringSend = expectSuccess(
        await callTool(secondConnection, "opencode_abort", {
          projectId: "project-a",
          sessionId
        })
      );
      expect(abortDuringSend.structuredContent.outcome).toBe("not_running");
      expectSuccess(await sendPromise);
      expect(promptRequests(concurrentFixture)).toHaveLength(1);
      expect(interruptRequests(concurrentFixture)).toHaveLength(1);
    } finally {
      await secondConnection.close().catch(() => undefined);
    }
  });

  it("does not attribute session-wide active/permission/form state to an older message turn and respects native event order", async () => {
    const fixture = await startFixture({
      seed: (backend, dirs) => {
        backend.seedSession({ id: "ses_old_active", directory: dirs.projectA, title: "Old active" });
        backend.seedHistoryMessage("ses_old_active", {
          id: "msg_old_user",
          time: { created: 1000 },
          text: "Old user",
          type: "user"
        });
        backend.seedHistoryMessage("ses_old_active", {
          id: "msg_new_user",
          time: { created: 2000 },
          text: "New user",
          type: "user"
        });
        backend.activeSessions.add("ses_old_active");

        backend.seedSession({ id: "ses_old_perm", directory: dirs.projectA, title: "Old perm" });
        backend.seedHistoryMessage("ses_old_perm", {
          id: "msg_perm_old",
          time: { created: 1000 },
          text: "Old user",
          type: "user"
        });
        backend.seedHistoryMessage("ses_old_perm", {
          id: "msg_perm_new",
          time: { created: 2000 },
          text: "New user",
          type: "user"
        });
        backend.seedPermission("ses_old_perm");

        backend.seedSession({ id: "ses_old_form", directory: dirs.projectA, title: "Old form" });
        backend.seedHistoryMessage("ses_old_form", {
          id: "msg_form_old",
          time: { created: 1000 },
          text: "Old user",
          type: "user"
        });
        backend.seedHistoryMessage("ses_old_form", {
          id: "msg_form_new",
          time: { created: 2000 },
          text: "New user",
          type: "user"
        });
        backend.seedForm("ses_old_form");

        backend.seedSession({ id: "ses_equal_ts", directory: dirs.projectA, title: "Equal ts" });
        for (const message of [
          { id: "msg_eq_user_a", time: { created: 5000 }, text: "A", type: "user" },
          { id: "msg_eq_idle_a", time: { created: 5000 }, type: "idle", outcome: "succeeded" },
          { id: "msg_eq_user_b", time: { created: 5000 }, text: "B", type: "user" },
          { id: "msg_eq_idle_b", time: { created: 5000 }, type: "idle", outcome: "failed" }
        ] as BackendMessage[]) {
          backend.seedHistoryMessage("ses_equal_ts", message);
        }

        backend.seedSession({ id: "ses_partial", directory: dirs.projectA, title: "Partial" });
        backend.seedHistoryMessage("ses_partial", {
          id: "msg_partial_old_user",
          time: { created: 1 },
          text: "Old user",
          type: "user"
        });
        backend.seedHistoryMessage("ses_partial", {
          id: "msg_partial_old_idle",
          time: { created: 2 },
          type: "idle",
          outcome: "succeeded"
        });
        for (let index = 0; index < 55; index += 1) {
          backend.seedHistoryMessage("ses_partial", {
            id: `msg_partial_system_${index}`,
            time: { created: 100 + index },
            type: "system",
            text: `system ${index}`
          });
        }

        backend.seedSession({ id: "ses_race", directory: dirs.projectA, title: "Race" });
        backend.seedHistoryMessage("ses_race", {
          id: "msg_race_target",
          time: { created: 1000 },
          text: "Race target",
          type: "user"
        });
        backend.activeSessions.add("ses_race");
      }
    });

    const status = async (sessionId: string, messageId?: string) =>
      expectSuccess(
        await callTool(fixture.connection, "opencode_get_session_status", {
          projectId: "project-a",
          sessionId,
          ...(messageId ? { messageId } : {})
        })
      ).structuredContent;

    expect((await status("ses_old_active", "msg_old_user")).state).toBe("unknown");
    expect((await status("ses_old_active", "msg_new_user")).state).toBe("running");
    expect((await status("ses_old_perm", "msg_perm_old")).state).toBe("unknown");
    expect((await status("ses_old_perm", "msg_perm_new")).state).toBe("waiting_permission");
    expect((await status("ses_old_form", "msg_form_old")).state).toBe("unknown");
    expect((await status("ses_old_form", "msg_form_new")).state).toBe("needs_input");

    expect((await status("ses_equal_ts", "msg_eq_user_a")).state).toBe("succeeded");
    expect((await status("ses_equal_ts", "msg_eq_user_b")).state).toBe("failed");

    expect((await status("ses_partial")).state).toBe("unknown");

    let mutated = false;
    fixture.backend.behavior.onRequest = (method, pathname, query) => {
      if (
        !mutated &&
        method === "GET" &&
        pathname === "/api/session/ses_race/message" &&
        !query.type
      ) {
        mutated = true;
        fixture.backend.seedHistoryMessage("ses_race", {
          id: "msg_race_newer_user",
          time: { created: 2000 },
          text: "Newer user appeared mid-snapshot",
          type: "user"
        });
      }
    };
    expect((await status("ses_race", "msg_race_target")).state).toBe("unknown");
    expect(mutated).toBe(true);
    fixture.backend.behavior.onRequest = undefined;
  });

  it("does not send when history is partial without a user or when permissions/forms are pending", async () => {
    const fixture = await startFixture();
    const partialSession = await createManagedSession(fixture, "req-partial-history");
    fixture.backend.seedHistoryMessage(partialSession, {
      id: "msg_partial_uncertain_old_user",
      time: { created: 1000 },
      text: "Unclear old turn",
      type: "user"
    });
    for (let index = 0; index < 24; index += 1) {
      fixture.backend.seedHistoryMessage(partialSession, {
        id: `msg_partial_filler_${index}`,
        time: { created: 2000 + index },
        type: "system",
        text: `filler ${index}`
      });
    }
    expectToolError(
      await callTool(fixture.connection, "opencode_send_message", {
        projectId: "project-a",
        sessionId: partialSession,
        text: "New task despite partial history",
        requestId: "req-partial-send"
      }),
      "BUSY"
    );
    expect(promptRequests(fixture)).toHaveLength(0);

    const permissionSession = await createManagedSession(fixture, "req-permission-busy");
    fixture.backend.seedPermission(permissionSession);
    expectToolError(
      await callTool(fixture.connection, "opencode_send_message", {
        projectId: "project-a",
        sessionId: permissionSession,
        text: "New task while permission pending",
        requestId: "req-permission-send"
      }),
      "BUSY"
    );
    expect(promptRequests(fixture)).toHaveLength(0);

    const formSession = await createManagedSession(fixture, "req-form-busy");
    fixture.backend.seedForm(formSession);
    expectToolError(
      await callTool(fixture.connection, "opencode_send_message", {
        projectId: "project-a",
        sessionId: formSession,
        text: "New task while form pending",
        requestId: "req-form-send"
      }),
      "BUSY"
    );
    expect(promptRequests(fixture)).toHaveLength(0);
  });

  it("rejects steered/mismatched native items and reports unknown result with retry guidance when reconciliation exhausts the deadline", async () => {
    const fixture = await startFixture();
    const sessionId = await createManagedSession(fixture, "req-idempotency-review");

    const steerRequestId = "req-steered-item";
    const steerNativeId = nativeMessageId("project-a", steerRequestId);
    fixture.backend.seedInboxItem(sessionId, {
      id: steerNativeId,
      sessionID: sessionId,
      time: { created: 1_700_000_200_000 },
      type: "user",
      payload: { text: "Steered same text" },
      delivery: "steer"
    });
    expectToolError(
      await callTool(fixture.connection, "opencode_send_message", {
        projectId: "project-a",
        sessionId,
        text: "Steered same text",
        requestId: steerRequestId
      }),
      "VALIDATION"
    );
    expect(promptRequests(fixture)).toHaveLength(0);
    fixture.backend.inboxItems.clear();

    const wrongSessionRequestId = "req-wrong-inbox-session";
    const wrongNativeId = nativeMessageId("project-a", wrongSessionRequestId);
    fixture.backend.seedInboxItem(sessionId, {
      id: wrongNativeId,
      sessionID: "ses_wrong_inbox_session",
      time: { created: 1_700_000_201_000 },
      type: "user",
      payload: { text: "Wrong session item" },
      delivery: "queue"
    });
    expectToolError(
      await callTool(fixture.connection, "opencode_send_message", {
        projectId: "project-a",
        sessionId,
        text: "Wrong session item",
        requestId: wrongSessionRequestId
      }),
      "PROTOCOL"
    );
    expect(promptRequests(fixture)).toHaveLength(0);
    fixture.backend.inboxItems.clear();

    fixture.backend.behavior.promptResponseSessionMismatch = true;
    expectToolError(
      await callTool(fixture.connection, "opencode_send_message", {
        projectId: "project-a",
        sessionId,
        text: "Mismatched prompt response session",
        requestId: "req-prompt-session-mismatch"
      }),
      "PROTOCOL"
    );
    fixture.backend.behavior.promptResponseSessionMismatch = false;

    const deadlineFixture = await startFixture();
    const deadlineSession = await createManagedSession(deadlineFixture, "req-deadline-reconcile");
    let fakeNow = Date.now();
    const client = new OpencodeClient({
      baseUrl: deadlineFixture.backend.url,
      username: "opencode",
      password: "fixture-backend-password",
      timeoutMs: 5_000
    });
    const registry = new ProjectRegistry([
      { id: "project-a", name: "Project A", directory: deadlineFixture.projectA }
    ]);
    const accessor = new SessionAccessor(client, registry, undefined, {
      operationDeadlineMs: 200,
      now: () => fakeNow
    });
    deadlineFixture.backend.behavior.commitThenFailPromptStatus = 503;
    deadlineFixture.backend.behavior.onRequest = (method, pathname) => {
      if (method === "POST" && pathname === `/api/session/${deadlineSession}/prompt`) {
        fakeNow += 500;
      }
    };
    const error = await rejection(
      accessor.sendMessage({
        projectId: "project-a",
        sessionId: deadlineSession,
        text: "Ambiguous message with deadline exhaustion",
        requestId: "req-deadline-reconcile-send"
      })
    );
    expect(error.code).toBe("TIMEOUT_OR_UNKNOWN");
    expect(String(error.message)).toMatch(/unknown|retry|same requestId/i);
    expect(String(error.message)).toMatch(/requestId|retry/i);
    expect(promptRequests(deadlineFixture)).toHaveLength(1);
  });

  it("reports verified capability metadata and explicit limitations through bridge_health and tool descriptions", async () => {
    const fixture = await startFixture();
    const health = expectSuccess(
      await callTool(fixture.connection, "bridge_health", {})
    ).structuredContent;
    expect(Array.isArray(health.capabilities)).toBe(true);
    const capabilities = health.capabilities as Array<{
      id?: string;
      available?: boolean;
      verification?: string;
      scope?: string;
    }>;
    expect(capabilities.every((entry) => typeof entry === "object" && entry !== null)).toBe(true);
    expect(capabilities.map((entry) => entry.id)).toEqual(
      expect.arrayContaining([
        "project_registry",
        "opencode_v2_info",
        "session_list_get_create",
        "session_send_message_async",
        "session_status",
        "session_messages",
        "session_abort",
        "model_tool_action_enforcement"
      ])
    );
    for (const capability of capabilities) {
      expect(typeof capability.available, capability.id).toBe("boolean");
      if (capability.id === "model_tool_action_enforcement") {
        expect(capability.verification).toBe("live");
        expect(capability.available).toBe(true);
        expect(capability.scope).toMatch(/permission|enforcement|safety/i);
      } else {
        expect(capability.verification, capability.id).toBe("live");
        expect(capability.scope).toMatch(/mcp/i);
      }
    }
    expect(JSON.stringify(health.limitations)).toMatch(/allowedSessionIds|allowAllSessions/i);
    expect(JSON.stringify(health.limitations)).toMatch(/Desktop|another process|process/i);
    expect(JSON.stringify(health.limitations)).toMatch(/Allow Once|permission/i);
    expect(JSON.stringify(health.limitations)).toMatch(/not an OS sandbox|OS sandbox|same user/i);
    expect(JSON.stringify(health.verification)).toMatch(/auth0_oauth_external_https/i);
    expect(JSON.stringify(health.verification)).toMatch(/ciOnly|ubuntu/i);
    expect(JSON.stringify(health.verification)).not.toMatch(/liveUbuntu|ubuntuLive/i);
    const verification = health.verification as {
      windowsLive?: string[];
      pending?: string[];
    };
    expect(verification.windowsLive).toContain(
      "server_instructions_refresh_after_reconnect_at_final_connection"
    );
    expect(verification.pending).toEqual([]);
    expect(JSON.stringify(health.limitations)).toMatch(
      /Server Instructions delivery and refresh after reconnect were live-verified/i
    );
    expect(JSON.stringify(health.limitations)).not.toMatch(/remains to be checked/i);
    expect(JSON.stringify(health)).not.toContain(VALID_TOKEN);
    expect(JSON.stringify(health)).not.toContain(BACKEND_PASSWORD);

    const listed = await fixture.connection.client.listTools();
    const byName = new Map(listed.tools.map((tool) => [tool.name, tool]));
    expect(String(byName.get("opencode_send_message")?.description)).toMatch(/allowedSessionIds|allowAllSessions/i);
    expect(String(byName.get("opencode_abort")?.description)).toMatch(/allowedSessionIds|allowAllSessions|authorization|control/i);
    expect(String(byName.get("opencode_abort")?.description)).toMatch(/write lock|guard|process/i);
    expect(String(byName.get("opencode_get_messages")?.description)).toMatch(/redact|limit/i);
  });

  it("fetches long history adaptively, limits huge messages explicitly and redacts known secrets while preserving UTF-8", async () => {
    const fixture = await startFixture();
    const adaptiveSession = await createManagedSession(fixture, "req-long-history");
    for (let index = 0; index < 24; index += 1) {
      fixture.backend.seedHistoryMessage(
        adaptiveSession,
        assistantMessage(`msg_long_${index}`, 1_700_000_000_000 + index * 1000, [
          { type: "text", text: String.fromCharCode(65 + (index % 26)).repeat(32 * 1024) }
        ])
      );
    }
    const adaptiveResult = expectSuccess(
      await callTool(fixture.connection, "opencode_get_messages", {
        projectId: "project-a",
        sessionId: adaptiveSession,
        limit: 20
      })
    );
    expect(adaptiveResult.structuredContent.messages.length).toBeGreaterThan(0);
    expect(adaptiveResult.structuredContent.messages.length).toBeLessThanOrEqual(10);
    expect(adaptiveResult.structuredContent.hasMore).toBe(true);
    expect(typeof adaptiveResult.structuredContent.nextCursor).toBe("string");
    expect(
      Buffer.byteLength(JSON.stringify(adaptiveResult), "utf8")
    ).toBeLessThanOrEqual(128 * 1024);
    expect(
      adaptiveResult.structuredContent.messages.some(
        (message: { truncated: boolean }) => message.truncated
      )
    ).toBe(true);

    expectSuccess(
      await callTool(fixture.connection, "opencode_get_messages", {
        projectId: "project-a",
        sessionId: adaptiveSession,
        limit: 20,
        cursor: adaptiveResult.structuredContent.nextCursor
      })
    );

    const hugeSession = await createManagedSession(fixture, "req-huge-history");
    fixture.backend.seedHistoryMessage(
      hugeSession,
      assistantMessage("msg_huge_text", 1_700_000_100_000, [
        { type: "text", text: "X".repeat(600 * 1024) }
      ])
    );
    const hugeError = expectToolError(
      await callTool(fixture.connection, "opencode_get_messages", {
        projectId: "project-a",
        sessionId: hugeSession,
        limit: 1
      }),
      "UNSUPPORTED"
    );
    expect(String(hugeError.message)).toMatch(/limit|large|exceed/i);
    expect(JSON.stringify(hugeError)).not.toContain("X".repeat(200));

    const hugeToolSession = await createManagedSession(fixture, "req-huge-tool-history");
    fixture.backend.seedHistoryMessage(
      hugeToolSession,
      assistantMessage("msg_huge_tool", 1_700_000_200_000, [
        { type: "text", text: "VISIBLE_TEXT" },
        {
          type: "tool",
          id: "tool_huge",
          name: "shell",
          executed: true,
          state: { status: "completed", input: "T".repeat(600 * 1024) },
          time: { created: 1_700_000_200_000 }
        }
      ])
    );
    const hugeToolError = expectToolError(
      await callTool(fixture.connection, "opencode_get_messages", {
        projectId: "project-a",
        sessionId: hugeToolSession,
        limit: 1
      }),
      "UNSUPPORTED"
    );
    expect(JSON.stringify(hugeToolError)).not.toContain("T".repeat(200));

    const secretSession = await createManagedSession(fixture, "req-redaction-history");
    fixture.backend.seedHistoryMessage(
      secretSession,
      assistantMessage("msg_secret_utf8", 1_700_000_300_000, [
        {
          type: "text",
          text: `Start ${VALID_TOKEN} middle ${BACKEND_PASSWORD} ` + "😀".repeat(20_000)
        }
      ])
    );
    const redactedResult = expectSuccess(
      await callTool(fixture.connection, "opencode_get_messages", {
        projectId: "project-a",
        sessionId: secretSession,
        limit: 1
      })
    );
    const serialized = JSON.stringify(redactedResult);
    expect(serialized).not.toContain(VALID_TOKEN);
    expect(serialized).not.toContain(BACKEND_PASSWORD);
    expect(serialized).toContain("[REDACTED]");
    expect(Buffer.byteLength(serialized, "utf8")).toBeLessThanOrEqual(128 * 1024);
    const message = redactedResult.structuredContent.messages[0] as {
      text: string;
      truncated: boolean;
    };
    expect(message.truncated).toBe(true);
    expect(message.text).not.toContain("\uFFFD");
    expect(Buffer.byteLength(message.text, "utf8")).toBeLessThanOrEqual(32 * 1024);
    expect(redactedResult.structuredContent.truncated).toBe(true);

    const manySession = await createManagedSession(fixture, "req-many-history");
    for (let index = 0; index < 50; index += 1) {
      fixture.backend.seedHistoryMessage(
        manySession,
        assistantMessage(`msg_many_${index}`, 1_700_001_000_000 + index * 1000, [
          { type: "text", text: "M".repeat(1000) }
        ])
      );
    }
    const manyResult = expectSuccess(
      await callTool(fixture.connection, "opencode_get_messages", {
        projectId: "project-a",
        sessionId: manySession,
        limit: 50
      })
    );
    expect(manyResult.structuredContent.messages).toHaveLength(50);
    expect(manyResult.structuredContent.truncated).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(manyResult), "utf8")).toBeLessThanOrEqual(
      128 * 1024
    );
  });
});
