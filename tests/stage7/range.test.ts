import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { BACKEND_PASSWORD, VALID_TOKEN } from "../stage1/helpers.js";
import {
  callTool,
  cleanupStage7Fixture,
  expectSuccess,
  expectToolError,
  startStage7Fixture,
  type Stage7Fixture
} from "./helpers.js";

const fixtures: Stage7Fixture[] = [];
afterEach(async () => {
  while (fixtures.length > 0) await cleanupStage7Fixture(fixtures.pop()!);
});

async function readFileWith(
  content: string,
  behavior?: NonNullable<Parameters<typeof startStage7Fixture>[0]>["behavior"],
  options: { offsetBytes?: number; maxBytes?: number } = {}
) {
  const fixture = await startStage7Fixture({
    ...(behavior ? { behavior } : {}),
    setup: async ({ projectA }) => {
      await writeFile(join(projectA, "data.txt"), content, "utf8");
    }
  });
  fixtures.push(fixture);
  return {
    fixture,
    outcome: await callTool(fixture.connection, "opencode_read_file", {
      projectId: "project-a",
      path: "data.txt",
      ...options
    })
  };
}

describe("stage 7 HTTP Range validation and fragment secret boundaries", () => {
  it("accepts a valid 206 Range response and requests the expected byte window", async () => {
    const { fixture, outcome } = await readFileWith("ABCDEFGHIJ", undefined, {
      offsetBytes: 2,
      maxBytes: 4
    });
    const result = expectSuccess(outcome);
    expect(result).toMatchObject({
      text: "CDEF",
      offsetBytes: 2,
      nextOffsetBytes: 6,
      returnedBytes: 4,
      totalBytes: 10,
      truncated: true,
      limitation: "fragment_truncated"
    });
    const request = fixture.backend.requests
      .filter((entry) => entry.pathname.startsWith("/api/fs/read/"))
      .at(-1);
    expect(request?.range).toBe("bytes=2-9");
  });

  it("rejects a backend that ignores Range and returns 200", async () => {
    const { outcome } = await readFileWith("ABCDEFGHIJ", { ignoreFsRange: true });
    expectToolError(outcome, "PROTOCOL");
  });

  it("rejects a mismatched Content-Range header", async () => {
    const { outcome } = await readFileWith("ABCDEFGHIJ", {
      fsReadWrongContentRange: true
    });
    expectToolError(outcome, "PROTOCOL");
  });

  it("rejects returned bytes that do not match the local file slice", async () => {
    const { outcome } = await readFileWith("ABCDEFGHIJ", {
      fsReadCorruptBytes: true
    });
    expectToolError(outcome, "PROTOCOL");
  });

  it("rechecks file size and scope after a 416 response", async () => {
    const truncated = await startStage7Fixture({
      behavior: { forceFsRead416: true },
      setup: async ({ projectA }) => {
        await writeFile(join(projectA, "data.txt"), "ABCDEFGHIJ", "utf8");
      }
    });
    fixtures.push(truncated);
    truncated.backend.behavior.onFsRead = async () => {
      await writeFile(join(truncated.projectA, "data.txt"), "", "utf8");
    };
    const empty = expectSuccess(await callTool(truncated.connection, "opencode_read_file", {
      projectId: "project-a",
      path: "data.txt"
    }));
    expect(empty).toMatchObject({
      text: "",
      returnedBytes: 0,
      totalBytes: 0,
      truncated: false,
      redacted: false,
      limitation: null
    });
    truncated.backend.behavior.onFsRead = undefined;

    const stale = await startStage7Fixture({
      behavior: { forceFsRead416: true },
      setup: async ({ projectA }) => {
        await writeFile(join(projectA, "data.txt"), "ABCDEFGHIJ", "utf8");
      }
    });
    fixtures.push(stale);
    expectToolError(
      await callTool(stale.connection, "opencode_read_file", {
        projectId: "project-a",
        path: "data.txt"
      }),
      "PROTOCOL"
    );
  });

  it("rejects a known secret crossing the returned fragment boundary without leaking it", async () => {
    const secret = VALID_TOKEN;
    const content = `${"A".repeat(5)}${secret}${"B".repeat(5)}`;
    const { outcome } = await readFileWith(content, undefined, {
      offsetBytes: 0,
      maxBytes: 10
    });
    const error = expectToolError(outcome, "UNSUPPORTED");
    expect(error.message).toMatch(/secret crosses/i);
    expect(JSON.stringify(outcome.result)).not.toContain(secret.slice(0, 8));

    const other = await readFileWith(
      `${"A".repeat(5)}${BACKEND_PASSWORD}${"B".repeat(5)}`,
      undefined,
      { offsetBytes: 8, maxBytes: 8 }
    );
    expectToolError(other.outcome, "UNSUPPORTED");
    expect(JSON.stringify(other.outcome.result)).not.toContain(
      BACKEND_PASSWORD.slice(0, 8)
    );
  });

  it("still redacts a full secret contained inside the returned fragment", async () => {
    const { outcome } = await readFileWith(
      `pre ${VALID_TOKEN} post\n`,
      undefined,
      { offsetBytes: 0, maxBytes: 200 }
    );
    const result = expectSuccess(outcome);
    expect(result.text).toBe("pre [REDACTED] post\n");
    expect(result.redacted).toBe(true);
    expect(result.truncated).toBe(false);
    expect(JSON.stringify(result)).not.toContain(VALID_TOKEN);
  });
});
