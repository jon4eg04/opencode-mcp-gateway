import { spawnSync } from "node:child_process";
import { mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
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
  behavior?: NonNullable<Parameters<typeof startSessionBackend>[0]>["behavior"];
  projectPermissions?: Array<{ action: string; resource: string; effect: "allow" | "deny" | "ask" }>;
  readDenyPatterns?: string[];
  setup?: (context: {
    root: string;
    projectA: string;
    projectB: string;
  }) => Promise<void>;
} = {}): Promise<Fixture> {
  const root = await makeTempDir("stage6-inspect-");
  const projectA = await makeProjectDir(root, "project-a");
  const projectB = await makeProjectDir(root, "project-b");
  await options.setup?.({ root, projectA, projectB });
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
      ...(options.projectPermissions ? { permissions: options.projectPermissions } : {}),
      ...(options.readDenyPatterns ? { readDenyPatterns: options.readDenyPatterns } : {})
    },
    {
      id: "project-b",
      name: "Project B",
      directory: projectB,
      ...(options.readDenyPatterns ? { readDenyPatterns: options.readDenyPatterns } : {})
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
function expectAnyToolError(outcome: ToolOutcome): void {
  expect(outcome.error).toBeUndefined();
  expect(outcome.result?.isError).toBe(true);
}
function createManagedSession(fixture: Fixture, requestId: string): Promise<string> {
  return callTool(fixture.connection, "opencode_create_session", {
    projectId: "project-a",
    title: `Stage6 ${requestId}`,
    requestId
  }).then((outcome) => expectSuccess(outcome).session.sessionId as string);
}
function git(cwd: string, args: string[]): string {
  const result = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    windowsHide: true
  });
  if (result.status !== 0) {
    throw new Error(`git ${args[0]} failed: ${result.stderr}`);
  }
  return result.stdout;
}
async function initRepo(
  directory: string,
  files: Record<string, string>
): Promise<string> {
  git(directory, ["init", "-q"]);
  git(directory, ["config", "user.email", "stage6-fixture@example.invalid"]);
  git(directory, ["config", "user.name", "Stage6 Fixture"]);
  for (const [name, content] of Object.entries(files)) {
    await mkdir(dirname(join(directory, name)), { recursive: true });
    await writeFile(join(directory, name), content, "utf8");
  }
  git(directory, ["add", "."]);
  git(directory, ["commit", "-q", "-m", "fixture baseline"]);
  return git(directory, ["rev-parse", "--abbrev-ref", "HEAD"]).trim();
}
function userMessage(id: string, created: number, text: string) {
  return {
    id,
    type: "user",
    time: { created },
    text
  };
}
function assistantMessage(id: string, created: number, text: string) {
  return {
    id,
    type: "assistant",
    time: { created, completed: created + 1 },
    agent: "build",
    model: { id: "fixture-model", providerID: "fixture-provider", variant: "low" },
    content: [{ type: "text", text }],
    finish: "stop"
  };
}

describe("stage 6 diff inspection", () => {
  it("returns safe bounded per-file diffs for an explicit turn and validates message ownership", async () => {
    const fixture = await startFixture({
      setup: async ({ root, projectA }) => {
        await mkdir(join(root, "outside"), { recursive: true });
        await writeFile(join(root, "outside", "secret.txt"), "OUTSIDE", "utf8");
        await mkdir(join(projectA, "src"), { recursive: true });
        await symlink(
          join(root, "outside"),
          join(projectA, "escape-link"),
          process.platform === "win32" ? "junction" : "dir"
        );
      }
    });
    const sessionId = await createManagedSession(fixture, "diff-main");
    fixture.backend.seedHistoryMessage(sessionId, userMessage("msg_from", 1000, "do work"));
    fixture.backend.seedHistoryMessage(sessionId, userMessage("msg_to", 2000, "more work"));
    fixture.backend.seedHistoryMessage(sessionId, assistantMessage("msg_assistant", 1500, "done"));
    fixture.backend.seedDiff(sessionId, [
      {
        file: "src/a.txt",
        patch: `@@ -1 +1 @@\n-old ${VALID_TOKEN}\n+new ${BACKEND_PASSWORD}\n`,
        additions: 1,
        deletions: 1,
        status: "modified"
      },
      {
        file: "src/new.txt",
        patch: "@@ -0,0 +1 @@\n+added\n",
        additions: 1,
        deletions: 0,
        status: "added",
        more: true
      },
      {
        file: "src/deleted.txt",
        patch: "@@ -1 +0,0 @@\n-deleted\n",
        additions: 0,
        deletions: 1,
        status: "deleted"
      },
      {
        file: ".env",
        patch: "+SECRET=should_not_leak\n",
        additions: 1,
        deletions: 0,
        status: "modified"
      },
      {
        file: ".env.example",
        patch: "+SECRET=example\n",
        additions: 1,
        deletions: 0,
        status: "modified"
      },
      {
        file: "../outside.txt",
        patch: "+escape\n",
        additions: 1,
        deletions: 0,
        status: "modified"
      },
      {
        file: "escape-link/secret.txt",
        patch: "+escaped-link\n",
        additions: 1,
        deletions: 0,
        status: "modified"
      },
      {
        file: "CON.txt",
        patch: "+reserved\n",
        additions: 1,
        deletions: 0,
        status: "modified"
      }
    ]);

    const diff = expectSuccess(
      await callTool(fixture.connection, "opencode_get_diff", {
        projectId: "project-a",
        sessionId,
        from: "msg_from"
      })
    );
    expect(diff).toMatchObject({
      projectId: "project-a",
      sessionId,
      fromMessageId: "msg_from",
      toMessageId: null,
      context: null,
      truncated: true,
      omitted: { unsafe: 3, sensitive: 1, limit: 0 }
    });
    expect(diff.limitations).toEqual(
      expect.arrayContaining([
        "sensitive_paths_omitted",
        "unsafe_paths_omitted",
        "native_diff_truncated"
      ])
    );
    expect(diff.files.map((file: any) => file.file).sort()).toEqual([
      ".env.example",
      "src/a.txt",
      "src/deleted.txt",
      "src/new.txt"
    ]);
    const modified = diff.files.find((file: any) => file.file === "src/a.txt");
    expect(modified).toMatchObject({
      status: "modified",
      additions: 1,
      deletions: 1,
      truncated: false
    });
    expect(modified.patch).toContain("[REDACTED]");
    expect(modified.patch).not.toContain(VALID_TOKEN);
    expect(modified.patch).not.toContain(BACKEND_PASSWORD);
    expect(diff.files.find((file: any) => file.file === "src/new.txt")).toMatchObject({
      status: "added",
      truncated: true
    });
    expect(diff.files.find((file: any) => file.file === "src/deleted.txt")).toMatchObject({
      status: "deleted"
    });
    const diffJson = JSON.stringify(diff);
    expect(Buffer.byteLength(diffJson, "utf8")).toBeLessThanOrEqual(128 * 1024);
    expect(diffJson).not.toContain("should_not_leak");
    expect(diffJson).not.toContain("outside.txt");
    expect(diffJson).not.toContain("reserved");
    expect(diffJson).not.toContain(fixture.projectA);

    const requestsBeforeRange = fixture.backend.requests.filter(
      (request) => request.pathname.endsWith("/diff")
    ).length;
    const ranged = expectSuccess(
      await callTool(fixture.connection, "opencode_get_diff", {
        projectId: "project-a",
        sessionId,
        from: "msg_from",
        to: "msg_to",
        context: 2
      })
    );
    expect(ranged).toMatchObject({ toMessageId: "msg_to", context: 2 });
    const lastDiffRequest = fixture.backend.requests
      .filter((request) => request.pathname.endsWith("/diff"))
      .at(-1);
    expect(lastDiffRequest?.query).toMatchObject({
      from: "msg_from",
      to: "msg_to",
      context: "2"
    });
    expect(
      fixture.backend.requests.filter((request) => request.pathname.endsWith("/diff")).length
    ).toBe(requestsBeforeRange + 1);

    const beforeInvalid = fixture.backend.requests.filter(
      (request) => request.pathname.endsWith("/diff")
    ).length;
    expectToolError(
      await callTool(fixture.connection, "opencode_get_diff", {
        projectId: "project-a",
        sessionId,
        from: "msg_assistant"
      }),
      "VALIDATION"
    );
    expectToolError(
      await callTool(fixture.connection, "opencode_get_diff", {
        projectId: "project-a",
        sessionId,
        from: "msg_missing"
      }),
      "NOT_FOUND"
    );
    expectToolError(
      await callTool(fixture.connection, "opencode_get_diff", {
        projectId: "project-a",
        sessionId,
        from: "msg_from",
        to: "msg_from"
      }),
      "VALIDATION"
    );
    expectToolError(
      await callTool(fixture.connection, "opencode_get_diff", {
        projectId: "project-b",
        sessionId,
        from: "msg_from"
      }),
      "SCOPE"
    );
    expectToolError(
      await callTool(fixture.connection, "opencode_get_diff", {
        projectId: "project-a",
        sessionId,
        from: "msg_from",
        context: 99
      }),
      "VALIDATION"
    );
    expect(
      fixture.backend.requests.filter((request) => request.pathname.endsWith("/diff")).length
    ).toBe(beforeInvalid);

    const queueOnly = "msg_queued_only";
    fixture.backend.seedInboxItem(sessionId, {
      id: queueOnly,
      sessionID: sessionId,
      time: { created: 3000 },
      type: "user",
      payload: { text: "queued" },
      delivery: "queue"
    });
    expectToolError(
      await callTool(fixture.connection, "opencode_get_diff", {
        projectId: "project-a",
        sessionId,
        from: queueOnly
      }),
      "VALIDATION"
    );
  });

  it("bounds diff file count, total/per-file patch bytes and reports omissions", async () => {
    const fixture = await startFixture();
    const sessionId = await createManagedSession(fixture, "diff-bounds");
    fixture.backend.seedHistoryMessage(sessionId, userMessage("msg_bounds_from", 1000, "task"));
    const many = Array.from({ length: 60 }, (_, index) => ({
      file: `src/file-${index}.txt`,
      patch: index === 0 ? "+" + "X".repeat(80 * 1024) + "\n" : `+line ${index}\n`,
      additions: 1,
      deletions: 0,
      status: "added"
    }));
    fixture.backend.seedDiff(sessionId, many);
    const result = expectSuccess(
      await callTool(fixture.connection, "opencode_get_diff", {
        projectId: "project-a",
        sessionId,
        from: "msg_bounds_from"
      })
    );
    expect(result.returned).toBe(50);
    expect(result.files).toHaveLength(50);
    expect(result.truncated).toBe(true);
    expect(result.omitted.limit).toBeGreaterThanOrEqual(10);
    expect(result.limitations).toEqual(expect.arrayContaining(["patch_limit", "file_limit"]));
    expect(result.files[0].truncated).toBe(true);
    expect(Buffer.byteLength(result.files[0].patch, "utf8")).toBeLessThanOrEqual(
      24 * 1024
    );
    const totalPatchBytes = result.files.reduce(
      (sum: number, file: any) => sum + Buffer.byteLength(file.patch, "utf8"),
      0
    );
    expect(totalPatchBytes).toBeLessThanOrEqual(64 * 1024);
    expect(Buffer.byteLength(JSON.stringify(result), "utf8")).toBeLessThanOrEqual(
      128 * 1024
    );
  });
});

describe("stage 6 scoped file reading", () => {
  it("reads bounded UTF-8 fragments, redacts secrets and rejects binary, invalid UTF-8 and denied paths before unsafe reads", async () => {
    const fixture = await startFixture({
      readDenyPatterns: ["secrets/**", "**/*.secret"],
      setup: async ({ root, projectA }) => {
        const outside = join(root, "outside");
        await mkdir(join(outside), { recursive: true });
        await writeFile(join(outside, "outside.txt"), "OUTSIDE_SECRET", "utf8");
        await symlink(
          outside,
          join(projectA, "escape-link"),
          process.platform === "win32" ? "junction" : "dir"
        );
        await mkdir(join(projectA, "docs"), { recursive: true });
        await mkdir(join(projectA, "secrets"), { recursive: true });
        await mkdir(join(projectA, "..cache"), { recursive: true });
        await writeFile(
          join(projectA, "docs", "hello.txt"),
          `Hello ${VALID_TOKEN} ${BACKEND_PASSWORD}\n`,
          "utf8"
        );
        await writeFile(join(projectA, "..cache", "file.txt"), "dotdot-safe\n", "utf8");
        await writeFile(join(projectA, "docs", "fragment.txt"), "ééx", "utf8");
        await writeFile(join(projectA, "docs", "large.txt"), "A".repeat(20000), "utf8");
        await writeFile(
          join(projectA, "docs", "binary.bin"),
          Buffer.from([0x41, 0x00, 0x42, 0xff])
        );
        await writeFile(
          join(projectA, "docs", "invalid-utf8.txt"),
          Buffer.from([0xc3, 0x28])
        );
        await writeFile(join(projectA, ".env"), "SECRET=1\n", "utf8");
        await writeFile(join(projectA, ".env.example"), "SECRET=example\n", "utf8");
        await writeFile(join(projectA, "secrets", "api.txt"), "secret\n", "utf8");
        await writeFile(join(projectA, "id_rsa"), "private key\n", "utf8");
        await writeFile(join(projectA, "docs", "visible.secret"), "custom denied\n", "utf8");
        await mkdir(join(projectA, "directory"), { recursive: true });
      }
    });

    const hello = expectSuccess(
      await callTool(fixture.connection, "opencode_read_file", {
        projectId: "project-a",
        path: "docs/hello.txt"
      })
    );
    expect(hello).toMatchObject({
      projectId: "project-a",
      path: "docs/hello.txt",
      encoding: "utf8",
      offsetBytes: 0,
      nextOffsetBytes: null,
      truncated: false,
      redacted: true,
      limitation: null
    });
    expect(hello.text).toBe("Hello [REDACTED] [REDACTED]\n");
    expect(hello.totalBytes).toBeGreaterThan(0);
    expect(JSON.stringify(hello)).not.toContain(VALID_TOKEN);
    expect(JSON.stringify(hello)).not.toContain(BACKEND_PASSWORD);
    expect(JSON.stringify(hello)).not.toContain(fixture.projectA);
    const readRequest = fixture.backend.requests
      .filter((request) => request.pathname.startsWith("/api/fs/read/"))
      .at(-1);
    expect(readRequest).toMatchObject({
      pathname: "/api/fs/read/docs/hello.txt",
      query: { "location[directory]": fixture.projectA }
    });
    expect(readRequest?.range).toMatch(/^bytes=0-/);
    expect(Buffer.byteLength(JSON.stringify(hello), "utf8")).toBeLessThanOrEqual(
      128 * 1024
    );

    const dotdot = expectSuccess(
      await callTool(fixture.connection, "opencode_read_file", {
        projectId: "project-a",
        path: "..cache/file.txt"
      })
    );
    expect(dotdot.text).toBe("dotdot-safe\n");

    const fragment = expectSuccess(
      await callTool(fixture.connection, "opencode_read_file", {
        projectId: "project-a",
        path: "docs/fragment.txt",
        maxBytes: 1
      })
    );
    expect(fragment).toMatchObject({
      text: "é",
      offsetBytes: 0,
      nextOffsetBytes: 2,
      returnedBytes: 2,
      totalBytes: 5,
      truncated: true,
      limitation: "fragment_truncated"
    });
    const insideChar = expectSuccess(
      await callTool(fixture.connection, "opencode_read_file", {
        projectId: "project-a",
        path: "docs/fragment.txt",
        offsetBytes: 1,
        maxBytes: 1
      })
    );
    expect(insideChar).toMatchObject({
      text: "é",
      offsetBytes: 2,
      nextOffsetBytes: 4,
      truncated: true
    });
    const rest = expectSuccess(
      await callTool(fixture.connection, "opencode_read_file", {
        projectId: "project-a",
        path: "docs/fragment.txt",
        offsetBytes: 4
      })
    );
    expect(rest).toMatchObject({
      text: "x",
      offsetBytes: 4,
      nextOffsetBytes: null,
      truncated: false
    });
    const pastEnd = expectSuccess(
      await callTool(fixture.connection, "opencode_read_file", {
        projectId: "project-a",
        path: "docs/fragment.txt",
        offsetBytes: 5
      })
    );
    expect(pastEnd).toMatchObject({
      text: "",
      nextOffsetBytes: null,
      truncated: false,
      totalBytes: 5
    });

    const large = expectSuccess(
      await callTool(fixture.connection, "opencode_read_file", {
        projectId: "project-a",
        path: "docs/large.txt"
      })
    );
    expect(large.text.length).toBe(16384);
    expect(large).toMatchObject({
      truncated: true,
      nextOffsetBytes: 16384,
      totalBytes: 20000
    });
    const largeRest = expectSuccess(
      await callTool(fixture.connection, "opencode_read_file", {
        projectId: "project-a",
        path: "docs/large.txt",
        offsetBytes: 16384
      })
    );
    expect(largeRest.text.length).toBe(3616);
    expect(largeRest.truncated).toBe(false);

    const deniedExample = expectSuccess(
      await callTool(fixture.connection, "opencode_read_file", {
        projectId: "project-a",
        path: ".env.example"
      })
    );
    expect(deniedExample.text).toBe("SECRET=example\n");
  });

  it("rejects denied, unsafe, binary, special and invalid read requests without backend leakage", async () => {
    const fixture = await startFixture({
      readDenyPatterns: ["secrets/**", "**/*.secret"],
      setup: async ({ root, projectA }) => {
        const outside = join(root, "outside");
        await mkdir(outside, { recursive: true });
        await writeFile(join(outside, "outside.txt"), "OUTSIDE_SECRET", "utf8");
        await symlink(
          outside,
          join(projectA, "escape-link"),
          process.platform === "win32" ? "junction" : "dir"
        );
        await mkdir(join(projectA, "docs"), { recursive: true });
        await mkdir(join(projectA, "secrets"), { recursive: true });
        await writeFile(join(projectA, "docs", "hello.txt"), "hello\n", "utf8");
        await writeFile(
          join(projectA, "docs", "binary.bin"),
          Buffer.from([0x41, 0x00, 0x42, 0xff])
        );
        await writeFile(
          join(projectA, "docs", "invalid-utf8.txt"),
          Buffer.from([0xc3, 0x28])
        );
        await writeFile(join(projectA, ".env"), "SECRET=1\n", "utf8");
        await writeFile(join(projectA, "secrets", "api.txt"), "secret\n", "utf8");
        await writeFile(join(projectA, "id_rsa"), "private key\n", "utf8");
        await writeFile(join(projectA, "docs", "visible.secret"), "custom denied\n", "utf8");
        await mkdir(join(projectA, "directory"), { recursive: true });
      }
    });
    const readsBeforeDenied = fixture.backend.requests.filter((request) =>
      request.pathname.startsWith("/api/fs/read/")
    ).length;
    for (const deniedPath of [
      "../outside.txt",
      "C:/Windows/win.ini",
      "escape-link/outside.txt",
      ".env",
      "secrets/api.txt",
      "id_rsa",
      "docs/visible.secret"
    ]) {
      const outcome = await callTool(fixture.connection, "opencode_read_file", {
        projectId: "project-a",
        path: deniedPath
      });
      expectToolError(outcome, "SCOPE");
    }
    expectToolError(
      await callTool(fixture.connection, "opencode_read_file", {
        projectId: "project-a",
        path: "docs\\hello.txt"
      }),
      "SCOPE"
    );
    expect(
      fixture.backend.requests.filter((request) =>
        request.pathname.startsWith("/api/fs/read/")
      ).length
    ).toBe(readsBeforeDenied);

    expectToolError(
      await callTool(fixture.connection, "opencode_read_file", {
        projectId: "project-a",
        path: "docs/binary.bin"
      }),
      "UNSUPPORTED"
    );
    expectToolError(
      await callTool(fixture.connection, "opencode_read_file", {
        projectId: "project-a",
        path: "docs/invalid-utf8.txt"
      }),
      "UNSUPPORTED"
    );
    expectToolError(
      await callTool(fixture.connection, "opencode_read_file", {
        projectId: "project-a",
        path: "directory"
      }),
      "UNSUPPORTED"
    );
    expectToolError(
      await callTool(fixture.connection, "opencode_read_file", {
        projectId: "project-a",
        path: "docs/missing.txt"
      }),
      "NOT_FOUND"
    );
    expect(
      fixture.backend.requests.filter((request) =>
        request.pathname.startsWith("/api/fs/read/")
      ).length
    ).toBe(readsBeforeDenied);
    for (const args of [
      { path: "docs/hello.txt", maxBytes: 0 },
      { path: "docs/hello.txt", maxBytes: 16385 },
      { path: "docs/hello.txt", offsetBytes: -1 }
    ]) {
      expectToolError(
        await callTool(fixture.connection, "opencode_read_file", {
          projectId: "project-a",
          ...args
        }),
        "VALIDATION"
      );
    }
  });

  it("revalidates scope/file state after the backend read and fails closed if the file changes", async () => {
    let targetPath = "";
    const fixture = await startFixture({
      setup: async ({ projectA }) => {
        await writeFile(join(projectA, "race.txt"), "before\n", "utf8");
      },
      behavior: {
        onFsRead: async (_relativePath, absolutePath) => {
          targetPath = absolutePath;
          await writeFile(absolutePath, "changed content is longer\n", "utf8");
        }
      }
    });
    expectToolError(
      await callTool(fixture.connection, "opencode_read_file", {
        projectId: "project-a",
        path: "race.txt"
      }),
      "PROTOCOL"
    );
    expect(targetPath).toContain("race.txt");
    expect(await readFile(targetPath, "utf8")).toContain("changed content");
  });
});

describe("stage 6 find files integration", () => {
  it("returns safe bounded search results and validation errors through MCP", async () => {
    const fixture = await startFixture({
      readDenyPatterns: ["secrets/**", "**/*.secret"],
      setup: async ({ root, projectA }) => {
        const outside = join(root, "outside");
        await mkdir(outside, { recursive: true });
        await writeFile(join(outside, "outside-note.txt"), "outside", "utf8");
        await symlink(
          outside,
          join(projectA, "escape-link"),
          process.platform === "win32" ? "junction" : "dir"
        );
        await mkdir(join(projectA, "docs"), { recursive: true });
        await mkdir(join(projectA, "secrets"), { recursive: true });
        await writeFile(join(projectA, "docs", "note-one.txt"), "one", "utf8");
        await writeFile(join(projectA, "docs", "note-two.txt"), "two", "utf8");
        await writeFile(join(projectA, ".env"), "SECRET=1\n", "utf8");
        await writeFile(join(projectA, ".env.example"), "SECRET=example\n", "utf8");
        await writeFile(join(projectA, "secrets", "note-secret.txt"), "secret", "utf8");
      }
    });
    const found = expectSuccess(
      await callTool(fixture.connection, "opencode_find_files", {
        projectId: "project-a",
        query: "note"
      })
    );
    expect(found).toMatchObject({
      projectId: "project-a",
      limit: 20,
      truncated: true
    });
    expect(found.results).toEqual([
      { path: "docs/note-one.txt", type: "file" },
      { path: "docs/note-two.txt", type: "file" }
    ]);
    expect(found.omittedSensitive).toBeGreaterThanOrEqual(1);
    expect(found.omittedUnsafe).toBeGreaterThanOrEqual(1);
    expect(found.limitations).toEqual(
      expect.arrayContaining(["sensitive_entries_omitted", "unsafe_entries_omitted"])
    );
    expect(JSON.stringify(found)).not.toContain("secret");
    expect(JSON.stringify(found)).not.toContain("outside-note");
    expect(JSON.stringify(found)).not.toContain(fixture.projectA);

    const env = expectSuccess(
      await callTool(fixture.connection, "opencode_find_files", {
        projectId: "project-a",
        query: "env"
      })
    );
    expect(env.results).toEqual([{ path: ".env.example", type: "file" }]);

    const limited = expectSuccess(
      await callTool(fixture.connection, "opencode_find_files", {
        projectId: "project-a",
        query: "note",
        limit: 1
      })
    );
    expect(limited.returned).toBe(1);
    expect(limited.truncated).toBe(true);
    expect(limited.limitations).toContain("result_limit");

    const dirs = expectSuccess(
      await callTool(fixture.connection, "opencode_find_files", {
        projectId: "project-a",
        query: "docs",
        type: "directory"
      })
    );
    expect(dirs.results).toEqual([{ path: "docs", type: "directory" }]);

    for (const args of [
      { query: "" },
      { query: "x".repeat(201) },
      { query: "note", limit: 0 },
      { query: "note", limit: 51 }
    ]) {
      expectToolError(
        await callTool(fixture.connection, "opencode_find_files", {
          projectId: "project-a",
          ...args
        }),
        "VALIDATION"
      );
    }
    expectAnyToolError(
      await callTool(fixture.connection, "opencode_find_files", {
        projectId: "project-a",
        query: "note",
        type: "symlink"
      })
    );
  });
});

describe("stage 6 VCS status", () => {
  it("reports safe staged/unstaged/untracked status for a normal Git repository and filters sensitive/unsafe paths", async () => {
    let branch = "";
    const fixture = await startFixture({
      readDenyPatterns: ["secrets/**"],
      setup: async ({ root, projectA }) => {
        const outside = join(root, "outside");
        await mkdir(outside, { recursive: true });
        await writeFile(join(outside, "outside.txt"), "outside", "utf8");
        branch = await initRepo(projectA, {
          "tracked.txt": "base\n",
          ".env": "SECRET=base\n",
          ".gitignore": "ignored/\n"
        });
        await writeFile(join(projectA, "tracked.txt"), "changed\n", "utf8");
        await writeFile(join(projectA, "staged.txt"), "staged\n", "utf8");
        git(projectA, ["add", "staged.txt"]);
        await writeFile(join(projectA, "untracked.txt"), "untracked\n", "utf8");
        await writeFile(join(projectA, ".env"), "SECRET=changed\n", "utf8");
        await mkdir(join(projectA, "secrets"), { recursive: true });
        await writeFile(join(projectA, "secrets", "api.txt"), "secret\n", "utf8");
        await symlink(
          outside,
          join(projectA, "escape-link"),
          process.platform === "win32" ? "junction" : "dir"
        );
      }
    });
    fixture.backend.seedVcsInfo(fixture.projectA, {
      provider: "git",
      branch: { current: "ignored-native", default: "trunk" }
    });
    fixture.backend.seedVcsStatus(fixture.projectA, [
      { file: "tracked.txt", additions: 3, deletions: 2, status: "modified" },
      { file: "staged.txt", additions: 1, deletions: 0, status: "added" },
      { file: "untracked.txt", additions: 1, deletions: 0, status: "added" },
      { file: ".env", additions: 1, deletions: 1, status: "modified" },
      { file: "../outside.txt", additions: 1, deletions: 0, status: "added" }
    ]);
    const result = expectSuccess(
      await callTool(fixture.connection, "opencode_vcs_status", {
        projectId: "project-a"
      })
    );
    expect(result).toMatchObject({
      projectId: "project-a",
      isGitRepo: true,
      provider: "git",
      branch: { current: branch, default: "trunk" }
    });
    const byFile = Object.fromEntries(
      result.files.map((file: any) => [file.file, file])
    );
    expect(byFile["tracked.txt"]).toMatchObject({
      status: "modified",
      staged: false,
      unstaged: true,
      untracked: false,
      additions: 3,
      deletions: 2
    });
    expect(byFile["staged.txt"]).toMatchObject({
      status: "added",
      staged: true,
      unstaged: false,
      untracked: false,
      additions: 1,
      deletions: 0
    });
    expect(byFile["untracked.txt"]).toMatchObject({
      status: "added",
      staged: false,
      unstaged: false,
      untracked: true,
      additions: 1,
      deletions: 0
    });
    const json = JSON.stringify(result);
    expect(json).not.toContain(".env");
    expect(json).not.toContain("secrets/api.txt");
    expect(json).not.toContain("outside.txt");
    expect(json).not.toContain(fixture.projectA);
    expect(json).not.toContain(".git/");
    expect(result.omittedSensitive).toBeGreaterThanOrEqual(2);
    expect(result.truncated).toBe(true);
    expect(result.limitations).toContain("sensitive_paths_omitted");
    expect(Buffer.byteLength(json, "utf8")).toBeLessThanOrEqual(128 * 1024);
    const statusRequest = fixture.backend.requests.find(
      (request) => request.pathname === "/api/vcs/status"
    );
    expect(statusRequest?.query).toMatchObject({
      "location[directory]": fixture.projectA
    });
  });

  it("handles non-Git projects, linked worktrees and VCS location/error validation", async () => {
    let worktreeBranch = "";
    const worktreeFixture = await startFixture({
      setup: async ({ projectA, projectB }) => {
        await initRepo(projectA, { "tracked.txt": "base\n" });
        await rm(projectB, { recursive: true, force: true });
        git(projectA, ["worktree", "add", "-q", "-b", "stage6-worktree", projectB, "HEAD"]);
        worktreeBranch = "stage6-worktree";
        await writeFile(join(projectB, "tracked.txt"), "worktree changed\n", "utf8");
        await writeFile(join(projectB, "new.txt"), "new\n", "utf8");
      }
    });
    worktreeFixture.backend.seedVcsInfo(worktreeFixture.projectB, {
      branch: {}
    });
    worktreeFixture.backend.seedVcsStatus(worktreeFixture.projectB, []);
    const worktree = expectSuccess(
      await callTool(worktreeFixture.connection, "opencode_vcs_status", {
        projectId: "project-b"
      })
    );
    expect(worktree).toMatchObject({
      projectId: "project-b",
      isGitRepo: true,
      provider: "git",
      branch: { current: worktreeBranch, default: null }
    });
    const worktreeFiles = Object.fromEntries(
      worktree.files.map((file: any) => [file.file, file])
    );
    expect(worktreeFiles["tracked.txt"]).toMatchObject({
      status: "modified",
      staged: false,
      unstaged: true,
      additions: null,
      deletions: null
    });
    expect(worktreeFiles["new.txt"]).toMatchObject({
      status: "added",
      untracked: true
    });
    expect(worktree.limitations).toContain("native_vcs_stats_incomplete");

    const nonGitFixture = await startFixture();
    const notRepo = expectSuccess(
      await callTool(nonGitFixture.connection, "opencode_vcs_status", {
        projectId: "project-a"
      })
    );
    expect(notRepo).toMatchObject({
      projectId: "project-a",
      isGitRepo: false,
      provider: null,
      branch: { current: null, default: null },
      files: [],
      returned: 0,
      truncated: false,
      omittedSensitive: 0,
      omittedUnsafe: 0,
      omittedLimit: 0
    });
    expect(notRepo.limitations).toContain("not_a_git_repository");

    nonGitFixture.backend.behavior.vcsLocationOverride = nonGitFixture.projectB;
    const before = nonGitFixture.backend.requests.filter(
      (request) => request.pathname === "/api/vcs/status"
    ).length;
    expectToolError(
      await callTool(nonGitFixture.connection, "opencode_vcs_status", {
        projectId: "project-a"
      }),
      "SCOPE"
    );
    expect(
      nonGitFixture.backend.requests.filter(
        (request) => request.pathname === "/api/vcs/status"
      ).length
    ).toBe(before);
    nonGitFixture.backend.behavior.vcsLocationOverride = undefined;
    nonGitFixture.backend.behavior.failVcsInfoStatus = 503;
    expectToolError(
      await callTool(nonGitFixture.connection, "opencode_vcs_status", {
        projectId: "project-a"
      }),
      "UPSTREAM_UNAVAILABLE"
    );
  });
});
