import { rm } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { OpencodeClient } from "../../src/opencode/client.js";
import { ProjectRegistry } from "../../src/security/projects.js";
import { SessionAccessor } from "../../src/sessions/accessor.js";
import { makeProjectDir, makeTempDir } from "../stage1/helpers.js";
import { startSessionBackend, type SessionBackend } from "../helpers/opencode-v2-session-server.js";

type Cleanup = () => Promise<void>;
const cleanups: Cleanup[] = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!().catch(() => undefined);
  }
});

async function setup(behavior: Parameters<typeof startSessionBackend>[0] = {}) {
  const root = await makeTempDir("stage4-residual-");
  const projectDir = await makeProjectDir(root, "project-a");
  const backend = await startSessionBackend(behavior);
  cleanups.push(async () => {
    await backend.close();
    await rm(root, { recursive: true, force: true });
  });
  const registry = new ProjectRegistry([
    { id: "project-a", name: "Project A", directory: projectDir }
  ]);
  const client = new OpencodeClient({
    baseUrl: backend.url,
    username: "opencode",
    password: "fixture-backend-password",
    timeoutMs: 5_000
  });
  return { root, projectDir, backend, registry, client };
}

async function rejection(promise: Promise<unknown>): Promise<{ code?: string; message?: string }> {
  try {
    await promise;
  } catch (error) {
    return error as { code?: string; message?: string };
  }
  throw new Error("Expected the operation to reject");
}

describe("stage 3 residual review fixes", () => {
  it("requires a fresh compatible OpenCode version check before session reads and mutations", async () => {
    const { backend, registry, client, projectDir } = await setup();
    backend.seedSession({ id: "ses_a", directory: projectDir, title: "Session A" });
    const accessor = new SessionAccessor(client, registry, undefined, {
      operationDeadlineMs: 2_000,
      maxOperationRequests: 30
    });

    expect((await accessor.listSessions({ projectId: "project-a" })).sessions).toHaveLength(1);

    backend.behavior.infoVersion = "1.0.0";
    const sessionRequestsBefore = backend.requests.filter((request) =>
      request.pathname.startsWith("/api/session")
    ).length;
    const unsupported = await rejection(accessor.createSession({
      projectId: "project-a",
      title: "Must not be created",
      requestId: "residual-compat-1"
    }));
    expect(unsupported.code).toBe("UNSUPPORTED");
    expect(
      backend.requests.filter((request) => request.pathname.startsWith("/api/session")).length
    ).toBe(sessionRequestsBefore);
    expect(backend.sessions).toHaveLength(1);

    backend.behavior.failInfoStatus = 503;
    backend.behavior.infoVersion = undefined;
    const unavailable = await rejection(
      accessor.listSessions({ projectId: "project-a" })
    );
    expect(unavailable.code).toBe("UPSTREAM_UNAVAILABLE");

    backend.behavior.failInfoStatus = undefined;
    const recovered = await accessor.createSession({
      projectId: "project-a",
      title: "Created after recovery",
      requestId: "residual-compat-1"
    });
    expect(recovered.session.sessionId).toMatch(/^ses/);
    expect(backend.sessions).toHaveLength(2);
  });

  it("conservatively rejects inherited sessions with parentID or fork metadata", async () => {
    const { backend, registry, client, projectDir } = await setup();
    backend.seedSession({
      id: "ses_parent_inherited",
      directory: projectDir,
      title: "INHERITED_PARENT_SENTINEL",
      parentID: "ses_parent_origin"
    });
    backend.seedSession({
      id: "ses_fork_inherited",
      directory: projectDir,
      title: "INHERITED_FORK_SENTINEL",
      fork: {
        sessionID: "ses_fork_origin",
        boundary: { type: "before", messageID: "msg_boundary" }
      }
    });
    backend.seedSession({ id: "ses_native_plain", directory: projectDir, title: "Plain native" });
    const accessor = new SessionAccessor(client, registry, undefined, {
      operationDeadlineMs: 2_000,
      maxOperationRequests: 30
    });

    for (const sessionId of ["ses_parent_inherited", "ses_fork_inherited"]) {
      const error = await rejection(
        accessor.getSession({ projectId: "project-a", sessionId })
      );
      expect(error.code, sessionId).toBe("SCOPE");
      expect(JSON.stringify(error)).not.toContain("SENTINEL");
    }
    const listed = await accessor.listSessions({ projectId: "project-a" });
    expect(listed.sessions.map((session) => session.sessionId)).toEqual(["ses_native_plain"]);
  });

  it("enforces one overall operation deadline across several backend requests", async () => {
    const { backend, registry, client, projectDir } = await setup({ behavior: { messageDelayMs: 60 } });
    backend.seedSession({ id: "ses_slow_1", directory: projectDir, title: "Slow one" });
    backend.seedSession({ id: "ses_slow_2", directory: projectDir, title: "Slow two" });
    const accessor = new SessionAccessor(client, registry, undefined, {
      operationDeadlineMs: 100,
      maxOperationRequests: 30
    });
    const started = Date.now();
    const error = await rejection(accessor.listSessions({ projectId: "project-a" }));
    const elapsed = Date.now() - started;
    expect(error.code).toBe("TIMEOUT_OR_UNKNOWN");
    expect(error.message).toMatch(/deadline|timed out|timeout/i);
    expect(elapsed).toBeLessThan(1_000);
  });

  it("rejects the whole operation when the backend request budget is exhausted instead of returning partial data", async () => {
    const { backend, registry, client, projectDir } = await setup();
    backend.seedSession({ id: "ses_budget_1", directory: projectDir, title: "Budget one" });
    backend.seedSession({ id: "ses_budget_2", directory: projectDir, title: "Budget two" });
    const accessor = new SessionAccessor(client, registry, undefined, {
      operationDeadlineMs: 2_000,
      maxOperationRequests: 3
    });
    const error = await rejection(accessor.listSessions({ projectId: "project-a" }));
    expect(error.code).toBe("TIMEOUT_OR_UNKNOWN");
    expect(error.message).toMatch(/budget/i);
  });
});
