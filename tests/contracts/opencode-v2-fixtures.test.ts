import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { createOpencodeV2Mock, fixturePath, loadFixture } from "../helpers/opencode-v2-mock.js";

type Provenance = {
  source: {
    tag: string;
    url: string;
    sha256: string;
    bytes: number;
  };
  subset: {
    sha256: string;
    paths: number;
    operations: number;
    schemas: number;
  };
  selectedOperations: Array<{ method: string; path: string; operationId: string }>;
};

type MinimalPathItem = {
  get?: unknown;
  post?: unknown;
  patch?: unknown;
};

const provenance = loadFixture<Provenance>("provenance.json");
// Git may check this file out with CRLF on Windows; the pinned digest is over LF-normalized UTF-8.
const subsetText = readFileSync(fixturePath("openapi-subset.json"), "utf8").replace(/\r\n/g, "\n");
const subset = JSON.parse(subsetText) as { paths: Record<string, MinimalPathItem> };

describe("OpenCode v2.6.7 contract fixtures", () => {
  it("pins the upstream contract source and subset digest", () => {
    expect(provenance.source.tag).toBe("v2.6.7");
    expect(provenance.source.url).toBe(
      "https://raw.githubusercontent.com/anomalyco/opencode/v2.6.7/packages/protocol/openapi.json"
    );
    expect(provenance.source.sha256).toBe(
      "F0D02AB75D577579AF5A3311CA7770DF27B24939174509D291845501AF306856"
    );
    expect(provenance.source.bytes).toBe(1_126_406);
    expect(createHash("sha256").update(subsetText).digest("hex").toUpperCase()).toBe(
      provenance.subset.sha256
    );
  });

  it("contains the R1 operations selected for staged implementation", () => {
    const operations = new Set(
      provenance.selectedOperations.map((operation) => `${operation.method} ${operation.path}`)
    );
    const required = [
      "GET /api/info",
      "GET /api/session",
      "POST /api/session",
      "GET /api/session/active",
      "GET /api/session/{sessionID}",
      "PATCH /api/session/{sessionID}",
      "POST /api/session/{sessionID}/prompt",
      "GET /api/session/{sessionID}/message",
      "POST /api/session/{sessionID}/interrupt",
      "GET /api/session/{sessionID}/diff",
      "POST /api/session/{sessionID}/model",
      "POST /api/session/{sessionID}/agent",
      "GET /api/session/{sessionID}/inbox",
      "GET /api/session/{sessionID}/permission",
      "POST /api/session/{sessionID}/permission/{requestID}/reply",
      "GET /api/session/{sessionID}/form",
      "POST /api/session/{sessionID}/form/{formID}/reply",
      "GET /api/model",
      "GET /api/agent",
      "GET /api/fs/read/*",
      "GET /api/fs/find",
      "GET /api/vcs",
      "GET /api/vcs/status"
    ];
    for (const operation of required) {
      expect(operations.has(operation), operation).toBe(true);
    }
    expect(subset.paths["/api/session/{sessionID}/prompt"]?.post).toBeDefined();
    expect(subset.paths["/api/session/{sessionID}"]?.patch).toBeDefined();
    expect(subset.paths["/api/session"]?.get).toBeDefined();
  });

  it("keeps response fixtures anonymized and shaped like the pinned contract", () => {
    const session = loadFixture<{
      data: { id: string; location: { directory: string }; title?: string };
    }>("responses/session.json");
    expect(session.data.id).toMatch(/^ses/);
    expect(session.data.location.directory).toBe("/workspace/example-project");

    const messages = loadFixture<{
      data: Array<{ id: string; type: string }>;
      cursor: { previous: string | null; next: string | null };
    }>("responses/message-list.json");
    expect(messages.data.map((message) => message.type)).toEqual(["user", "assistant"]);
    expect(messages.cursor).toEqual({ previous: null, next: null });

    const diff = loadFixture<{
      data: Array<{ file: string; patch: string; additions: number; deletions: number }>;
    }>("responses/diff.json");
    expect(diff.data[0]).toMatchObject({
      file: "src/example.ts",
      additions: 1,
      deletions: 1
    });
    expect(diff.data[0]?.patch).toContain("@@");
  });

  it("provides a reusable fetch mock backed by fixtures", async () => {
    const mock = createOpencodeV2Mock();
    const infoResponse = await mock.fetch(`${mock.baseUrl}/api/info`);
    expect(infoResponse.status).toBe(200);
    expect(infoResponse.headers.get("content-type")).toContain("application/json");
    await expect(infoResponse.json()).resolves.toMatchObject({ version: "2.6.7" });

    const createResponse = await mock.fetch(`${mock.baseUrl}/api/session`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        title: "Fixture session",
        location: { directory: "/workspace/example-project" }
      })
    });
    expect(createResponse.status).toBe(200);
    await expect(createResponse.json()).resolves.toMatchObject({
      data: { id: "ses_fixture_created" }
    });
    expect(mock.requests.map((request) => `${request.method} ${request.pathname}`)).toEqual([
      "GET /api/info",
      "POST /api/session"
    ]);
    expect(mock.requests[1]?.body).toMatchObject({
      title: "Fixture session",
      location: { directory: "/workspace/example-project" }
    });
  });
});
