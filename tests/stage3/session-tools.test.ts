import { existsSync } from "node:fs";
import { mkdir, readdir, rename, rm, symlink } from "node:fs/promises";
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
  type SessionBackend,
  type SessionBackendOptions
} from "../helpers/opencode-v2-session-server.js";

type McpConnection = Awaited<ReturnType<typeof connectMcp>>;

type ToolResultLike = {
  isError?: boolean;
  structuredContent?: unknown;
  content?: Array<{ type?: string; text?: string }>;
};

type ToolOutcome = {
  result?: ToolResultLike;
  error?: unknown;
};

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
  seed?: (backend: SessionBackend, dirs: { projectA: string; projectB: string; forbidden: string }) => void;
} = {}): Promise<Fixture> {
  const root = await makeTempDir("stage3-session-");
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
    { id: "project-a", name: "Project A", directory: projectA },
    { id: "project-b", name: "Project B", directory: projectB }
  ];
  const gateway = await startTestServer(config);
  let connection: McpConnection | undefined;
  try {
    connection = await connectMcp(gateway.port, VALID_TOKEN);
    const fixture: Fixture = { root, projectA, projectB, forbidden, backend, gateway, connection };
    fixtures.push(fixture);
    return fixture;
  } catch (error) {
    if (connection) await connection.close().catch(() => undefined);
    await gateway.close().catch(() => undefined);
    await backend.close().catch(() => undefined);
    await rm(root, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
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

function expectToolError(outcome: ToolOutcome, code: string): Record<string, unknown> {
  expect(outcome.error).toBeUndefined();
  expect(outcome.result?.isError).toBe(true);
  const structured = outcome.result?.structuredContent as
    | { ok?: boolean; error?: Record<string, unknown> }
    | undefined;
  expect(structured?.ok).toBe(false);
  expect(structured?.error?.code).toBe(code);
  expect(typeof structured?.error?.message).toBe("string");
  expect((structured?.error?.message as string).length).toBeGreaterThan(0);
  return structured?.error ?? {};
}

function expectAnyToolError(outcome: ToolOutcome, allowedCodes?: string[]): string | undefined {
  if (outcome.error) return undefined;
  expect(outcome.result?.isError).toBe(true);
  const structured = outcome.result?.structuredContent as
    | { ok?: boolean; error?: { code?: string; message?: string } }
    | undefined;
  if (structured?.error?.code) {
    if (allowedCodes) expect(allowedCodes).toContain(structured.error.code);
    return structured.error.code;
  }
  return undefined;
}

function listSessionsArgs(
  projectId: string,
  extra: Record<string, unknown> = {}
): Record<string, unknown> {
  return { projectId, ...extra };
}

describe("stage 3 native OpenCode session tools", () => {
  it("lists Desktop sessions, creates a session visible natively, and returns only safe DTO fields", async () => {
    const fixture = await startFixture({
      seed: (backend, dirs) => {
        backend.seedSession({
          id: "ses_desktop_a",
          directory: dirs.projectA,
          title: "Desktop thread A",
          metadata: { rawSentinel: "RAW_METADATA_SENTINEL" },
          time: { created: 1_700_000_000_000, updated: 1_700_000_000_500, archived: 1_700_000_000_900 }
        });
        backend.seedSession({
          id: "ses_desktop_b",
          directory: dirs.projectB,
          title: "Desktop thread B",
          metadata: { rawSentinel: "PROJECT_B_RAW_SENTINEL" }
        });
        backend.seedSession({
          id: "ses_forbidden",
          directory: dirs.forbidden,
          title: "Forbidden thread"
        });
      }
    });

    const listed = expectSuccess(
      await callTool(fixture.connection, "opencode_list_sessions", listSessionsArgs("project-a"))
    );
    expect(listed.projectId).toBe("project-a");
    expect(listed.sessions).toHaveLength(1);
    expect(listed.sessions[0]).toMatchObject({
      sessionId: "ses_desktop_a",
      projectId: "project-a",
      title: "Desktop thread A",
      agent: "build",
      model: { id: "fixture-model", providerID: "fixture-provider", variant: "default" },
      archived: true,
      time: { created: 1_700_000_000_000, updated: 1_700_000_000_500, archived: 1_700_000_000_900 }
    });
    expect(listed.hasMore).toBe(false);
    expect(listed.nextCursor).toBeNull();
    const listedJson = JSON.stringify(listed);
    for (const secret of [
      "RAW_METADATA_SENTINEL",
      "PROJECT_B_RAW_SENTINEL",
      fixture.projectA,
      fixture.projectB,
      fixture.forbidden,
      VALID_TOKEN,
      BACKEND_PASSWORD
    ]) {
      expect(listedJson).not.toContain(secret);
    }
    expect(listedJson).not.toMatch(/"permissions"|"tokens"|"cost"|"prj_fixture"|"metadata"/);

    const created = expectSuccess(
      await callTool(fixture.connection, "opencode_create_session", {
        projectId: "project-a",
        title: "Gateway thread",
        requestId: "request-visible-1"
      })
    );
    expect(created.projectId).toBe("project-a");
    expect(created.requestId).toBe("request-visible-1");
    expect(created.session.sessionId).toMatch(/^ses/);
    expect(created.session).toMatchObject({
      projectId: "project-a",
      title: "Gateway thread"
    });

    const createRequest = fixture.backend.requests.find(
      (request) => request.method === "POST" && request.pathname === "/api/session"
    );
    expect(createRequest?.body).toMatchObject({
      id: created.session.sessionId,
      title: "Gateway thread",
      location: { directory: fixture.projectA }
    });
    expect(createRequest?.body).not.toHaveProperty("parentID");
    expect(createRequest?.body).not.toHaveProperty("fork");

    const afterCreate = expectSuccess(
      await callTool(fixture.connection, "opencode_list_sessions", listSessionsArgs("project-a"))
    );
    expect(afterCreate.sessions.map((session: { sessionId: string }) => session.sessionId)).toContain(
      created.session.sessionId
    );
    expect(fixture.backend.sessions.some((session) => session.id === created.session.sessionId)).toBe(
      true
    );

    const fetched = expectSuccess(
      await callTool(fixture.connection, "opencode_get_session", {
        projectId: "project-a",
        sessionId: created.session.sessionId
      })
    );
    expect(fetched.projectId).toBe("project-a");
    expect(fetched.session).toEqual(created.session);

    expect(existsSync(join(fixture.root, "sessions.json"))).toBe(false);
  });

  it("rejects unknown projects, foreign session/project mismatches, unknown sessions and moved-session history", async () => {
    const fixture = await startFixture({
      seed: (backend, dirs) => {
        backend.seedSession({
          id: "ses_project_a",
          directory: dirs.projectA,
          title: "Project A secret title"
        });
        backend.seedSession({
          id: "ses_project_b",
          directory: dirs.projectB,
          title: "Project B secret title"
        });
        backend.seedSession({
          id: "ses_moved",
          directory: dirs.projectA,
          title: "MOVED_RAW_TITLE_SENTINEL"
        });
        backend.seedLocationSwitches("ses_moved", [
          {
            id: "msg_switch_1",
            type: "location-switched",
            time: { created: 1 },
            location: { directory: dirs.projectA },
            previous: { location: { directory: dirs.forbidden } }
          }
        ]);
        backend.seedSession({
          id: "ses_unknown_previous",
          directory: dirs.projectA,
          title: "UNKNOWN_PREVIOUS_SENTINEL"
        });
        backend.seedLocationSwitches("ses_unknown_previous", [
          {
            id: "msg_switch_2",
            type: "location-switched",
            time: { created: 1 },
            location: { directory: dirs.projectA },
            previous: null
          }
        ]);
        backend.seedSession({
          id: "ses_both_allowed_moved",
          directory: dirs.projectA,
          title: "CROSS_ALLOWED_SENTINEL"
        });
        backend.seedLocationSwitches("ses_both_allowed_moved", [
          {
            id: "msg_switch_3",
            type: "location-switched",
            time: { created: 1 },
            location: { directory: dirs.projectA },
            previous: { location: { directory: dirs.projectB } }
          }
        ]);
      }
    });

    expectToolError(
      await callTool(fixture.connection, "opencode_get_session", {
        projectId: "project-a",
        sessionId: "ses_project_b"
      }),
      "SCOPE"
    );
    const crossProjectError = expectToolError(
      await callTool(fixture.connection, "opencode_get_session", {
        projectId: "project-b",
        sessionId: "ses_project_a"
      }),
      "SCOPE"
    );
    expect(JSON.stringify(crossProjectError)).not.toContain("Project A secret title");
    expect(JSON.stringify(crossProjectError)).not.toContain(fixture.projectA);

    expectToolError(
      await callTool(fixture.connection, "opencode_get_session", {
        projectId: "missing-project",
        sessionId: "ses_project_a"
      }),
      "SCOPE"
    );
    expectToolError(
      await callTool(fixture.connection, "opencode_get_session", {
        projectId: "project-a",
        sessionId: "ses_missing"
      }),
      "NOT_FOUND"
    );
    expectToolError(
      await callTool(fixture.connection, "opencode_get_session", {
        projectId: "project-a",
        sessionId: "../project-b/ses_project_b"
      }),
      "VALIDATION"
    );

    for (const sessionId of ["ses_moved", "ses_unknown_previous", "ses_both_allowed_moved"]) {
      const error = expectToolError(
        await callTool(fixture.connection, "opencode_get_session", {
          projectId: "project-a",
          sessionId
        }),
        "SCOPE"
      );
      expect(JSON.stringify(error)).not.toContain("SENTINEL");
    }

    const listedA = expectSuccess(
      await callTool(fixture.connection, "opencode_list_sessions", listSessionsArgs("project-a"))
    );
    expect(listedA.sessions.map((session: { sessionId: string }) => session.sessionId)).toEqual([
      "ses_project_a"
    ]);

    fixture.backend.behavior.injectForeignSessionOnList = true;
    const filtered = expectSuccess(
      await callTool(fixture.connection, "opencode_list_sessions", listSessionsArgs("project-a"))
    );
    expect(filtered.sessions.map((session: { sessionId: string }) => session.sessionId)).toEqual([
      "ses_project_a"
    ]);
    expect(JSON.stringify(filtered)).not.toContain("ses_foreign_injected");
    expect(JSON.stringify(filtered)).not.toContain("FOREIGN_RAW_PAYLOAD_SENTINEL");

    const listedB = expectSuccess(
      await callTool(fixture.connection, "opencode_list_sessions", listSessionsArgs("project-b"))
    );
    expect(listedB.sessions.map((session: { sessionId: string }) => session.sessionId)).toEqual([
      "ses_project_b"
    ]);
  });

  it("revalidates canonical project locations on every operation", async () => {
    const fixture = await startFixture({
      seed: (backend, dirs) => {
        backend.seedSession({ id: "ses_project_a", directory: dirs.projectA, title: "Canonical A" });
      }
    });
    const original = fixture.projectA;
    const movedAway = `${original}-original`;
    const replacement = join(fixture.root, "outside-replacement");
    await mkdir(replacement, { recursive: true });
    await rename(original, movedAway);
    await symlink(replacement, original, process.platform === "win32" ? "junction" : "dir");
    try {
      expectToolError(
        await callTool(fixture.connection, "opencode_list_sessions", listSessionsArgs("project-a")),
        "SCOPE"
      );
      expectToolError(
        await callTool(fixture.connection, "opencode_get_session", {
          projectId: "project-a",
          sessionId: "ses_project_a"
        }),
        "SCOPE"
      );
    } finally {
      await rm(original, { recursive: true, force: true });
      await rename(movedAway, original);
    }
  });

  it("paginates with bounded opaque handles bound to project and filters", async () => {
    const fixture = await startFixture({
      seed: (backend, dirs) => {
        for (let index = 1; index <= 5; index += 1) {
          backend.seedSession({
            id: `ses_page_${index}`,
            directory: dirs.projectA,
            title: index % 2 === 0 ? `Alpha item ${index}` : `Beta item ${index}`,
            time: { created: 1_700_000_000_000 + index * 1000, updated: 1_700_000_001_000 + index }
          });
        }
        backend.seedSession({
          id: "ses_page_b",
          directory: dirs.projectB,
          title: "Project B page"
        });
      }
    });

    const first = expectSuccess(
      await callTool(
        fixture.connection,
        "opencode_list_sessions",
        listSessionsArgs("project-a", { limit: 2 })
      )
    );
    expect(first.sessions).toHaveLength(2);
    expect(first.hasMore).toBe(true);
    expect(first.nextCursor).toEqual(expect.any(String));
    expect(first.nextCursor).not.toMatch(/^native_cursor_/);
    const firstIds = first.sessions.map((session: { sessionId: string }) => session.sessionId);
    expect(firstIds).toEqual(["ses_page_5", "ses_page_4"]);

    const listRequests = (): number =>
      fixture.backend.requests.filter((request) => request.method === "GET" && request.pathname === "/api/session")
        .length;
    const requestsBeforeInvalid = listRequests();
    expectToolError(
      await callTool(
        fixture.connection,
        "opencode_list_sessions",
        listSessionsArgs("project-a", { limit: 2, cursor: "forged-cursor" })
      ),
      "VALIDATION"
    );
    expectToolError(
      await callTool(
        fixture.connection,
        "opencode_list_sessions",
        listSessionsArgs("project-b", { limit: 2, cursor: first.nextCursor })
      ),
      "SCOPE"
    );
    expectToolError(
      await callTool(
        fixture.connection,
        "opencode_list_sessions",
        listSessionsArgs("project-a", { limit: 1, cursor: first.nextCursor })
      ),
      "VALIDATION"
    );
    expectToolError(
      await callTool(
        fixture.connection,
        "opencode_list_sessions",
        listSessionsArgs("project-a", { limit: 2, cursor: first.nextCursor, search: "Alpha" })
      ),
      "VALIDATION"
    );
    expect(listRequests()).toBe(requestsBeforeInvalid);

    const second = expectSuccess(
      await callTool(
        fixture.connection,
        "opencode_list_sessions",
        listSessionsArgs("project-a", { limit: 2, cursor: first.nextCursor })
      )
    );
    expect(second.sessions.map((session: { sessionId: string }) => session.sessionId)).toEqual([
      "ses_page_3",
      "ses_page_2"
    ]);
    expect(second.hasMore).toBe(true);
    const third = expectSuccess(
      await callTool(
        fixture.connection,
        "opencode_list_sessions",
        listSessionsArgs("project-a", { limit: 2, cursor: second.nextCursor })
      )
    );
    expect(third.sessions.map((session: { sessionId: string }) => session.sessionId)).toEqual([
      "ses_page_1"
    ]);
    expect(third.hasMore).toBe(false);
    expect(third.nextCursor).toBeNull();
    expect((await readdir(join(fixture.root, "state")).catch(() => []))).not.toContain("sessions.json");

    const searchPage = expectSuccess(
      await callTool(
        fixture.connection,
        "opencode_list_sessions",
        listSessionsArgs("project-a", { limit: 1, search: "Alpha" })
      )
    );
    expect(searchPage.sessions).toHaveLength(1);
    expect(searchPage.nextCursor).toEqual(expect.any(String));
    expectToolError(
      await callTool(
        fixture.connection,
        "opencode_list_sessions",
        listSessionsArgs("project-a", { limit: 1, search: "Beta", cursor: searchPage.nextCursor })
      ),
      "VALIDATION"
    );
    const searchNext = expectSuccess(
      await callTool(
        fixture.connection,
        "opencode_list_sessions",
        listSessionsArgs("project-a", { limit: 1, search: "Alpha", cursor: searchPage.nextCursor })
      )
    );
    expect(searchNext.sessions).toHaveLength(1);
    expect(searchNext.sessions[0].title).toContain("Alpha");
    expect(searchNext.sessions[0].sessionId).not.toBe(searchPage.sessions[0].sessionId);

    expectToolError(
      await callTool(
        fixture.connection,
        "opencode_list_sessions",
        listSessionsArgs("project-a", { limit: 51 })
      ),
      "VALIDATION"
    );
    expectToolError(
      await callTool(
        fixture.connection,
        "opencode_list_sessions",
        listSessionsArgs("project-a", { limit: 0 })
      ),
      "VALIDATION"
    );
  });

  it("makes create idempotent by native ID, rejects incompatible payloads and survives Gateway restart", async () => {
    const fixture = await startFixture();
    const first = expectSuccess(
      await callTool(fixture.connection, "opencode_create_session", {
        projectId: "project-a",
        title: "Idempotent thread",
        requestId: "request-idem-1"
      })
    );
    const sessionId = first.session.sessionId;
    expect(sessionId).toMatch(/^ses/);
    expect(fixture.backend.sessions).toHaveLength(1);

    const repeat = expectSuccess(
      await callTool(fixture.connection, "opencode_create_session", {
        projectId: "project-a",
        title: "Idempotent thread",
        requestId: "request-idem-1"
      })
    );
    expect(repeat.session.sessionId).toBe(sessionId);
    expect(fixture.backend.sessions).toHaveLength(1);
    const createBodies = fixture.backend.requests
      .filter((request) => request.method === "POST" && request.pathname === "/api/session")
      .map((request) => request.body as { id?: string });
    expect(createBodies.every((body) => body.id === sessionId)).toBe(true);

    const incompatible = expectToolError(
      await callTool(fixture.connection, "opencode_create_session", {
        projectId: "project-a",
        title: "Different title",
        requestId: "request-idem-1"
      }),
      "VALIDATION"
    );
    expect(JSON.stringify(incompatible)).not.toContain("Idempotent thread");
    expect(fixture.backend.sessions).toHaveLength(1);

    const missingRequestId = await callTool(fixture.connection, "opencode_create_session", {
      projectId: "project-a",
      title: "Missing request id"
    });
    expectAnyToolError(missingRequestId);
    const invalidRequestId = expectToolError(
      await callTool(fixture.connection, "opencode_create_session", {
        projectId: "project-a",
        title: "Invalid request id",
        requestId: "contains spaces/and/slash"
      }),
      "VALIDATION"
    );
    expect(JSON.stringify(invalidRequestId)).not.toContain("Invalid request id");
    expect(fixture.backend.sessions).toHaveLength(1);

    await fixture.connection.close();
    await fixture.gateway.close();
    const port = await freePort();
    const config = await makeTestGatewayConfig({
      port,
      projectDir: fixture.projectA,
      stateDir: join(fixture.root, "state-2"),
      backendUrl: fixture.backend.url
    });
    config.projects = [
      { id: "project-a", name: "Project A", directory: fixture.projectA },
      { id: "project-b", name: "Project B", directory: fixture.projectB }
    ];
    fixture.gateway = await startTestServer(config);
    fixture.connection = await connectMcp(fixture.gateway.port, VALID_TOKEN);
    const afterRestart = expectSuccess(
      await callTool(fixture.connection, "opencode_create_session", {
        projectId: "project-a",
        title: "Idempotent thread",
        requestId: "request-idem-1"
      })
    );
    expect(afterRestart.session.sessionId).toBe(sessionId);
    expect(fixture.backend.sessions).toHaveLength(1);
    expectToolError(
      await callTool(fixture.connection, "opencode_create_session", {
        projectId: "project-a",
        title: "Changed after restart",
        requestId: "request-idem-1"
      }),
      "VALIDATION"
    );
    expect(fixture.backend.sessions).toHaveLength(1);
  });

  it("reconciles ambiguous create failures through the native session ID without retrying the mutation", async () => {
    const fixture = await startFixture();
    fixture.backend.behavior.commitThenFailStatus = 503;
    const reconciled = expectSuccess(
      await callTool(fixture.connection, "opencode_create_session", {
        projectId: "project-a",
        title: "Committed before failure",
        requestId: "request-ambiguous-1"
      })
    );
    expect(reconciled.session.sessionId).toMatch(/^ses/);
    expect(reconciled.session.title).toBe("Committed before failure");
    expect(fixture.backend.sessions).toHaveLength(1);
    const postCountAfterReconcile = fixture.backend.requests.filter(
      (request) => request.method === "POST" && request.pathname === "/api/session"
    ).length;
    expect(postCountAfterReconcile).toBe(1);
    expect(
      fixture.backend.requests.some(
        (request) =>
          request.method === "GET" &&
          request.pathname === `/api/session/${reconciled.session.sessionId}`
      )
    ).toBe(true);

    fixture.backend.behavior.commitThenFailStatus = undefined;
    fixture.backend.behavior.failBeforeCreateStatus = 503;
    const notCreated = await callTool(fixture.connection, "opencode_create_session", {
      projectId: "project-a",
      title: "Not committed",
      requestId: "request-failure-1"
    });
    const failedError = expectToolError(notCreated, "UPSTREAM_UNAVAILABLE");
    expect(JSON.stringify(failedError)).not.toContain("Not committed");
    expect(fixture.backend.sessions).toHaveLength(1);
    expect(
      fixture.backend.requests.filter(
        (request) => request.method === "POST" && request.pathname === "/api/session"
      )
    ).toHaveLength(2);

    fixture.backend.behavior.failBeforeCreateStatus = undefined;
    const retried = expectSuccess(
      await callTool(fixture.connection, "opencode_create_session", {
        projectId: "project-a",
        title: "Not committed",
        requestId: "request-failure-1"
      })
    );
    expect(retried.session.sessionId).toMatch(/^ses/);
    expect(fixture.backend.sessions).toHaveLength(2);
  });

  it("maps malformed and unavailable backend responses to safe typed errors", async () => {
    const fixture = await startFixture();
    fixture.backend.behavior.returnHtmlOnList = true;
    const htmlError = expectToolError(
      await callTool(fixture.connection, "opencode_list_sessions", listSessionsArgs("project-a")),
      "PROTOCOL"
    );
    expect(JSON.stringify(htmlError)).not.toContain("fixture-list-html-secret");
    fixture.backend.behavior.returnHtmlOnList = false;

    fixture.backend.behavior.corruptSessionEnvelope = true;
    const schemaError = expectToolError(
      await callTool(fixture.connection, "opencode_list_sessions", listSessionsArgs("project-a")),
      "PROTOCOL"
    );
    expect(JSON.stringify(schemaError)).not.toContain("unexpected");
    fixture.backend.behavior.corruptSessionEnvelope = false;

    fixture.backend.behavior.failListStatus = 503;
    const unavailable = expectToolError(
      await callTool(fixture.connection, "opencode_list_sessions", listSessionsArgs("project-a")),
      "UPSTREAM_UNAVAILABLE"
    );
    expect(JSON.stringify(unavailable)).not.toContain("list_failed");
  });
});
