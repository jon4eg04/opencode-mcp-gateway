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
  type SessionBackend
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
afterEach(async () => {
  while (fixtures.length > 0) {
    const fixture = fixtures.pop()!;
    await fixture.connection.close().catch(() => undefined);
    await fixture.gateway.close().catch(() => undefined);
    await fixture.backend.close().catch(() => undefined);
    await rm(fixture.root, { recursive: true, force: true }).catch(() => undefined);
  }
});

async function startFixture(): Promise<Fixture> {
  const root = await makeTempDir("stage5-residual-");
  const projectA = await makeProjectDir(root, "project-a");
  const backend = await startSessionBackend();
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
  expect(outcome.result?.isError).not.toBe(true);
  return outcome.result?.structuredContent as Record<string, any>;
}
function expectToolError(outcome: ToolOutcome, code: string): Record<string, any> {
  expect(outcome.result?.isError).toBe(true);
  const error = outcome.result?.structuredContent?.error;
  expect(error?.code).toBe(code);
  return error;
}
async function createManaged(fixture: Fixture, requestId: string): Promise<string> {
  const created = expectSuccess(
    await callTool(fixture.connection, "opencode_create_session", {
      projectId: "project-a",
      title: `Residual ${requestId}`,
      requestId
    })
  );
  return created.session.sessionId as string;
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
function historyMessageRequests(fixture: Fixture): Array<Record<string, any>> {
  return fixture.backend.requests.filter(
    (request) =>
      request.method === "GET" &&
      /\/message$/.test(request.pathname) &&
      request.query.type === undefined
  );
}
function promptRequests(fixture: Fixture): Array<Record<string, any>> {
  return fixture.backend.requests.filter(
    (request) => request.method === "POST" && request.pathname.endsWith("/prompt")
  );
}

describe("stage 5 residual stage-4 constraints", () => {
  it("returns explicit unknown/limitation for status and refuses new work when raw history is too large", async () => {
    const fixture = await startFixture();
    const sessionId = await createManaged(fixture, "residual-oversize-history");
    fixture.backend.seedHistoryMessage(
      sessionId,
      assistantMessage("msg_huge_hidden", 1_700_000_000_000, [
        { type: "text", text: "VISIBLE" },
        {
          type: "tool",
          id: "tool_huge",
          name: "shell",
          executed: true,
          state: { status: "completed", input: "X".repeat(600 * 1024) },
          time: { created: 1_700_000_000_000 }
        }
      ])
    );
    const status = expectSuccess(
      await callTool(fixture.connection, "opencode_get_session_status", {
        projectId: "project-a",
        sessionId
      })
    );
    expect(status).toMatchObject({
      state: "unknown",
      source: "limited",
      limitation: "history_response_too_large"
    });
    expect(JSON.stringify(status)).not.toContain("X".repeat(200));

    const before = promptRequests(fixture).length;
    const error = expectToolError(
      await callTool(fixture.connection, "opencode_send_message", {
        projectId: "project-a",
        sessionId,
        text: "Must not send on incomplete history",
        requestId: "residual-oversize-send"
      }),
      "BUSY"
    );
    expect(String(error.message)).toMatch(/history|limit/i);
    expect(promptRequests(fixture)).toHaveLength(before);
  });

  it("carries the effective adaptive page size into native continuation and reports continuation size limits without claiming a single message", async () => {
    const fixture = await startFixture();
    const sessionId = await createManaged(fixture, "residual-adaptive-continuation");
    for (let index = 0; index < 10; index += 1) {
      fixture.backend.seedHistoryMessage(
        sessionId,
        assistantMessage(`msg_new_small_${index}`, 1_700_000_100_000 + index * 1000, [
          { type: "text", text: "A".repeat(8000) }
        ])
      );
    }
    fixture.backend.seedHistoryMessage(
      sessionId,
      assistantMessage("msg_old_huge", 1_700_000_050_000, [
        { type: "text", text: "H".repeat(600 * 1024) }
      ])
    );
    for (let index = 0; index < 5; index += 1) {
      fixture.backend.seedHistoryMessage(
        sessionId,
        assistantMessage(`msg_older_${index}`, 1_700_000_000_000 + index * 1000, [
          { type: "text", text: "O".repeat(100) }
        ])
      );
    }

    const first = expectSuccess(
      await callTool(fixture.connection, "opencode_get_messages", {
        projectId: "project-a",
        sessionId,
        limit: 20
      })
    );
    expect(first.messages.length).toBeGreaterThan(0);
    expect(first.hasMore).toBe(true);
    expect(typeof first.nextCursor).toBe("string");
    expect(first.limitation).toBeNull();

    const requestsBeforeContinuation = historyMessageRequests(fixture).length;
    const error = expectToolError(
      await callTool(fixture.connection, "opencode_get_messages", {
        projectId: "project-a",
        sessionId,
        limit: 20,
        cursor: first.nextCursor
      }),
      "UNSUPPORTED"
    );
    expect(String(error.message)).toMatch(/page|continuation/i);
    expect(String(error.message)).not.toMatch(/single message/i);
    expect(JSON.stringify(error)).not.toContain("H".repeat(200));
    const continuationRequest = historyMessageRequests(fixture)[requestsBeforeContinuation];
    expect(continuationRequest?.query.limit).toBe("10");
    expect(continuationRequest?.query.cursor).toBeTruthy();
  });

  it("uses redaction for tool metadata and capabilities tests without exposing backend secrets", async () => {
    const fixture = await startFixture();
    const health = expectSuccess(
      await callTool(fixture.connection, "bridge_health", {})
    );
    expect(JSON.stringify(health)).not.toContain(VALID_TOKEN);
    expect(JSON.stringify(health)).not.toContain(BACKEND_PASSWORD);
  });
});
