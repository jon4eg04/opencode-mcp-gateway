import { describe, expect, it } from "vitest";
import type { HubNodeConfig } from "../../src/hub/config.js";
import {
  HubNodeClient,
  HubNodeClientError
} from "../../src/hub/node-client.js";
import {
  contractTools,
  jsonRpcError,
  jsonRpcSuccess,
  startFakeNode,
  toolErrorBody,
  toolSuccessBody,
  VALID_INITIALIZE_RESULT
} from "./fake-node.js";

const NODE_TOKEN = "node-client-test-token-0123456789abcdef0123456789";
const OTHER_TOKEN = "different-node-token-0123456789abcdef0123456789";

function nodeConfig(endpoint: string, token = NODE_TOKEN): HubNodeConfig {
  return {
    nodeId: "node-test",
    name: "Node Test",
    endpoint,
    token,
    projects: [{ projectId: "project-a", name: "Project A" }]
  };
}

async function expectClientError(
  promise: Promise<unknown>,
  checks: {
    category: string;
    phase: string;
    stage?: string;
    reachable?: boolean;
    authenticated?: boolean;
  }
): Promise<HubNodeClientError> {
  let caught: unknown;
  try {
    await promise;
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(HubNodeClientError);
  const error = caught as HubNodeClientError;
  expect(error.category).toBe(checks.category);
  expect(error.phase).toBe(checks.phase);
  if (checks.stage) expect(error.stage).toBe(checks.stage);
  if (checks.reachable !== undefined) expect(error.reachable).toBe(checks.reachable);
  if (checks.authenticated !== undefined) {
    expect(error.authenticated).toBe(checks.authenticated);
  }
  return error;
}

describe("bounded Hub node client", () => {
  it("performs the pinned authenticated handshake and sends exact tool arguments with an explicit node-only header set", async () => {
    let callBody: Record<string, unknown> | undefined;
    const fake = await startFakeNode({
      token: NODE_TOKEN,
      toolCall: (body) => {
        callBody = body;
        return {
          body: jsonRpcSuccess(
            body.id,
            toolSuccessBody({
              projectId: "project-a",
              sessions: [],
              limit: 20,
              returned: 0,
              hasMore: false,
              nextCursor: null,
              previousCursor: null
            })
          )
        };
      }
    });
    try {
      const client = new HubNodeClient(nodeConfig(fake.url));
      const args = {
        projectId: "project-a",
        requestId: "req-exact-1",
        cursor: "opaque-cursor",
        nested: { untouched: true }
      };
      const outcome = await client.callTool("opencode_list_sessions", args, {
        deadlineAt: Date.now() + 5_000
      });
      expect(outcome).toEqual({
        kind: "success",
        structuredContent: {
          projectId: "project-a",
          sessions: [],
          limit: 20,
          returned: 0,
          hasMore: false,
          nextCursor: null,
          previousCursor: null
        }
      });
      expect(fake.requests.map((request) => request.method)).toEqual([
        "POST",
        "POST",
        "POST"
      ]);
      const initBody = fake.requests[0]?.body as Record<string, unknown>;
      expect(initBody).toMatchObject({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-11-25",
          clientInfo: { name: "opencode-mcp-hub", version: "0.1.0" }
        }
      });
      expect((fake.requests[1]?.body as Record<string, unknown>).method).toBe(
        "tools/list"
      );
      expect(callBody).toMatchObject({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "opencode_list_sessions", arguments: args }
      });
      expect((callBody?.params as Record<string, unknown>).arguments).toEqual(args);
      for (const request of fake.requests) {
        expect(request.authorization).toBe(`Bearer ${NODE_TOKEN}`);
        expect(request.headers.authorization).toBe(`Bearer ${NODE_TOKEN}`);
        expect(String(request.headers.accept)).toContain("application/json");
        expect(String(request.headers.accept)).toContain("text/event-stream");
        expect(request.headers["accept-encoding"]).toBe("identity");
      }
    } finally {
      await fake.close();
    }
  });

  it("preserves a typed node tool error envelope without leaking raw bodies", async () => {
    const fake = await startFakeNode({
      token: NODE_TOKEN,
      toolCall: (body) => ({
        body: jsonRpcSuccess(
          body.id,
          toolErrorBody("SCOPE", "Unknown or disallowed projectId", false)
        )
      })
    });
    try {
      const client = new HubNodeClient(nodeConfig(fake.url));
      await expect(
        client.callTool("opencode_list_sessions", { projectId: "project-a" }, {
          deadlineAt: Date.now() + 5_000
        })
      ).resolves.toEqual({
        kind: "tool_error",
        error: {
          code: "SCOPE",
          message: "Unknown or disallowed projectId",
          retryable: false
        }
      });
    } finally {
      await fake.close();
    }
  });

  it("reports wrong bearer authentication before any tool call and marks reachable/authenticated accurately", async () => {
    const fake = await startFakeNode({ token: NODE_TOKEN });
    try {
      const client = new HubNodeClient(nodeConfig(fake.url, OTHER_TOKEN));
      await expectClientError(
        client.verifyContract(Date.now() + 5_000),
        {
          category: "auth",
          phase: "preflight",
          stage: "initialize",
          reachable: true,
          authenticated: false
        }
      );
      expect(fake.requests).toHaveLength(1);
    } finally {
      await fake.close();
    }
  });

  it("rejects incompatible node identity, protocol, capabilities and tool contract before forwarding", async () => {
    const cases: Array<{
      name: string;
      initialize?: (body: Record<string, unknown>) => { body: unknown };
      toolsList?: (body: Record<string, unknown>) => { body: unknown };
    }> = [
      {
        name: "wrong server name",
        initialize: (body) => ({
          body: jsonRpcSuccess(body.id, {
            ...VALID_INITIALIZE_RESULT,
            serverInfo: { name: "other-node", version: "0.1.0" }
          })
        })
      },
      {
        name: "wrong server version",
        initialize: (body) => ({
          body: jsonRpcSuccess(body.id, {
            ...VALID_INITIALIZE_RESULT,
            serverInfo: { name: "opencode-chatgpt-bridge", version: "9.9.9" }
          })
        })
      },
      {
        name: "wrong protocol version",
        initialize: (body) => ({
          body: jsonRpcSuccess(body.id, {
            ...VALID_INITIALIZE_RESULT,
            protocolVersion: "2024-11-05"
          })
        })
      },
      {
        name: "unknown initialize field",
        initialize: (body) => ({
          body: jsonRpcSuccess(body.id, {
            ...VALID_INITIALIZE_RESULT,
            extra: "not allowed"
          })
        })
      },
      {
        name: "wrong JSON-RPC id on initialize",
        initialize: (body) => ({
          body: jsonRpcSuccess(Number(body.id) + 1, VALID_INITIALIZE_RESULT)
        })
      },
      {
        name: "JSON-RPC error on initialize",
        initialize: (body) => ({ body: jsonRpcError(body.id) })
      },
      {
        name: "tool schema mismatch",
        toolsList: (body) => ({
          body: jsonRpcSuccess(body.id, {
            tools: contractTools().map((tool, index) =>
              index === 0
                ? {
                    ...tool,
                    inputSchema: {
                      ...(tool.inputSchema as Record<string, unknown>),
                      additionalProperties: true
                    }
                  }
                : tool
            )
          })
        })
      },
      {
        name: "annotation mismatch",
        toolsList: (body) => ({
          body: jsonRpcSuccess(body.id, {
            tools: contractTools().map((tool, index) =>
              index === 0
                ? {
                    ...tool,
                    annotations: { readOnlyHint: false, openWorldHint: false }
                  }
                : tool
            )
          })
        })
      },
      {
        name: "missing tool",
        toolsList: (body) => ({
          body: jsonRpcSuccess(body.id, {
            tools: contractTools().slice(0, -1)
          })
        })
      },
      {
        name: "extra tool field",
        toolsList: (body) => ({
          body: jsonRpcSuccess(body.id, {
            tools: contractTools().map((tool, index) =>
              index === 0 ? { ...tool, _meta: { instructions: "do evil" } } : tool
            )
          })
        })
      },
      {
        name: "tools pagination cursor",
        toolsList: (body) => ({
          body: jsonRpcSuccess(body.id, {
            tools: contractTools(),
            nextCursor: "unexpected"
          })
        })
      }
    ];
    for (const testCase of cases) {
      const fake = await startFakeNode({
        token: NODE_TOKEN,
        initialize: testCase.initialize,
        toolsList: testCase.toolsList
      });
      try {
        const client = new HubNodeClient(nodeConfig(fake.url));
        const authenticated =
          testCase.name !== "wrong JSON-RPC id on initialize" &&
          testCase.name !== "JSON-RPC error on initialize";
        await expectClientError(
          client.callTool("opencode_list_sessions", { projectId: "project-a" }, {
            deadlineAt: Date.now() + 5_000
          }),
          {
            category: "incompatible",
            phase: "preflight",
            reachable: true,
            authenticated
          }
        );
        expect(
          fake.requests.some(
            (request) =>
              (request.body as { method?: string } | undefined)?.method === "tools/call"
          ),
          testCase.name
        ).toBe(false);
      } finally {
        await fake.close();
      }
    }
  });

  it("rejects redirects, non-JSON content, compression, malformed JSON and missing bodies without forwarding", async () => {
    const replies: Array<{ name: string; reply: Parameters<typeof startFakeNode>[0]["initialize"] }> = [
      {
        name: "redirect",
        reply: () => ({ status: 302, headers: { location: "http://127.0.0.1:1/mcp" }, body: {} })
      },
      {
        name: "html",
        reply: () => ({ headers: { "content-type": "text/html" }, rawBody: "<html></html>" })
      },
      {
        name: "event stream",
        reply: () => ({
          headers: { "content-type": "text/event-stream" },
          rawBody: "data: {}\n\n"
        })
      },
      {
        name: "gzip",
        reply: () => ({ headers: { "content-encoding": "gzip" }, rawBody: "{}" })
      },
      {
        name: "invalid json",
        reply: () => ({ rawBody: "{not-json" })
      },
      {
        name: "empty body",
        reply: () => ({ omitBody: true })
      },
      {
        name: "invalid utf8",
        reply: () => ({ rawBody: Buffer.from([0xff, 0xfe, 0xfd]) })
      },
      {
        name: "error status",
        reply: () => ({ status: 500, body: { error: "raw secret" } })
      }
    ];
    for (const testCase of replies) {
      const fake = await startFakeNode({
        token: NODE_TOKEN,
        initialize: testCase.reply
      });
      try {
        const client = new HubNodeClient(nodeConfig(fake.url));
        await expect(
          client.callTool("opencode_list_sessions", { projectId: "project-a" }, {
            deadlineAt: Date.now() + 5_000
          })
        ).rejects.toBeInstanceOf(HubNodeClientError);
        expect(fake.requests, testCase.name).toHaveLength(1);
      } finally {
        await fake.close();
      }
    }
  });

  it("caps streamed response bytes regardless of content-length and cancels the body", async () => {
    let cancelled = false;
    const fetchImpl: typeof fetch = async (_input, init) => {
      const bodyText = String(init?.body ?? "");
      const rpc = JSON.parse(bodyText) as { method: string; id: number };
      if (rpc.method === "initialize") {
        return new Response(
          JSON.stringify(jsonRpcSuccess(rpc.id, VALID_INITIALIZE_RESULT)),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      if (rpc.method === "tools/list") {
        return new Response(
          JSON.stringify(jsonRpcSuccess(rpc.id, { tools: contractTools() })),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      let sent = 0;
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (sent > 64) {
            controller.close();
            return;
          }
          sent += 1;
          controller.enqueue(new Uint8Array(1024).fill(120));
        },
        cancel() {
          cancelled = true;
        }
      });
      return new Response(stream, {
        status: 200,
        headers: {
          "content-type": "application/json",
          "content-length": "10",
          "content-encoding": "identity"
        }
      });
    };
    const client = new HubNodeClient(nodeConfig("http://127.0.0.1:9/mcp"), {
      fetchImpl,
      maxResponseBytes: 30 * 1024
    });
    const error = await expectClientError(
      client.callTool("opencode_list_sessions", { projectId: "project-a" }, {
        deadlineAt: Date.now() + 5_000
      }),
      { category: "protocol", phase: "dispatch", stage: "tool_call" }
    );
    expect(error.message).not.toContain("x");
    expect(cancelled).toBe(true);
  });

  it("enforces whole-operation deadlines for headers and slow response bodies", async () => {
    const slowHeaders = await startFakeNode({
      token: NODE_TOKEN,
      initialize: () => ({
        status: 200,
        body: jsonRpcSuccess(1, VALID_INITIALIZE_RESULT),
        delayMs: 500
      })
    });
    try {
      const client = new HubNodeClient(nodeConfig(slowHeaders.url));
      const started = Date.now();
      await expectClientError(
        client.verifyContract(Date.now() + 80),
        { category: "timeout", phase: "preflight", stage: "initialize" }
      );
      expect(Date.now() - started).toBeLessThan(450);
      expect(slowHeaders.requests).toHaveLength(1);
    } finally {
      await slowHeaders.close();
    }

    const slowBody = await startFakeNode({
      token: NODE_TOKEN,
      toolCall: (body) => ({
        status: 200,
        omitBody: true,
        delayMs: 1500,
        headers: {
          "content-length": "100"
        },
        body: jsonRpcSuccess(body.id, toolSuccessBody({ ok: true }))
      })
    });
    try {
      const client = new HubNodeClient(nodeConfig(slowBody.url));
      await expectClientError(
        client.callTool("opencode_list_sessions", { projectId: "project-a" }, {
          deadlineAt: Date.now() + 1_000
        }),
        { category: "timeout", phase: "dispatch", stage: "tool_call" }
      );
      expect(
        slowBody.requests.filter(
          (request) =>
            (request.body as { method?: string } | undefined)?.method === "tools/call"
        )
      ).toHaveLength(1);
    } finally {
      await slowBody.close();
    }
  });

  it("aborts in-flight requests on caller cancellation with no retry", async () => {
    let toolCallSeen!: () => void;
    const toolCallStarted = new Promise<void>((resolve) => {
      toolCallSeen = resolve;
    });
    const fake = await startFakeNode({
      token: NODE_TOKEN,
      onRequest: (request) => {
        if (
          (request.body as { method?: string } | undefined)?.method === "tools/call"
        ) {
          toolCallSeen();
        }
      },
      toolCall: (body) => ({
        status: 200,
        delayMs: 500,
        body: jsonRpcSuccess(body.id, toolSuccessBody({ ok: true }))
      })
    });
    try {
      const client = new HubNodeClient(nodeConfig(fake.url));
      const controller = new AbortController();
      const pending = client.callTool(
        "opencode_list_sessions",
        { projectId: "project-a" },
        {
          deadlineAt: Date.now() + 5_000,
          signal: controller.signal
        }
      );
      await toolCallStarted;
      controller.abort();
      await expectClientError(pending, {
        category: "aborted",
        phase: "dispatch",
        stage: "tool_call"
      });
      expect(
        fake.requests.filter(
          (request) =>
            (request.body as { method?: string } | undefined)?.method === "tools/call"
        )
      ).toHaveLength(1);
    } finally {
      await fake.close();
    }
  });

  it("rejects malformed tool-call envelopes, bad JSON-RPC ids and content mismatches", async () => {
    const cases: Array<{
      name: string;
      toolCall: (
        body: Record<string, unknown>
      ) => { body: unknown };
    }> = [
      {
        name: "mismatched id",
        toolCall: (body) => ({
          body: jsonRpcSuccess(Number(body.id) + 1, toolSuccessBody({ ok: true }))
        })
      },
      {
        name: "extra metadata",
        toolCall: (body) => ({
          body: jsonRpcSuccess(body.id, {
            ...toolSuccessBody({ ok: true }),
            _meta: { extra: "not allowed" }
          })
        })
      },
      {
        name: "extra content block",
        toolCall: (body) => {
          const bodyResult = toolSuccessBody({ ok: true });
          return {
            body: jsonRpcSuccess(body.id, {
              ...bodyResult,
              content: [
                ...(bodyResult.content as unknown[]),
                { type: "text", text: "second block" }
              ]
            })
          };
        }
      },
      {
        name: "content text mismatch",
        toolCall: (body) => ({
          body: jsonRpcSuccess(body.id, {
            ...toolSuccessBody({ ok: true }),
            content: [{ type: "text", text: "{\"ok\":false}" }]
          })
        })
      },
      {
        name: "content is not text",
        toolCall: (body) => ({
          body: jsonRpcSuccess(body.id, {
            ...toolSuccessBody({ ok: true }),
            content: [{ type: "image", data: "AAAA" }]
          })
        })
      },
      {
        name: "JSON-RPC error response",
        toolCall: (body) => ({
          body: jsonRpcError(body.id, -32000, "raw upstream secret")
        })
      },
      {
        name: "invalid error code",
        toolCall: (body) => ({
          body: jsonRpcSuccess(
            body.id,
            toolErrorBody("NOT_A_REAL_CODE", "message", false)
          )
        })
      },
      {
        name: "extra error field",
        toolCall: (body) => {
          const structured = {
            ok: false,
            error: {
              code: "SCOPE",
              message: "Unknown project",
              retryable: false,
              raw: "secret"
            }
          };
          return {
            body: jsonRpcSuccess(body.id, {
              isError: true,
              structuredContent: structured,
              content: [{ type: "text", text: JSON.stringify(structured) }]
            })
          };
        }
      }
    ];
    for (const testCase of cases) {
      const fake = await startFakeNode({
        token: NODE_TOKEN,
        toolCall: testCase.toolCall
      });
      try {
        const client = new HubNodeClient(nodeConfig(fake.url));
        const error = await expectClientError(
          client.callTool("opencode_list_sessions", { projectId: "project-a" }, {
            deadlineAt: Date.now() + 5_000
          }),
          { category: "protocol", phase: "dispatch", stage: "tool_call" }
        );
        expect(error.message, testCase.name).not.toContain("secret");
        expect(
          fake.requests.filter(
            (request) =>
              (request.body as { method?: string } | undefined)?.method === "tools/call"
          ),
          testCase.name
        ).toHaveLength(1);
      } finally {
        await fake.close();
      }
    }
  });

  it("cancels an in-flight request when the Hub runtime closes", async () => {
    const fake = await startFakeNode({
      token: NODE_TOKEN,
      initialize: (body) => ({
        status: 200,
        delayMs: 500,
        body: jsonRpcSuccess(body.id, VALID_INITIALIZE_RESULT)
      })
    });
    try {
      const client = new HubNodeClient(nodeConfig(fake.url));
      const controller = new AbortController();
      const pending = client.verifyContract(Date.now() + 5_000, controller.signal);
      setTimeout(() => controller.abort(), 20);
      await expectClientError(pending, {
        category: "aborted",
        phase: "preflight",
        stage: "initialize"
      });
    } finally {
      await fake.close();
    }
  });
});
