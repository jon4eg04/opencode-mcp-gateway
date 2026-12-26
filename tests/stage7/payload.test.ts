import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  MAX_SERIALIZED_TOOL_RESULT_BYTES,
  safeTool,
  ToolError
} from "../../src/mcp/results.js";
import {
  callTool,
  cleanupStage7Fixture,
  expectSuccess,
  startStage7Fixture,
  type Stage7Fixture
} from "./helpers.js";

const fixtures: Stage7Fixture[] = [];
afterEach(async () => {
  while (fixtures.length > 0) await cleanupStage7Fixture(fixtures.pop()!);
});

function serializedBytes(result: unknown): number {
  return Buffer.byteLength(JSON.stringify(result), "utf8");
}

function expectBoundedResult(outcome: { result?: any }): Record<string, any> {
  const result = outcome.result;
  expect(result?.isError).not.toBe(true);
  expect(serializedBytes(result)).toBeLessThanOrEqual(
    MAX_SERIALIZED_TOOL_RESULT_BYTES
  );
  const structured = result.structuredContent as Record<string, any>;
  const text = result.content?.[0]?.text as string;
  expect(JSON.parse(text)).toEqual(structured);
  return structured;
}

describe("stage 7 actual serialized MCP payload bounds", () => {
  it("bounds escape-heavy diff results and keeps a compact compatible text fallback", async () => {
    const fixture = await startStage7Fixture();
    fixtures.push(fixture);
    const sessionId = expectSuccess(
      await callTool(fixture.connection, "opencode_create_session", {
        projectId: "project-a",
        title: "Payload diff",
        requestId: "payload-diff"
      })
    ).session.sessionId as string;
    fixture.backend.seedHistoryMessage(sessionId, {
      id: "msg_payload_from",
      type: "user",
      time: { created: 1000 },
      text: "task"
    });
    const escapedPatch = `+${"\"\\\n\r\t".repeat(12 * 1024)}\n`;
    fixture.backend.seedDiff(
      sessionId,
      Array.from({ length: 50 }, (_, index) => ({
        file: `src/file-${index}.txt`,
        patch: index === 0 ? escapedPatch : `+line ${index}\n`,
        additions: 1,
        deletions: 0,
        status: "added"
      }))
    );
    const outcome = await callTool(fixture.connection, "opencode_get_diff", {
      projectId: "project-a",
      sessionId,
      from: "msg_payload_from"
    });
    const structured = expectBoundedResult(outcome);
    expect(structured.files).toHaveLength(50);
    expect(structured.files[0].truncated).toBe(true);
    expect(structured.limitations).toContain("patch_limit");
  });

  it("bounds escape-heavy bounded file reads", async () => {
    const fixture = await startStage7Fixture({
      setup: async ({ projectA }) => {
        await writeFile(
          join(projectA, "control.txt"),
          "\u0001".repeat(20_000),
          "utf8"
        );
      }
    });
    fixtures.push(fixture);
    const outcome = await callTool(fixture.connection, "opencode_read_file", {
      projectId: "project-a",
      path: "control.txt",
      maxBytes: 16 * 1024
    });
    const structured = expectBoundedResult(outcome);
    expect(structured.returnedBytes).toBe(16 * 1024);
    expect(structured.truncated).toBe(true);
    expect(structured.text).toBe("\u0001".repeat(16 * 1024));
  });

  it("bounds find and VCS results", async () => {
    const fixture = await startStage7Fixture({
      setup: async ({ projectA }) => {
        const { mkdirSync } = await import("node:fs");
        mkdirSync(join(projectA, "docs"), { recursive: true });
        for (let index = 0; index < 50; index += 1) {
          await writeFile(
            join(projectA, "docs", `result-${index}.txt`),
            "ok\n",
            "utf8"
          );
        }
      }
    });
    fixtures.push(fixture);
    const foundOutcome = await callTool(
      fixture.connection,
      "opencode_find_files",
      { projectId: "project-a", query: "result", limit: 50 }
    );
    const found = expectBoundedResult(foundOutcome);
    expect(found.returned).toBe(50);

    const { execFileSync } = await import("node:child_process");
    const runGit = (args: string[]) =>
      execFileSync("git", args, { cwd: fixture.projectA, windowsHide: true });
    runGit(["init", "-q"]);
    runGit(["config", "user.email", "stage7@example.invalid"]);
    runGit(["config", "user.name", "Stage7"]);
    runGit(["add", "."]);
    runGit(["commit", "-q", "-m", "payload baseline"]);
    await writeFile(join(fixture.projectA, "docs", "result-0.txt"), "changed\n", "utf8");
    const vcsOutcome = await callTool(
      fixture.connection,
      "opencode_vcs_status",
      { projectId: "project-a" }
    );
    const vcs = expectBoundedResult(vcsOutcome);
    expect(vcs.isGitRepo).toBe(true);
    expect(vcs.files.length).toBeGreaterThanOrEqual(1);
  });

  it("fails closed in the result wrapper if a DTO would exceed the serialized cap", async () => {
    const outcome = await safeTool(async () => ({
      payload: "X".repeat(MAX_SERIALIZED_TOOL_RESULT_BYTES)
    }));
    expect(outcome.isError).toBe(true);
    expect(outcome.structuredContent).toMatchObject({
      ok: false,
      error: { code: "PROTOCOL", retryable: false }
    });
    expect(() => {
      throw new ToolError("PROTOCOL", "expected");
    }).toThrow(ToolError);
  });
});
