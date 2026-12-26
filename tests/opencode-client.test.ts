import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { describe, expect, it } from "vitest";
import { OpencodeClient } from "../src/opencode/client.js";
import { loadFixture } from "./helpers/opencode-v2-mock.js";

type RecordedCall = {
  url: string;
  init: RequestInit;
};

type ClientErrorShape = {
  code?: string;
  retryable?: boolean;
  message?: string;
  name?: string;
};

type TestClient = OpencodeClient & {
  getInfo: () => Promise<{ version: string; capabilities: { persistentPty: boolean | null } | null }>;
  request: <T>(options: {
    method?: "GET" | "POST" | "DELETE" | "PATCH";
    path: string;
    query?: Record<string, string | number | boolean | undefined>;
    location?: string;
    body?: unknown;
    expectStatus?: number | number[];
    decode?: (value: unknown) => T;
  }) => Promise<T>;
};

type SessionClient = TestClient & {
  listSessions: (options: {
    directory: string;
    limit?: number;
    search?: string;
    cursor?: string;
  }) => Promise<{
    sessions: Array<Record<string, unknown>>;
    cursor: { previous: string | null; next: string | null };
  }>;
  createSession: (input: {
    id: string;
    title?: string;
    location: { directory: string };
    metadata?: Record<string, unknown>;
  }) => Promise<Record<string, unknown>>;
  getSession: (sessionId: string) => Promise<Record<string, unknown>>;
  updateSessionPermissions: (
    sessionId: string,
    permissions: Array<{ action: string; resource: string; effect: "allow" | "deny" | "ask" }>
  ) => Promise<void>;
  listLocationSwitchedEvents: (
    sessionId: string,
    options?: { limit?: number; cursor?: string }
  ) => Promise<{
    events: Array<{
      type: string;
      location: { directory: string };
      previous: { location: { directory: string } } | null;
    }>;
    cursor: { previous: string | null; next: string | null };
  }>;
};

function makeClient(
  fetchImpl: typeof fetch,
  extra: { timeoutMs?: number; maxResponseBytes?: number } = {}
): { client: TestClient; calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  const wrapped: typeof fetch = async (input, init = {}) => {
    calls.push({ url: String(input), init });
    return await fetchImpl(input, init);
  };
  const client = new OpencodeClient({
    baseUrl: "http://127.0.0.1:4096/",
    username: "fixture-user",
    password: "fixture-backend-password",
    fetchImpl: wrapped,
    ...extra
  }) as TestClient;
  return { client, calls };
}

function jsonResponse(value: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json", ...headers }
  });
}

async function rejectionOf(promise: Promise<unknown>): Promise<ClientErrorShape> {
  try {
    await promise;
  } catch (error) {
    return error as ClientErrorShape;
  }
  throw new Error("Expected the client call to reject");
}

async function withHttpServer(
  handler: (req: IncomingMessage, res: ServerResponse) => void
): Promise<{ url: string; close: () => Promise<void> }> {
  const server = createServer(handler);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return {
    url: `http://127.0.0.1:${port}`,
    close: async () => {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  };
}

describe("OpenCode v2 typed client", () => {
  it("calls GET /api/info with Basic Auth and returns only the safe ServerInfo DTO", async () => {
    const fixture = loadFixture<Record<string, unknown>>("responses/server-info.json");
    const { client, calls } = makeClient(async () => jsonResponse(fixture));

    const info = await client.getInfo();

    expect(calls).toHaveLength(1);
    const call = calls[0]!;
    expect(call.url).toBe("http://127.0.0.1:4096/api/info");
    expect((call.init.method ?? "GET").toUpperCase()).toBe("GET");
    expect(call.init.body).toBeUndefined();
    expect(call.init.redirect).toBe("manual");
    const headers = new Headers(call.init.headers);
    expect(headers.get("accept")).toBe("application/json");
    expect(headers.get("authorization")).toBe(
      `Basic ${Buffer.from("fixture-user:fixture-backend-password").toString("base64")}`
    );

    expect(info).toEqual({
      version: "2.6.7",
      capabilities: { persistentPty: false }
    });
    const serialized = JSON.stringify(info);
    expect(serialized).not.toContain("fixture-host");
    expect(serialized).not.toContain("/workspace");
    expect(serialized).not.toContain("127.0.0.1:4096");
  });

  it("does not expose the retired v1 client methods", () => {
    const { client } = makeClient(async () => jsonResponse({}));
    const retired = client as unknown as Record<string, unknown>;
    for (const method of [
      "health",
      "getSessionStatus",
      "abortSession",
      "getMessages",
      "sendMessage",
      "runCommand",
      "getDiff",
      "respondPermission",
      "readFile",
      "findFiles",
      "fileStatus",
      "vcs",
      "listCommands",
      "listProviders",
      "getProviderAuthMethods",
      "getConfigProviders"
    ]) {
      expect(retired[method], method).toBeUndefined();
    }
  });

  it("encodes v2 location query parameters and preserves response envelopes for decoders", async () => {
    const fixture = loadFixture<{ location: unknown; data: unknown[] }>(
      "responses/agent-list.json"
    );
    const { client, calls } = makeClient(async () => jsonResponse(fixture));

    const decoded = await client.request({
      method: "GET",
      path: "/api/agent",
      location: "/workspace/example-project",
      query: { limit: 25, search: "a b", ignored: undefined },
      decode: (value) => {
        expect(value).toMatchObject({
          location: { directory: "/workspace/example-project" },
          data: expect.any(Array)
        });
        return value as typeof fixture;
      }
    });

    expect(decoded).toEqual(fixture);
    const url = new URL(calls[0]!.url);
    expect(url.pathname).toBe("/api/agent");
    expect(url.searchParams.get("location[directory]")).toBe("/workspace/example-project");
    expect(url.searchParams.get("limit")).toBe("25");
    expect(url.searchParams.get("search")).toBe("a b");
    expect(url.searchParams.has("ignored")).toBe(false);
    expect(new Headers(calls[0]!.init.headers).get("authorization")).toMatch(/^Basic /);
  });

  it("sends JSON bodies with exact paths and unwraps data envelopes through decoders", async () => {
    const fixture = loadFixture<{ data: { id: string } }>("responses/session-created.json");
    const { client, calls } = makeClient(async () => jsonResponse(fixture));

    const id = await client.request({
      method: "POST",
      path: "/api/session",
      body: {
        title: "Fixture session",
        location: { directory: "/workspace/example-project" }
      },
      decode: (value) => (value as typeof fixture).data.id
    });

    expect(id).toBe("ses_fixture_created");
    expect(calls[0]!.url).toBe("http://127.0.0.1:4096/api/session");
    expect((calls[0]!.init.method ?? "").toUpperCase()).toBe("POST");
    const headers = new Headers(calls[0]!.init.headers);
    expect(headers.get("content-type")).toBe("application/json");
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({
      title: "Fixture session",
      location: { directory: "/workspace/example-project" }
    });
  });

  it("accepts an expected empty 204 response without parsing JSON", async () => {
    let decodeCalled = false;
    const { client, calls } = makeClient(async () => new Response(null, { status: 204 }));

    const result = await client.request({
      method: "POST",
      path: "/api/session/ses_fixture/interrupt",
      query: { resume: false },
      expectStatus: 204,
      decode: () => {
        decodeCalled = true;
        return "unexpected";
      }
    });

    expect(result).toBeUndefined();
    expect(decodeCalled).toBe(false);
    expect(calls[0]!.url).toBe("http://127.0.0.1:4096/api/session/ses_fixture/interrupt?resume=false");
  });

  it("rejects unexpected 204 and empty 200 JSON responses as protocol errors", async () => {
    for (const response of [
      () => new Response(null, { status: 204 }),
      () => new Response("", { status: 200, headers: { "content-type": "application/json" } })
    ]) {
      const { client } = makeClient(async () => response());
      const error = await rejectionOf(client.getInfo());
      expect(error.code).toBe("PROTOCOL");
      expect(error.retryable).toBe(false);
      expect(error.message).not.toContain("fixture-backend-password");
    }
  });

  it("maps HTTP failures to stable typed errors without leaking upstream bodies or credentials", async () => {
    const sentinel = "UPSTREAM_SENTINEL_SECRET_42";
    const cases = [
      { status: 400, code: "VALIDATION", retryable: false },
      { status: 401, code: "AUTH", retryable: false },
      { status: 404, code: "NOT_FOUND", retryable: false },
      { status: 409, code: "BUSY", retryable: false },
      { status: 503, code: "UPSTREAM_UNAVAILABLE", retryable: true },
      { status: 500, code: "UPSTREAM_UNAVAILABLE", retryable: true }
    ] as const;

    for (const testCase of cases) {
      const { client } = makeClient(async () =>
        jsonResponse({ error: sentinel, password: "fixture-backend-password" }, testCase.status)
      );
      const error = await rejectionOf(client.getInfo());
      expect(error.code, String(testCase.status)).toBe(testCase.code);
      expect(error.retryable, String(testCase.status)).toBe(testCase.retryable);
      expect(error.message).toBeTruthy();
      expect(error.message).not.toContain(sentinel);
      expect(error.message).not.toContain("fixture-backend-password");
    }
  });

  it("rejects redirects without following them or forwarding credentials", async () => {
    const sentinel = "REDIRECT_SENTINEL_SECRET";
    const { client, calls } = makeClient(async () =>
      new Response(sentinel, {
        status: 302,
        headers: { location: "http://evil.example/steal", "content-type": "text/html" }
      })
    );

    const error = await rejectionOf(client.getInfo());

    expect(error.code).toBe("PROTOCOL");
    expect(error.retryable).toBe(false);
    expect(error.message).toMatch(/redirect/i);
    expect(error.message).not.toContain(sentinel);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.init.redirect).toBe("manual");
  });

  it("rejects URL-normalized and percent-encoded dot-segment path escapes before fetching", async () => {
    const { client, calls } = makeClient(async () => jsonResponse({}));
    for (const path of [
      "/api/%2e%2e/session",
      "/api/%2E%2E/session",
      "/api/%252e%252e/session",
      "/api/session/%2e%2e/other",
      "/api/session/..%2f..%2fadmin",
      "/api/session/%2fetc",
      "/api/session/%5c..%5cadmin"
    ]) {
      const error = await rejectionOf(
        client.request({ method: "GET", path, decode: (value) => value })
      );
      expect(error.code, path).toBe("VALIDATION");
    }
    expect(calls).toHaveLength(0);
  });

  it("forbids query parameters from overriding the operation-controlled location", async () => {
    const { client, calls } = makeClient(async () => jsonResponse({ data: [] }));
    for (const query of [
      { "location[directory]": "/forbidden" },
      { location: "/forbidden" }
    ]) {
      const error = await rejectionOf(
        client.request({
          method: "GET",
          path: "/api/agent",
          location: "/workspace/example-project",
          query,
          decode: (value) => value
        })
      );
      expect(error.code).toBe("VALIDATION");
      expect(error.message).toMatch(/location/i);
    }
    expect(calls).toHaveLength(0);
  });

  it("does not automatically retry write requests after timeout, network failure or 5xx", async () => {
    const timeoutCalls: RecordedCall[] = [];
    const timeoutClient = new OpencodeClient({
      baseUrl: "http://127.0.0.1:4096",
      username: "u",
      password: "p",
      timeoutMs: 30,
      fetchImpl: async (input, init = {}) => {
        timeoutCalls.push({ url: String(input), init });
        return await new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => {
            reject(new DOMException("Aborted", "AbortError"));
          });
        });
      }
    }) as TestClient;
    const timedOut = await rejectionOf(
      timeoutClient.request({
        method: "POST",
        path: "/api/session",
        body: { title: "fixture", location: { directory: "/workspace/example-project" } }
      })
    );
    expect(timedOut.code).toBe("TIMEOUT_OR_UNKNOWN");
    expect(timeoutCalls).toHaveLength(1);

    const network = makeClient(async () => {
      throw new TypeError("socket closed");
    });
    const networkError = await rejectionOf(
      network.client.request({ method: "POST", path: "/api/session", body: {} })
    );
    expect(networkError.code).toBe("UPSTREAM_UNAVAILABLE");
    expect(network.calls).toHaveLength(1);

    const serverError = makeClient(async () =>
      jsonResponse({ error: "upstream failure" }, 503)
    );
    const failed = await rejectionOf(
      serverError.client.request({ method: "POST", path: "/api/session", body: {} })
    );
    expect(failed.code).toBe("UPSTREAM_UNAVAILABLE");
    expect(serverError.calls).toHaveLength(1);
  });

  it("rejects HTML served with HTTP 200 instead of JSON", async () => {
    const sentinel = "HTML_SENTINEL_SECRET";
    const { client } = makeClient(async () =>
      new Response(`<html>${sentinel}</html>`, {
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8" }
      })
    );

    const error = await rejectionOf(client.getInfo());
    expect(error.code).toBe("PROTOCOL");
    expect(error.message).toMatch(/non-JSON/i);
    expect(error.message).not.toContain(sentinel);
  });

  it("rejects malformed JSON without exposing its contents", async () => {
    const sentinel = "MALFORMED_SENTINEL_SECRET";
    const { client } = makeClient(async () =>
      new Response(`{"version":"2.6.7","hostname":"${sentinel}"`, {
        status: 200,
        headers: { "content-type": "application/json" }
      })
    );

    const error = await rejectionOf(client.getInfo());
    expect(error.code).toBe("PROTOCOL");
    expect(error.message).toMatch(/invalid JSON/i);
    expect(error.message).not.toContain(sentinel);
  });

  it("validates ServerInfo strictly at runtime", async () => {
    const fixture = loadFixture<Record<string, unknown>>("responses/server-info.json");
    for (const invalid of [
      { ...fixture, version: undefined },
      { ...fixture, pid: "not-a-number" },
      { ...fixture, urls: "not-an-array" },
      { ...fixture, paths: {} },
      { ...fixture, unexpected: "field" }
    ]) {
      const { client } = makeClient(async () => jsonResponse(invalid));
      const error = await rejectionOf(client.getInfo());
      expect(error.code).toBe("PROTOCOL");
      expect(error.message).toMatch(/contract/i);
    }
  });

  it("rejects unsupported OpenCode versions including v1 and arbitrary future v2 versions", async () => {
    const fixture = loadFixture<Record<string, unknown>>("responses/server-info.json");
    for (const version of ["1.0.0", "2.6.6", "2.6.8", "2.7.0", "3.0.0"]) {
      const { client } = makeClient(async () => jsonResponse({ ...fixture, version }));
      const error = await rejectionOf(client.getInfo());
      expect(error.code, version).toBe("UNSUPPORTED");
      expect(error.retryable).toBe(false);
      expect(error.message).toContain("2.6.7");
    }
  });

  it("keeps the request deadline active until the complete response body is read", async () => {
    const target = await withHttpServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.write('{"version":');
      setTimeout(() => {
        if (!res.writableEnded) res.end('"2.6.7"}');
      }, 400);
    });
    try {
      const client = new OpencodeClient({
        baseUrl: target.url,
        username: "u",
        password: "p",
        timeoutMs: 80,
        maxResponseBytes: 1024
      }) as unknown as TestClient;
      const timedOut = await rejectionOf(client.getInfo());
      expect(timedOut.code).toBe("TIMEOUT_OR_UNKNOWN");
      expect(timedOut.retryable).toBe(true);
      expect(timedOut.message).toMatch(/timed out/i);
    } finally {
      await target.close();
    }
  });

  it("rejects an oversized backend response while streaming", async () => {
    let chunksWritten = 0;
    const target = await withHttpServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      const chunk = Buffer.alloc(4 * 1024, "x");
      const send = (): void => {
        if (res.destroyed) return;
        if (chunksWritten >= 256) {
          res.end();
          return;
        }
        chunksWritten += 1;
        res.write(chunk);
        setTimeout(send, 1);
      };
      send();
    });
    try {
      const client = new OpencodeClient({
        baseUrl: target.url,
        username: "u",
        password: "p",
        timeoutMs: 5_000,
        maxResponseBytes: 8 * 1024
      }) as unknown as TestClient;
      const error = await rejectionOf(client.getInfo());
      expect(error.code).toBe("PROTOCOL");
      expect(error.retryable).toBe(false);
      expect(error.message).toMatch(/size limit/i);
      expect(chunksWritten).toBeLessThan(256);
    } finally {
      await target.close();
    }
  });

  it("applies separate bounded limits to model/agent catalogs while keeping the global response limit", async () => {
    const baseModel = {
      id: "catalog-model",
      modelID: "catalog-model",
      providerID: "catalog-provider",
      type: "chat",
      family: "catalog",
      name: "Catalog Model",
      package: "catalog-package",
      capabilities: { tools: true, input: ["text"], output: ["text"] },
      variants: [{ id: "low" }],
      time: { released: 1700000000000 },
      cost: [],
      status: "active",
      enabled: true,
      limit: { context: 100000, output: 10000 }
    };
    const baseAgent = {
      id: "catalog-agent",
      name: "Catalog Agent",
      request: {},
      mode: "primary",
      hidden: false,
      permissions: [{ action: "*", resource: "*", effect: "allow" }]
    };
    const envelope = (directory: string, data: unknown[]) => ({
      location: { directory },
      data
    });
    type CatalogClient = TestClient & {
      listModels: (directory: string) => Promise<unknown[]>;
      listAgents: (directory: string) => Promise<unknown[]>;
      listSessions: (options: { directory: string }) => Promise<unknown>;
    };
    const directory = "/workspace/example-project";

    const validLargeModel = makeClient(async () =>
      jsonResponse(
        envelope(directory, [{ ...baseModel, package: "P".repeat(180 * 1024) }])
      )
    );
    await expect(
      (validLargeModel.client as unknown as CatalogClient).listModels(directory)
    ).resolves.toHaveLength(1);

    const oversizedModel = makeClient(async () =>
      jsonResponse(
        envelope(directory, [
          { ...baseModel, package: "P".repeat(1024 * 1024 + 1024) }
        ])
      )
    );
    const modelError = await rejectionOf(
      (oversizedModel.client as unknown as CatalogClient).listModels(directory)
    );
    expect(modelError.code).toBe("PROTOCOL");
    expect(modelError.message).toMatch(/size limit/i);

    const validLargeAgent = makeClient(async () =>
      jsonResponse(
        envelope(directory, [{ ...baseAgent, system: "S".repeat(180 * 1024) }])
      )
    );
    await expect(
      (validLargeAgent.client as unknown as CatalogClient).listAgents(directory)
    ).resolves.toHaveLength(1);

    const oversizedAgent = makeClient(async () =>
      jsonResponse(
        envelope(directory, [{ ...baseAgent, system: "S".repeat(300 * 1024) }])
      )
    );
    const agentError = await rejectionOf(
      (oversizedAgent.client as unknown as CatalogClient).listAgents(directory)
    );
    expect(agentError.code).toBe("PROTOCOL");
    expect(agentError.message).toMatch(/size limit/i);

    const session = loadFixture<{ data: Record<string, unknown> }>(
      "responses/session.json"
    ).data;
    const oversizedSession = makeClient(async () =>
      jsonResponse({
        data: [{ ...session, title: "T".repeat(140 * 1024) }],
        cursor: { previous: null, next: null }
      })
    );
    const globalError = await rejectionOf(
      (oversizedSession.client as unknown as CatalogClient).listSessions({ directory })
    );
    expect(globalError.code).toBe("PROTOCOL");
    expect(globalError.message).toMatch(/size limit/i);

    const invalidModel = makeClient(async () =>
      jsonResponse(
        envelope(directory, [{ ...baseModel, unexpected: "FIELD_SENTINEL" }])
      )
    );
    const invalidError = await rejectionOf(
      (invalidModel.client as unknown as CatalogClient).listModels(directory)
    );
    expect(invalidError.code).toBe("PROTOCOL");
    expect(invalidError.message).not.toContain("FIELD_SENTINEL");
  });

  it("allows a finite history-only response cap above the unchanged global cap", async () => {
    type HistoryClient = TestClient & {
      listMessages: (
        sessionId: string,
        options?: { limit?: number; order?: "asc" | "desc"; type?: string }
      ) => Promise<{ messages: unknown[] }>;
    };
    const messages = loadFixture<{ data: Array<Record<string, unknown>> }>(
      "responses/message-list.json"
    ).data;
    const assistant = messages.find((message) => message.type === "assistant")!;
    const envelope = (textLength: number) => ({
      data: [
        {
          ...assistant,
          content: [{ type: "text", text: "H".repeat(textLength) }]
        }
      ],
      cursor: { previous: null, next: null }
    });

    const validHistory = makeClient(async () =>
      jsonResponse(envelope(300 * 1024))
    );
    await expect(
      (validHistory.client as unknown as HistoryClient).listMessages("ses_fixture", {
        limit: 1,
        order: "desc"
      })
    ).resolves.toMatchObject({ messages: [{ type: "assistant" }] });

    const oversizedHistory = makeClient(async () =>
      jsonResponse(envelope(520 * 1024))
    );
    const error = await rejectionOf(
      (oversizedHistory.client as unknown as HistoryClient).listMessages(
        "ses_fixture",
        { limit: 1, order: "desc" }
      )
    );
    expect(error.code).toBe("PROTOCOL");
    expect(error.message).toMatch(/size limit/i);
  });

  it("implements exact OpenCode v2.6.7 session list/create/get routes and schemas", async () => {
    const session = loadFixture<{ data: Record<string, unknown> }>("responses/session.json").data;
    const listFixture = loadFixture<{
      data: Array<Record<string, unknown>>;
      cursor: { previous: string | null; next: string | null };
    }>("responses/session-list.json");
    const switchEvent = {
      id: "msg_switch_1",
      type: "location-switched",
      time: { created: 1700000000000 },
      location: { directory: "/workspace/example-project" },
      previous: { location: { directory: "/workspace/example-project" } }
    };
    const calls: Array<{ url: URL; init: RequestInit }> = [];
    const fetchWithFixtures: typeof fetch = async (input, init = {}) => {
      calls.push({ url: new URL(String(input)), init });
      const url = new URL(String(input));
      if (url.pathname === "/api/session" && (init.method ?? "GET").toUpperCase() === "POST") {
        return jsonResponse({ data: session });
      }
      if (url.pathname === "/api/session/ses_fixture_created/message") {
        return jsonResponse({ data: [switchEvent], cursor: { previous: null, next: null } });
      }
      if (url.pathname === "/api/session/ses_fixture_created") {
        return jsonResponse({ data: session });
      }
      if (url.pathname === "/api/session") {
        return jsonResponse(
          url.searchParams.has("cursor")
            ? { data: [session], cursor: { previous: null, next: null } }
            : listFixture
        );
      }
      return jsonResponse({});
    };
    const sessionClient = new OpencodeClient({
      baseUrl: "http://127.0.0.1:4096/",
      username: "u",
      password: "p",
      fetchImpl: fetchWithFixtures
    }) as unknown as SessionClient;

    const list = await sessionClient.listSessions({
      directory: "/workspace/example-project",
      limit: 50,
      search: "fixture"
    });
    expect(list.sessions).toHaveLength(1);
    expect(list.cursor).toEqual({ previous: null, next: "cursor_fixture_next" });
    const listUrl = calls[0]!.url;
    expect(listUrl.pathname).toBe("/api/session");
    expect((calls[0]!.init.method ?? "GET").toUpperCase()).toBe("GET");
    expect(listUrl.searchParams.get("directory")).toBe("/workspace/example-project");
    expect(listUrl.searchParams.get("limit")).toBe("50");
    expect(listUrl.searchParams.get("search")).toBe("fixture");
    expect(listUrl.searchParams.has("cursor")).toBe(false);

    const created = await sessionClient.createSession({
      id: "ses_fixture_created",
      title: "Fixture session",
      location: { directory: "/workspace/example-project" },
      metadata: { fixture: true }
    });
    expect(created.id).toBe("ses_fixture_created");
    const createCall = calls[1]!;
    expect(createCall.url.pathname).toBe("/api/session");
    expect((createCall.init.method ?? "").toUpperCase()).toBe("POST");
    expect(JSON.parse(String(createCall.init.body))).toEqual({
      id: "ses_fixture_created",
      title: "Fixture session",
      location: { directory: "/workspace/example-project" },
      metadata: { fixture: true }
    });

    const fetched = await sessionClient.getSession("ses_fixture_created");
    expect(fetched.id).toBe("ses_fixture_created");
    expect(calls[2]!.url.pathname).toBe("/api/session/ses_fixture_created");

    const switched = await sessionClient.listLocationSwitchedEvents("ses_fixture_created");
    expect(switched.events).toHaveLength(1);
    expect(switched.events[0]?.type).toBe("location-switched");
    const messageUrl = calls[3]!.url;
    expect(messageUrl.pathname).toBe("/api/session/ses_fixture_created/message");
    expect(messageUrl.searchParams.get("type")).toBe("location-switched");
    expect(messageUrl.searchParams.get("limit")).toBe("50");
  });

  it("updates native session permissions only through the explicit PATCH contract", async () => {
    const calls: Array<{ url: URL; init: RequestInit }> = [];
    const fetchWithPatch: typeof fetch = async (input, init = {}) => {
      calls.push({ url: new URL(String(input)), init });
      return new Response(null, { status: 204 });
    };
    const client = new OpencodeClient({
      baseUrl: "http://127.0.0.1:4096/",
      username: "u",
      password: "p",
      fetchImpl: fetchWithPatch
    }) as unknown as TestClient & {
      updateSessionPermissions: (
        sessionId: string,
        permissions: unknown[]
      ) => Promise<void>;
    };
    await client.updateSessionPermissions("ses_fixture_created", []);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url.pathname).toBe("/api/session/ses_fixture_created");
    expect((calls[0]!.init.method ?? "").toUpperCase()).toBe("PATCH");
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ permissions: [] });
  });

  it("validates session response envelopes and raw upstream payloads strictly", async () => {
    const session = loadFixture<{ data: Record<string, unknown> }>("responses/session.json").data;
    const listFixture = loadFixture<Record<string, unknown>>("responses/session-list.json");
    const invalidCases: Array<{
      label: string;
      response: unknown;
      call: (client: SessionClient) => Promise<unknown>;
    }> = [
      {
        label: "list envelope extra key",
        response: { ...listFixture, unexpected: "FIELD_SENTINEL" },
        call: (client) => client.listSessions({ directory: "/workspace/example-project", limit: 50 })
      },
      {
        label: "list item missing location",
        response: {
          data: [{ ...session, location: undefined }],
          cursor: { previous: null, next: null }
        },
        call: (client) => client.listSessions({ directory: "/workspace/example-project", limit: 50 })
      },
      {
        label: "session item extra key",
        response: { data: { ...session, extra: "FIELD_SENTINEL" } },
        call: (client) => client.getSession("ses_fixture_created")
      },
      {
        label: "get envelope extra key",
        response: { data: session, extra: "FIELD_SENTINEL" },
        call: (client) => client.getSession("ses_fixture_created")
      },
      {
        label: "location-switch envelope extra key",
        response: {
          data: [
            {
              id: "msg_switch_1",
              type: "location-switched",
              time: { created: 1 },
              location: { directory: "/workspace/example-project" },
              previous: null
            }
          ],
          cursor: { previous: null, next: null },
          extra: "FIELD_SENTINEL"
        },
        call: (client) => client.listLocationSwitchedEvents("ses_fixture_created")
      }
    ];
    for (const testCase of invalidCases) {
      const { client } = makeClient(async () => jsonResponse(testCase.response));
      const error = await rejectionOf(testCase.call(client as unknown as SessionClient));
      expect(error.code, testCase.label).toBe("PROTOCOL");
      expect(error.message, testCase.label).not.toContain("FIELD_SENTINEL");
    }

    const { client } = makeClient(async () =>
      jsonResponse({
        data: [
          {
            id: "msg_switch_1",
            type: "location-switched",
            time: { created: 1 },
            location: { directory: "/workspace/example-project" },
            previous: null
          }
        ],
        cursor: { previous: null, next: null }
      })
    );
    const switched = await (client as unknown as SessionClient).listLocationSwitchedEvents(
      "ses_fixture_created"
    );
    expect(switched.events[0]?.previous).toBeNull();
  });

  it("reports an unavailable backend safely and recovers on a later request", async () => {
    const fixture = loadFixture<Record<string, unknown>>("responses/server-info.json");
    let calls = 0;
    const { client } = makeClient(async () => {
      calls += 1;
      if (calls === 1) {
        throw new TypeError("connect ECONNREFUSED fixture-backend-password SENTINEL");
      }
      return jsonResponse(fixture);
    });

    const unavailable = await rejectionOf(client.getInfo());
    expect(unavailable.code).toBe("UPSTREAM_UNAVAILABLE");
    expect(unavailable.retryable).toBe(true);
    expect(unavailable.message).toMatch(/unavailable/i);
    expect(unavailable.message).not.toContain("fixture-backend-password");
    expect(unavailable.message).not.toContain("SENTINEL");
    expect(unavailable.message).not.toContain("ECONNREFUSED");

    const recovered = await client.getInfo();
    expect(recovered.version).toBe("2.6.7");
    expect(calls).toBe(2);
  });
});
