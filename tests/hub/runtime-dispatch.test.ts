import { afterEach, describe, expect, it } from "vitest";
import {
  startHubForTest,
  callTool,
  connectHubMcp,
  expectSuccess,
  expectToolError,
  HUB_TEST_TOKEN,
  makeRuntimeHubConfig,
  type McpConnection,
  type RunningHub
} from "./helpers.js";
import {
  jsonRpcError,
  jsonRpcSuccess,
  startFakeNode,
  toolErrorBody,
  toolSuccessBody,
  VALID_INITIALIZE_RESULT
} from "./fake-node.js";
import { HubRuntime, type HubRuntimeOptions } from "../../src/hub/runtime.js";
import type { HubConfig, HubNodeConfig } from "../../src/hub/config.js";
import {
  DEFAULT_HUB_INSTRUCTIONS_PATH,
  loadInstructions
} from "../../src/mcp/instructions.js";
import { createTokenBucketRateLimiter } from "../../src/server/rate-limit.js";
import {
  freePort,
  initializeBody,
  rawHttpRequest
} from "../stage1/helpers.js";

type FakeNode = Awaited<ReturnType<typeof startFakeNode>>;

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

const NODE_A_TOKEN = "dispatch-node-a-0123456789abcdef0123456789abcdef";
const NODE_B_TOKEN = "dispatch-node-b-0123456789abcdef0123456789abcdef";

function defaultListSessionsResult(projectId: string): Record<string, unknown> {
  return {
    projectId,
    sessions: [],
    limit: 20,
    returned: 0,
    hasMore: false,
    nextCursor: null,
    previousCursor: null
  };
}

async function setupFakeHub(options: {
  nodeAToolCall?: NonNullable<Parameters<typeof startFakeNode>[0]["toolCall"]>;
  nodeBToolCall?: NonNullable<Parameters<typeof startFakeNode>[0]["toolCall"]>;
  nodeAInitialize?: NonNullable<Parameters<typeof startFakeNode>[0]["initialize"]>;
  nodeBInitialize?: NonNullable<Parameters<typeof startFakeNode>[0]["initialize"]>;
  hubOptions?: HubRuntimeOptions;
} = {}): Promise<{
  runtimeHub: RunningHub;
  connection: McpConnection;
  fakeA: FakeNode;
  fakeB: FakeNode;
  nodeAProject: string;
  nodeBProject: string;
}> {
  const fakeA = await startFakeNode({
    token: NODE_A_TOKEN,
    initialize: options.nodeAInitialize,
    toolCall:
      options.nodeAToolCall ??
      ((body) => {
        const params = (body.params ?? {}) as {
          name?: string;
          arguments?: Record<string, unknown>;
        };
        if (params.name === "opencode_list_sessions") {
          return {
            body: jsonRpcSuccess(
              body.id,
              toolSuccessBody(
                defaultListSessionsResult(String(params.arguments?.projectId))
              )
            )
          };
        }
        return { body: jsonRpcSuccess(body.id, toolSuccessBody({ ok: true })) };
      })
  });
  cleanups.push(() => fakeA.close());
  const fakeB = await startFakeNode({
    token: NODE_B_TOKEN,
    initialize: options.nodeBInitialize,
    toolCall:
      options.nodeBToolCall ??
      ((body) => {
        const params = (body.params ?? {}) as {
          name?: string;
          arguments?: Record<string, unknown>;
        };
        if (params.name === "opencode_list_sessions") {
          return {
            body: jsonRpcSuccess(
              body.id,
              toolSuccessBody(
                defaultListSessionsResult(String(params.arguments?.projectId))
              )
            )
          };
        }
        return { body: jsonRpcSuccess(body.id, toolSuccessBody({ ok: true })) };
      })
  });
  cleanups.push(() => fakeB.close());
  const config = await makeRuntimeHubConfig({
    nodes: [
      {
        nodeId: "node-a",
        name: "Node A",
        endpoint: fakeA.url,
        token: NODE_A_TOKEN,
        projects: [{ projectId: "project-alpha", name: "Alpha" }]
      },
      {
        nodeId: "node-b",
        name: "Node B",
        endpoint: fakeB.url,
        token: NODE_B_TOKEN,
        projects: [{ projectId: "project-beta", name: "Beta" }]
      }
    ]
  });
  const runtimeHub = await startHubForTest(config, options.hubOptions);
  cleanups.push(() => runtimeHub.close());
  const connection = await connectHubMcp(runtimeHub.port);
  cleanups.push(() => connection.close());
  return {
    runtimeHub,
    connection,
    fakeA,
    fakeB,
    nodeAProject: "project-alpha",
    nodeBProject: "project-beta"
  };
}

function toolsCallRequests(fake: FakeNode): number {
  return fake.requests.filter(
    (request) =>
      (request.body as { method?: string } | undefined)?.method === "tools/call"
  ).length;
}

function allRequests(fake: FakeNode): number {
  return fake.requests.length;
}

describe("Hub dispatch routing, binding and failure isolation", () => {
  it("rejects unknown project IDs before network dispatch and never falls back from the routed node", async () => {
    const f = await setupFakeHub({
      nodeAToolCall: (body) => ({
        body: jsonRpcSuccess(
          body.id,
          toolErrorBody("SCOPE", "Unknown or disallowed projectId", false)
        )
      })
    });

    expectToolError(
      await callTool(f.connection, "opencode_list_sessions", {
        projectId: "not-configured"
      }),
      "SCOPE"
    );
    expect(allRequests(f.fakeA)).toBe(0);
    expect(allRequests(f.fakeB)).toBe(0);

    const routedError = expectToolError(
      await callTool(f.connection, "opencode_list_sessions", {
        projectId: f.nodeAProject
      }),
      "SCOPE"
    );
    expect(routedError.message).toContain("Unknown or disallowed projectId");
    expect(toolsCallRequests(f.fakeA)).toBe(1);
    expect(allRequests(f.fakeB)).toBe(0);
    const initBody = f.fakeA.requests[0]?.body as {
      method: string;
      params?: Record<string, unknown>;
    };
    expect(initBody.method).toBe("initialize");
    expect((initBody.params?.clientInfo as Record<string, unknown>).name).toBe(
      "opencode-mcp-hub"
    );
  });

  it("preserves original validated arguments, native IDs and requestId unchanged across nodes", async () => {
    const seen: Array<Record<string, unknown>> = [];
    const f = await setupFakeHub({
      nodeAToolCall: (body) => {
        const params = (body.params ?? {}) as {
          name?: string;
          arguments?: Record<string, unknown>;
        };
        seen.push({ ...(params.arguments ?? {}) });
        return {
          body: jsonRpcSuccess(
            body.id,
            toolSuccessBody({
              projectId: "project-alpha",
              requestId: "req-fixed-1",
              session: {
                sessionId: "ses_shared_native",
                projectId: "project-alpha",
                title: "Created",
                agent: null,
                model: null,
                archived: false,
                time: { created: 1, updated: 1, archived: null }
              }
            })
          )
        };
      }
    });
    const args = {
      projectId: "project-alpha",
      title: "Title untouched",
      requestId: "req-fixed-1",
      agent: "plan"
    };
    const result = expectSuccess(
      await callTool(f.connection, "opencode_create_session", args)
    );
    expect(result.requestId).toBe("req-fixed-1");
    expect(seen).toEqual([args]);
    expect(toolsCallRequests(f.fakeB)).toBe(0);
    // MCP input validation strips unrelated keys; sending the same request later
    // still passes the same original requestId unchanged and does not alter it.
    const repeated = expectSuccess(
      await callTool(f.connection, "opencode_create_session", args)
    );
    expect(repeated.requestId).toBe("req-fixed-1");
    expect(toolsCallRequests(f.fakeA)).toBe(2);
  });

  it("fails closed on mismatched project/session/request bindings and unknown DTO fields", async () => {
    const cases: Array<{
      name: string;
      tool: string;
      args: Record<string, unknown>;
      result: unknown;
      codes: string[];
    }> = [
      {
        name: "read wrong projectId",
        tool: "opencode_list_sessions",
        args: { projectId: "project-alpha" },
        result: defaultListSessionsResult("project-beta"),
        codes: ["PROTOCOL"]
      },
      {
        name: "read nested wrong projectId",
        tool: "opencode_list_sessions",
        args: { projectId: "project-alpha" },
        result: {
          ...defaultListSessionsResult("project-alpha"),
          sessions: [
            {
              sessionId: "ses_one",
              projectId: "project-beta",
              title: null,
              agent: null,
              model: null,
              archived: false,
              time: { created: 1, updated: 1, archived: null }
            }
          ],
          returned: 1
        },
        codes: ["PROTOCOL"]
      },
      {
        name: "get session wrong sessionId",
        tool: "opencode_get_session",
        args: { projectId: "project-alpha", sessionId: "ses_requested" },
        result: {
          projectId: "project-alpha",
          session: {
            sessionId: "ses_other",
            projectId: "project-alpha",
            title: null,
            agent: null,
            model: null,
            archived: false,
            time: { created: 1, updated: 1, archived: null }
          }
        },
        codes: ["PROTOCOL"]
      },
      {
        name: "create wrong requestId",
        tool: "opencode_create_session",
        args: { projectId: "project-alpha", title: "T", requestId: "req-original" },
        result: {
          projectId: "project-alpha",
          requestId: "req-different",
          session: {
            sessionId: "ses_one",
            projectId: "project-alpha",
            title: "T",
            agent: null,
            model: null,
            archived: false,
            time: { created: 1, updated: 1, archived: null }
          }
        },
        codes: ["TIMEOUT_OR_UNKNOWN"]
      },
      {
        name: "read unknown field",
        tool: "opencode_list_sessions",
        args: { projectId: "project-alpha" },
        result: { ...defaultListSessionsResult("project-alpha"), extra: "raw" },
        codes: ["PROTOCOL"]
      },
      {
        name: "write unknown field after possible dispatch",
        tool: "opencode_create_session",
        args: { projectId: "project-alpha", title: "T", requestId: "req-one" },
        result: {
          projectId: "project-alpha",
          requestId: "req-one",
          session: {
            sessionId: "ses_one",
            projectId: "project-alpha",
            title: "T",
            agent: null,
            model: null,
            archived: false,
            time: { created: 1, updated: 1, archived: null }
          },
          metadata: "extra"
        },
        codes: ["TIMEOUT_OR_UNKNOWN"]
      }
    ];
    for (const testCase of cases) {
      const f = await setupFakeHub({
        nodeAToolCall: (body) => ({
          body: jsonRpcSuccess(body.id, toolSuccessBody(testCase.result))
        })
      });
      const error = expectToolError(
        await callTool(f.connection, testCase.tool, testCase.args),
        testCase.codes
      );
      expect(error.message, testCase.name).not.toContain("raw");
      expect(toolsCallRequests(f.fakeA), testCase.name).toBe(1);
      expect(toolsCallRequests(f.fakeB), testCase.name).toBe(0);
    }
  });

  it("rejects secret-bearing or malformed node envelopes without echoing secrets or endpoints", async () => {
    const cases: Array<{
      name: string;
      tool: string;
      args: Record<string, unknown>;
      toolCall: NonNullable<Parameters<typeof startFakeNode>[0]["toolCall"]>;
      codes: string[];
    }> = [
      {
        name: "secret in success",
        tool: "opencode_read_file",
        args: { projectId: "project-alpha", path: "docs/readme.txt" },
        toolCall: (body) => ({
          body: jsonRpcSuccess(
            body.id,
            toolSuccessBody({
              projectId: "project-alpha",
              path: "docs/readme.txt",
              encoding: "utf8",
              text: `leak ${NODE_A_TOKEN}`,
              offsetBytes: 0,
              nextOffsetBytes: null,
              returnedBytes: 1,
              totalBytes: 1,
              truncated: false,
              redacted: false,
              limitation: null
            })
          )
        }),
        codes: ["PROTOCOL"]
      },
      {
        name: "secret in write result",
        tool: "opencode_create_session",
        args: { projectId: "project-alpha", title: "T", requestId: "req-secret" },
        toolCall: (body) => ({
          body: jsonRpcSuccess(
            body.id,
            toolSuccessBody({
              projectId: "project-alpha",
              requestId: "req-secret",
              session: {
                sessionId: "ses_one",
                projectId: "project-alpha",
                title: `leak ${NODE_A_TOKEN}`,
                agent: null,
                model: null,
                archived: false,
                time: { created: 1, updated: 1, archived: null }
              }
            })
          )
        }),
        codes: ["TIMEOUT_OR_UNKNOWN"]
      },
      {
        name: "endpoint in error message",
        tool: "opencode_read_file",
        args: { projectId: "project-alpha", path: "docs/readme.txt" },
        toolCall: () => {
          throw new Error("replaced per fixture");
        },
        codes: ["PROTOCOL"]
      },
      {
        name: "malformed error envelope",
        tool: "opencode_read_file",
        args: { projectId: "project-alpha", path: "docs/readme.txt" },
        toolCall: (body) => ({
          body: jsonRpcSuccess(body.id, {
            isError: true,
            structuredContent: { ok: false, error: { code: "SCOPE" } },
            content: [
              {
                type: "text",
                text: JSON.stringify({ ok: false, error: { code: "SCOPE" } })
              }
            ]
          })
        }),
        codes: ["PROTOCOL"]
      },
      {
        name: "malformed write response",
        tool: "opencode_create_session",
        args: { projectId: "project-alpha", title: "T", requestId: "req-malformed" },
        toolCall: (body) => ({
          body: jsonRpcSuccess(body.id, {
            isError: false,
            structuredContent: { projectId: "project-alpha", nope: true },
            content: [
              {
                type: "text",
                text: JSON.stringify({ projectId: "project-alpha", nope: true })
              }
            ]
          })
        }),
        codes: ["TIMEOUT_OR_UNKNOWN"]
      },
      {
        name: "JSON-RPC error after dispatch",
        tool: "opencode_read_file",
        args: { projectId: "project-alpha", path: "docs/readme.txt" },
        toolCall: (body) => ({
          body: jsonRpcError(body.id, -32000, `raw ${NODE_A_TOKEN}`)
        }),
        codes: ["PROTOCOL"]
      }
    ];
    // Placeholder is replaced per fixture below.
    for (const testCase of cases) {
      const f = await setupFakeHub({
        nodeAToolCall: (body) => {
          if (testCase.name === "endpoint in error message") {
            return {
              body: jsonRpcSuccess(
                body.id,
                toolErrorBody("UNKNOWN", `failure at ${f.fakeA.url}`, false)
              )
            };
          }
          return testCase.toolCall(body);
        }
      });
      const error = expectToolError(
        await callTool(f.connection, testCase.tool, testCase.args),
        testCase.codes
      );
      expect(JSON.stringify(error), testCase.name).not.toContain(NODE_A_TOKEN);
      expect(JSON.stringify(error), testCase.name).not.toContain(f.fakeA.url);
      expect(toolsCallRequests(f.fakeA), testCase.name).toBe(1);
      expect(toolsCallRequests(f.fakeB), testCase.name).toBe(0);
    }
  });

  it("maps preflight auth/incompatibility/unavailable and post-dispatch timeouts without automatic replay", async () => {
    const incompatible = await setupFakeHub({
      nodeAInitialize: (body) => ({
        body: jsonRpcSuccess(body.id, {
          ...VALID_INITIALIZE_RESULT,
          serverInfo: { name: "other", version: "0.1.0" }
        })
      })
    });
    expectToolError(
      await callTool(incompatible.connection, "opencode_list_sessions", {
        projectId: "project-alpha"
      }),
      "UNSUPPORTED"
    );
    expect(toolsCallRequests(incompatible.fakeA)).toBe(0);
    expect(toolsCallRequests(incompatible.fakeB)).toBe(0);

    const authFake = await startFakeNode({ token: "real-token-0123456789abcdef0123456789abcdef" });
    cleanups.push(() => authFake.close());
    const authConfig = await makeRuntimeHubConfig({
      nodes: [
        {
          nodeId: "auth-node",
          name: "Auth Node",
          endpoint: authFake.url,
          token: "wrong-token-0123456789abcdef0123456789abcdef",
          projects: [{ projectId: "project-alpha", name: "Alpha" }]
        }
      ]
    });
    const authHub = await startHubForTest(authConfig);
    cleanups.push(() => authHub.close());
    const authConnection = await connectHubMcp(authHub.port);
    cleanups.push(() => authConnection.close());
    const authError = expectToolError(
      await callTool(authConnection, "opencode_list_sessions", {
        projectId: "project-alpha"
      }),
      "UPSTREAM_UNAVAILABLE"
    );
    expect(authError.retryable).toBe(false);
    expect(authError.message).toMatch(/authentication/i);
    expect(allRequests(authFake)).toBe(1);

    const slow = await setupFakeHub({
      nodeAToolCall: (body) => ({
        body: jsonRpcSuccess(body.id, toolSuccessBody({ ok: true })),
        delayMs: 400
      }),
      hubOptions: { operationDeadlineMs: 180 }
    });
    const writeError = expectToolError(
      await callTool(slow.connection, "opencode_create_session", {
        projectId: "project-alpha",
        title: "Slow",
        requestId: "req-slow-write"
      }),
      "TIMEOUT_OR_UNKNOWN"
    );
    expect(writeError.message).toMatch(/same projectId and requestId|unknown/i);
    expect(toolsCallRequests(slow.fakeA)).toBe(1);
    expect(toolsCallRequests(slow.fakeB)).toBe(0);

    const readError = expectToolError(
      await callTool(slow.connection, "opencode_list_sessions", {
        projectId: "project-alpha"
      }),
      "UPSTREAM_UNAVAILABLE"
    );
    expect(readError.retryable).toBe(true);
    expect(toolsCallRequests(slow.fakeA)).toBe(2);
  });

  it("caps per-node concurrency immediately without blocking a healthy other node", async () => {
    const slow = await setupFakeHub({
      nodeAToolCall: (body) => ({
        body: jsonRpcSuccess(
          body.id,
          toolSuccessBody(defaultListSessionsResult("project-alpha"))
        ),
        delayMs: 250
      }),
      hubOptions: { perNodeConcurrency: 2 }
    });
    const callRaw = async (index: number, projectId: string) => {
      const response = await fetch(
        `http://127.0.0.1:${slow.runtimeHub.port}/mcp`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${HUB_TEST_TOKEN}`,
            "content-type": "application/json",
            accept: "application/json, text/event-stream"
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 100 + index,
            method: "tools/call",
            params: {
              name: "opencode_list_sessions",
              arguments: { projectId }
            }
          })
        }
      );
      const parsed = (await response.json()) as {
        result?: {
          isError?: boolean;
          structuredContent?: { ok?: boolean; error?: { code?: string } };
        };
      };
      return parsed.result;
    };
    const alphaCalls = Array.from({ length: 5 }, (_, index) =>
      callRaw(index, "project-alpha")
    );
    await new Promise((resolve) => setTimeout(resolve, 40));
    const betaResult = await callRaw(99, "project-beta");
    expect(betaResult?.isError).not.toBe(true);
    const alphaResults = await Promise.all(alphaCalls);
    const busyCount = alphaResults.filter(
      (result) => result?.structuredContent?.error?.code === "BUSY"
    ).length;
    expect(busyCount).toBeGreaterThanOrEqual(1);
    const successCount = alphaResults.filter(
      (result) => result?.isError !== true
    ).length;
    expect(successCount).toBeLessThanOrEqual(2);
    expect(toolsCallRequests(slow.fakeB)).toBe(1);
  });

  it("rejects unregistered tools locally, enforces the full 256 KiB result envelope and never replays oversized results", async () => {
    const f = await setupFakeHub();
    const unknownResponse = await fetch(
      `http://127.0.0.1:${f.runtimeHub.port}/mcp`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${HUB_TEST_TOKEN}`,
          "content-type": "application/json",
          accept: "application/json, text/event-stream"
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 900,
          method: "tools/call",
          params: { name: "arbitrary_proxy", arguments: { url: "http://example.com" } }
        })
      }
    );
    const unknownBody = (await unknownResponse.json()) as {
      result?: { isError?: boolean; content?: Array<{ text?: string }> };
    };
    expect(unknownBody.result?.isError).toBe(true);
    expect(unknownBody.result?.content?.[0]?.text).toMatch(/not found/i);
    expect(allRequests(f.fakeA)).toBe(0);

    const sessions = Array.from({ length: 35 }, (_, index) => ({
      sessionId: `ses_large_${index}`,
      projectId: "project-alpha",
      title: `${index}-${"T".repeat(4000)}`,
      agent: null,
      model: null,
      archived: false,
      time: { created: index, updated: index, archived: null }
    }));
    const large = await setupFakeHub({
      nodeAToolCall: (body) => ({
        body: jsonRpcSuccess(
          body.id,
          toolSuccessBody({
            projectId: "project-alpha",
            sessions,
            limit: 50,
            returned: sessions.length,
            hasMore: false,
            nextCursor: null,
            previousCursor: null
          })
        )
      })
    });
    const error = expectToolError(
      await callTool(large.connection, "opencode_list_sessions", {
        projectId: "project-alpha",
        limit: 50
      }),
      "PROTOCOL"
    );
    expect(error.message).toMatch(/result exceeds|serialized size/i);
    expect(toolsCallRequests(large.fakeA)).toBe(1);
    expect(toolsCallRequests(large.fakeB)).toBe(0);
  });

  it("maps node busy/timeouts safely and re-verifies the contract after a node error", async () => {
    const busy = await setupFakeHub({
      nodeAToolCall: (body) => ({
        status: 429,
        body: jsonRpcError(body.id, -32000, "node rate limit raw secret")
      })
    });
    const busyError = expectToolError(
      await callTool(busy.connection, "opencode_list_sessions", {
        projectId: "project-alpha"
      }),
      "BUSY"
    );
    expect(busyError.retryable).toBe(true);
    expect(JSON.stringify(busyError)).not.toContain("raw secret");
    expect(toolsCallRequests(busy.fakeA)).toBe(1);
    expect(toolsCallRequests(busy.fakeB)).toBe(0);

    const slowPreflight = await setupFakeHub({
      nodeAInitialize: (body) => ({
        body: jsonRpcSuccess(body.id, VALID_INITIALIZE_RESULT),
        delayMs: 400
      }),
      hubOptions: { operationDeadlineMs: 80 }
    });
    const timeoutError = expectToolError(
      await callTool(slowPreflight.connection, "opencode_list_sessions", {
        projectId: "project-alpha"
      }),
      "UPSTREAM_UNAVAILABLE"
    );
    expect(timeoutError.retryable).toBe(true);
    expect(toolsCallRequests(slowPreflight.fakeA)).toBe(0);

    let callCount = 0;
    const reverify = await setupFakeHub({
      nodeAToolCall: (body) => {
        callCount += 1;
        if (callCount === 2) {
          return {
            body: { jsonrpc: "2.0", id: body.id, result: { bad: true } }
          };
        }
        return {
          body: jsonRpcSuccess(
            body.id,
            toolSuccessBody(defaultListSessionsResult("project-alpha"))
          )
        };
      }
    });
    const initializeCount = () =>
      reverify.fakeA.requests.filter(
        (request) =>
          (request.body as { method?: string } | undefined)?.method === "initialize"
      ).length;
    expectSuccess(
      await callTool(reverify.connection, "opencode_list_sessions", {
        projectId: "project-alpha"
      })
    );
    expect(initializeCount()).toBe(1);
    expectToolError(
      await callTool(reverify.connection, "opencode_list_sessions", {
        projectId: "project-alpha"
      }),
      "PROTOCOL"
    );
    expect(initializeCount()).toBe(1);
    expectSuccess(
      await callTool(reverify.connection, "opencode_list_sessions", {
        projectId: "project-alpha"
      })
    );
    expect(initializeCount()).toBe(2);
    expect(toolsCallRequests(reverify.fakeA)).toBe(3);
  });

  it("reuses shared Host/Origin/rate transport limits without contacting nodes", async () => {
    const fake = await startFakeNode({ token: NODE_A_TOKEN });
    cleanups.push(() => fake.close());
    const config = await makeRuntimeHubConfig({
      port: await freePort(),
      nodes: [
        {
          nodeId: "node-a",
          name: "Node A",
          endpoint: fake.url,
          token: NODE_A_TOKEN,
          projects: [{ projectId: "project-alpha", name: "Alpha" }]
        }
      ]
    });
    const hub = await startHubForTest(config, {
      rateLimiter: createTokenBucketRateLimiter({
        burst: 1,
        requestsPerMinute: 1
      })
    });
    cleanups.push(() => hub.close());

    const badHost = await rawHttpRequest(hub.port, {
      path: "/health",
      headers: { host: "evil.example" }
    });
    expect(badHost.status).toBe(403);
    const badOrigin = await rawHttpRequest(hub.port, {
      method: "POST",
      path: "/mcp",
      headers: {
        authorization: `Bearer ${HUB_TEST_TOKEN}`,
        origin: "https://evil.example",
        "content-type": "application/json",
        accept: "application/json, text/event-stream"
      },
      body: initializeBody()
    });
    expect(badOrigin.status).toBe(403);

    const first = await rawHttpRequest(hub.port, {
      method: "GET",
      path: "/mcp",
      headers: { authorization: `Bearer ${HUB_TEST_TOKEN}` }
    });
    expect(first.status).toBe(405);
    const limited = await rawHttpRequest(hub.port, {
      method: "GET",
      path: "/mcp",
      headers: { authorization: `Bearer ${HUB_TEST_TOKEN}` }
    });
    expect(limited.status).toBe(429);
    expect(Number(limited.headers["retry-after"])).toBeGreaterThan(0);
    expect(limited.body).not.toContain(HUB_TEST_TOKEN);
    expect(fake.requests).toHaveLength(0);
  });

  it("blocks all five mutation tools before network dispatch in readOnly staging mode while reads and health work", async () => {
    const healthOk = {
      ok: true,
      gateway: { name: "opencode-mcp-gateway", version: "0.1.0" },
      authMode: "bearer",
      backend: { available: true, compatible: true, version: "2.6.7" },
      capabilities: [],
      verification: { windowsLive: [], ciOnly: [], pending: [] },
      limitations: [],
      projectCount: 1
    };
    const fake = await startFakeNode({
      token: NODE_A_TOKEN,
      toolCall: (body) => {
        const params = (body.params ?? {}) as { name?: string };
        if (params.name === "bridge_health") {
          return { body: jsonRpcSuccess(body.id, toolSuccessBody(healthOk)) };
        }
        if (params.name === "list_projects") {
          return {
            body: jsonRpcSuccess(
              body.id,
              toolSuccessBody({
                projects: [{ id: "project-alpha", name: "Alpha", available: true }]
              })
            )
          };
        }
        if (params.name === "opencode_list_sessions") {
          return {
            body: jsonRpcSuccess(
              body.id,
              toolSuccessBody(defaultListSessionsResult("project-alpha"))
            )
          };
        }
        return { body: jsonRpcSuccess(body.id, toolSuccessBody({ ok: true })) };
      }
    });
    cleanups.push(() => fake.close());
    const config = await makeRuntimeHubConfig({
      readOnly: true,
      nodes: [
        {
          nodeId: "node-a",
          name: "Node A",
          endpoint: fake.url,
          token: NODE_A_TOKEN,
          projects: [{ projectId: "project-alpha", name: "Alpha" }]
        }
      ]
    } as Parameters<typeof makeRuntimeHubConfig>[0]);
    const runtimeHub = await startHubForTest(config);
    cleanups.push(() => runtimeHub.close());
    const connection = await connectHubMcp(runtimeHub.port);
    cleanups.push(() => connection.close());

    const writes: Array<[string, Record<string, unknown>]> = [
      [
        "opencode_create_session",
        { projectId: "project-alpha", title: "T", requestId: "req-ro-create" }
      ],
      [
        "opencode_send_message",
        {
          projectId: "project-alpha",
          sessionId: "ses_ro",
          text: "T",
          requestId: "req-ro-send"
        }
      ],
      [
        "opencode_abort",
        { projectId: "project-alpha", sessionId: "ses_ro" }
      ],
      [
        "opencode_set_model",
        {
          projectId: "project-alpha",
          sessionId: "ses_ro",
          model: { providerID: "fixture-provider", id: "fixture-alt-model" }
        }
      ],
      [
        "opencode_set_agent",
        { projectId: "project-alpha", sessionId: "ses_ro", agent: "plan" }
      ]
    ];
    for (const [tool, args] of writes) {
      const error = expectToolError(
        await callTool(connection, tool, args),
        "UNSUPPORTED"
      );
      expect(error.message, tool).toMatch(/read.?only|readonly|staging/i);
    }
    expect(allRequests(fake)).toBe(0);

    const read = expectSuccess(
      await callTool(connection, "opencode_list_sessions", {
        projectId: "project-alpha"
      })
    );
    expect(read.projectId).toBe("project-alpha");
    const health = expectSuccess(
      await callTool(connection, "bridge_health", {})
    );
    expect(health.readOnly).toBe(true);
    expect(health.mutationToolsEnabled).toBe(false);
    expect(health.status).toBe("ok");
    expect(
      health.capabilities.find(
        (capability: { id: string }) => capability.id === "session_send_message_async"
      )?.available
    ).toBe(false);
  });

  it("scans decoded values and serialized variants for escaped node/Hub tokens in success, error, health and display data", async () => {
    const escapedNodeA = `${"A".repeat(16)}\\${"B".repeat(16)}`;
    const escapedNodeB = `${"C".repeat(16)}"${"D".repeat(16)}`;
    const escapedHub = `${"H".repeat(16)}\\${"I".repeat(16)}"`;
    const tokens = [escapedNodeA, escapedNodeB, escapedHub];
    const escapedForms = (token: string) => [
      token,
      JSON.stringify(token).slice(1, -1)
    ];
    const healthOk = {
      ok: true,
      gateway: { name: "opencode-mcp-gateway", version: "0.1.0" },
      authMode: "bearer",
      backend: { available: true, compatible: true, version: "2.6.7" },
      capabilities: [],
      verification: { windowsLive: [], ciOnly: [], pending: [] },
      limitations: [],
      projectCount: 1
    };
    const makeManualConfig = async (
      fakeAUrl: string,
      fakeBUrl: string,
      nodeAName = "Node A",
      projectAName = "Alpha"
    ): Promise<HubConfig> => ({
      mode: "hub",
      readOnly: false,
      server: {
        host: "127.0.0.1",
        port: await freePort(),
        allowedHosts: ["127.0.0.1", "localhost"]
      },
      auth: { mode: "bearer", token: escapedHub },
      nodes: [
        {
          nodeId: "node-a",
          name: nodeAName,
          endpoint: fakeAUrl,
          token: escapedNodeA,
          projects: [{ projectId: "project-alpha", name: projectAName }]
        },
        {
          nodeId: "node-b",
          name: "Node B",
          endpoint: fakeBUrl,
          token: escapedNodeB,
          projects: [{ projectId: "project-beta", name: "Beta" }]
        }
      ],
      instructions: loadInstructions(undefined, undefined, DEFAULT_HUB_INSTRUCTIONS_PATH)
    });

    for (const targetToken of tokens) {
      for (const mode of ["success", "error", "health", "display"] as const) {
        const fakeA = await startFakeNode({
          token: escapedNodeA,
          toolCall: (body) => {
            const params = (body.params ?? {}) as { name?: string };
            if (params.name === "bridge_health") {
              return {
                body: jsonRpcSuccess(
                  body.id,
                  toolSuccessBody({
                    ...healthOk,
                    backend: {
                      ...healthOk.backend,
                      ...(mode === "health"
                        ? { version: `2.6.7 ${targetToken}` }
                        : {})
                    }
                  })
                )
              };
            }
            if (params.name === "list_projects") {
              return {
                body: jsonRpcSuccess(
                  body.id,
                  toolSuccessBody({
                    projects: [
                      { id: "project-alpha", name: "Alpha", available: true }
                    ]
                  })
                )
              };
            }
            if (params.name === "opencode_read_file") {
              if (mode === "error") {
                return {
                  body: jsonRpcSuccess(
                    body.id,
                    toolErrorBody("SCOPE", `node error ${targetToken}`, false)
                  )
                };
              }
              return {
                body: jsonRpcSuccess(
                  body.id,
                  toolSuccessBody({
                    projectId: "project-alpha",
                    path: "docs/readme.txt",
                    encoding: "utf8",
                    text: `content ${targetToken}`,
                    offsetBytes: 0,
                    nextOffsetBytes: null,
                    returnedBytes: 1,
                    totalBytes: 1,
                    truncated: false,
                    redacted: false,
                    limitation: null
                  })
                )
              };
            }
            return { body: jsonRpcSuccess(body.id, toolSuccessBody({ ok: true })) };
          }
        });
        cleanups.push(() => fakeA.close());
        const fakeB = await startFakeNode({ token: escapedNodeB });
        cleanups.push(() => fakeB.close());
        const config = await makeManualConfig(
          fakeA.url,
          fakeB.url,
          mode === "display" ? `Node ${targetToken}` : "Node A",
          mode === "display" ? `Project ${targetToken}` : "Alpha"
        );
        if (mode === "health") {
          const runtime = new HubRuntime(config);
          cleanups.push(async () => runtime.close());
          const health = await runtime.getHealth();
          expect(health.nodes[0]).toMatchObject({
            status: "degraded",
            failureCategory: "node_protocol"
          });
          const serialized = JSON.stringify(health);
          for (const form of escapedForms(targetToken)) {
            expect(serialized, `${targetToken}/${mode}`).not.toContain(form);
          }
          continue;
        }
        if (mode === "display") {
          const runtime = new HubRuntime(config);
          cleanups.push(async () => runtime.close());
          let thrown: unknown;
          try {
            await runtime.getStatus();
          } catch (error) {
            thrown = error;
          }
          expect(thrown, `${targetToken}/${mode}`).toBeInstanceOf(Error);
          const message = thrown instanceof Error ? thrown.message : String(thrown);
          for (const form of escapedForms(targetToken)) {
            expect(message).not.toContain(form);
          }
          expect(message).toMatch(/protected|invalid|read.?only|protocol/i);
          continue;
        }
        const runtimeHub = await startHubForTest(config);
        cleanups.push(() => runtimeHub.close());
        const connection = await connectHubMcp(runtimeHub.port, escapedHub);
        cleanups.push(() => connection.close());
        const error = expectToolError(
          await callTool(connection, "opencode_read_file", {
            projectId: "project-alpha",
            path: "docs/readme.txt"
          }),
          "PROTOCOL"
        );
        const serialized = JSON.stringify(error);
        for (const form of escapedForms(targetToken)) {
          expect(serialized, `${targetToken}/${mode}`).not.toContain(form);
        }
        expect(serialized).not.toContain(fakeA.url);
      }
    }
  });

  it("does not create orphan requests or retry when the Hub runtime closes", async () => {
    let toolCallSeen!: () => void;
    const toolCallStarted = new Promise<void>((resolve) => {
      toolCallSeen = resolve;
    });
    const fake = await startFakeNode({
      token: NODE_A_TOKEN,
      onRequest: (request) => {
        if (
          (request.body as { method?: string } | undefined)?.method === "tools/call"
        ) {
          toolCallSeen();
        }
      },
      toolCall: (body) => ({
        body: jsonRpcSuccess(
          body.id,
          toolSuccessBody(defaultListSessionsResult("project-alpha"))
        ),
        delayMs: 400
      })
    });
    cleanups.push(() => fake.close());
    const config = await makeRuntimeHubConfig({
      nodes: [
        {
          nodeId: "node-a",
          name: "Node A",
          endpoint: fake.url,
          token: NODE_A_TOKEN,
          projects: [{ projectId: "project-alpha", name: "Alpha" }]
        }
      ]
    });
    const hub = await startHubForTest(config);
    const connection = await connectHubMcp(hub.port);
    const pending = callTool(connection, "opencode_list_sessions", {
      projectId: "project-alpha"
    });
    await toolCallStarted;
    hub.runtime.close();
    const outcome = await pending;
    expect(outcome.result?.isError).toBe(true);
    expect(
      (outcome.result?.structuredContent as { error?: { code?: string } }).error?.code
    ).toBe("UPSTREAM_UNAVAILABLE");
    expect(toolsCallRequests(fake)).toBe(1);
    await connection.close().catch(() => undefined);
    await hub.close().catch(() => undefined);
  });
});
