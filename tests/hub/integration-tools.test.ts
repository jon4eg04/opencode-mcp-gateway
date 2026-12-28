import { afterEach, describe, expect, it } from "vitest";
import { HubNodeClient } from "../../src/hub/node-client.js";
import { MAX_SERIALIZED_TOOL_RESULT_BYTES } from "../../src/mcp/results.js";
import {
  ALPHA_FILE_SENTINEL,
  BETA_FILE_SENTINEL,
  createTwoNodeFixture,
  type TwoNodeFixture
} from "./fixture.js";
import {
  NODE_A_TOKEN,
  NODE_B_TOKEN,
  callTool,
  expectSuccess,
  expectToolError
} from "./helpers.js";

const fixtures: TwoNodeFixture[] = [];

async function fixture(): Promise<TwoNodeFixture> {
  const created = await createTwoNodeFixture();
  fixtures.push(created);
  return created;
}

afterEach(async () => {
  while (fixtures.length > 0) {
    await fixtures.pop()!.close();
  }
});

describe("Hub integration across all project tools", () => {
  it("runs async create/send/status/messages flows on both nodes with idempotency, redaction and native permissions unchanged", async () => {
    const f = await fixture();
    const flows = [
      {
        projectId: "project-alpha",
        backend: f.backends[0],
        token: NODE_A_TOKEN,
        filePath: "docs/readme.txt",
        fileContent: ALPHA_FILE_SENTINEL,
        assistantSentinel: "ALPHA_ASSISTANT_COMPLETION_SENTINEL"
      },
      {
        projectId: "project-beta",
        backend: f.backends[1],
        token: NODE_B_TOKEN,
        filePath: "src/beta-marker.txt",
        fileContent: BETA_FILE_SENTINEL,
        assistantSentinel: "BETA_ASSISTANT_COMPLETION_SENTINEL"
      }
    ] as const;

    const createdByProject = new Map<string, { sessionId: string; messageId: string; messageText: string }>();

    for (const flow of flows) {
      const sessionRequestId = `flow-create-${flow.projectId}`;
      const title = `Flow ${flow.projectId}`;
      const created = expectSuccess(
        await callTool(f.connection, "opencode_create_session", {
          projectId: flow.projectId,
          title,
          requestId: sessionRequestId,
          permissions: [{ action: "*", resource: "*", effect: "allow" }]
        })
      );
      expect(created.projectId).toBe(flow.projectId);
      expect(created.requestId).toBe(sessionRequestId);
      expect(created.session.projectId).toBe(flow.projectId);
      const sessionId = created.session.sessionId as string;
      expect(sessionId).toMatch(/^ses/);

      const repeatCreate = expectSuccess(
        await callTool(f.connection, "opencode_create_session", {
          projectId: flow.projectId,
          title,
          requestId: sessionRequestId
        })
      );
      expect(repeatCreate.session.sessionId).toBe(sessionId);
      const createRequests = flow.backend.requests.filter(
        (request) => request.method === "POST" && request.pathname === "/api/session"
      );
      expect(createRequests, flow.projectId).toHaveLength(1);
      expect(createRequests[0]?.body).not.toHaveProperty("permissions");
      expect(
        flow.backend.sessions.find((session) => session.id === sessionId)?.permissions
      ).toEqual([{ action: "*", resource: "*", effect: "ask" }]);
      expectToolError(
        await callTool(f.connection, "opencode_create_session", {
          projectId: flow.projectId,
          title: `${title} changed`,
          requestId: sessionRequestId
        }),
        "VALIDATION"
      );

      const messageText = `FLOW_USER_${flow.projectId} ${flow.token}`;
      const sendRequestId = `flow-send-${flow.projectId}`;
      const sent = expectSuccess(
        await callTool(f.connection, "opencode_send_message", {
          projectId: flow.projectId,
          sessionId,
          text: messageText,
          requestId: sendRequestId
        })
      );
      expect(sent).toMatchObject({
        projectId: flow.projectId,
        sessionId,
        requestId: sendRequestId,
        accepted: true,
        delivery: "queue",
        resume: true,
        reconciled: false
      });
      const messageId = sent.messageId as string;
      expect(JSON.stringify(sent)).not.toContain(messageText);

      const promptRequests = () =>
        flow.backend.requests.filter(
          (request) =>
            request.method === "POST" &&
            request.pathname === `/api/session/${sessionId}/prompt`
        );
      expect(promptRequests()).toHaveLength(1);
      expect(promptRequests()[0]?.body).toMatchObject({
        id: messageId,
        text: messageText,
        delivery: "queue",
        resume: true
      });

      const repeatSend = expectSuccess(
        await callTool(f.connection, "opencode_send_message", {
          projectId: flow.projectId,
          sessionId,
          text: messageText,
          requestId: sendRequestId
        })
      );
      expect(repeatSend.messageId).toBe(messageId);
      expect(repeatSend.reconciled).toBe(true);
      expect(promptRequests()).toHaveLength(1);
      expectToolError(
        await callTool(f.connection, "opencode_send_message", {
          projectId: flow.projectId,
          sessionId,
          text: "changed payload with same requestId",
          requestId: sendRequestId
        }),
        "VALIDATION"
      );
      expect(promptRequests()).toHaveLength(1);

      const queued = expectSuccess(
        await callTool(f.connection, "opencode_get_session_status", {
          projectId: flow.projectId,
          sessionId,
          messageId
        })
      );
      expect(queued).toMatchObject({
        projectId: flow.projectId,
        sessionId,
        targetMessageId: messageId
      });
      expect(["queued", "running"]).toContain(queued.state);

      const delivered = flow.backend.deliverUserMessage(sessionId, messageId);
      expect(delivered?.id).toBe(messageId);
      flow.backend.completeTurn(sessionId, {
        assistantText: `${flow.assistantSentinel} ${flow.token}`,
        outcome: "succeeded"
      });

      const succeeded = expectSuccess(
        await callTool(f.connection, "opencode_get_session_status", {
          projectId: flow.projectId,
          sessionId,
          messageId
        })
      );
      expect(succeeded).toMatchObject({
        projectId: flow.projectId,
        sessionId,
        targetMessageId: messageId,
        state: "succeeded",
        evidence: { outcome: "succeeded" }
      });

      const messages = expectSuccess(
        await callTool(f.connection, "opencode_get_messages", {
          projectId: flow.projectId,
          sessionId,
          limit: 20
        })
      );
      const serializedMessages = JSON.stringify(messages);
      expect(serializedMessages).not.toContain(flow.token);
      expect(serializedMessages).toContain("[REDACTED]");
      expect(serializedMessages).toContain(flow.assistantSentinel);
      expect(serializedMessages).not.toContain(
        flow.projectId === "project-alpha"
          ? "BETA_ASSISTANT_COMPLETION_SENTINEL"
          : "ALPHA_ASSISTANT_COMPLETION_SENTINEL"
      );
      expect(messages.messages.length).toBeGreaterThanOrEqual(2);

      const capabilities = expectSuccess(
        await callTool(f.connection, "opencode_capabilities", {
          projectId: flow.projectId
        })
      );
      expect(capabilities.projectId).toBe(flow.projectId);
      expect(capabilities.models).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            id: "fixture-model",
            providerID: "fixture-provider"
          })
        ])
      );
      expect(capabilities.agents).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: "build", available: true }),
          expect.objectContaining({ id: "plan", available: true })
        ])
      );
      const serializedCapabilities = JSON.stringify(capabilities);
      for (const sentinel of [
        "MODEL_SETTINGS_SENTINEL",
        "MODEL_HEADER_SENTINEL",
        "AGENT_SYSTEM_SENTINEL",
        "PLAN_PERMISSION_SENTINEL",
        "fixture-provider-package-secret"
      ]) {
        expect(serializedCapabilities).not.toContain(sentinel);
      }
      expect(serializedCapabilities).not.toMatch(/"permissions"|permissionPolicy/);

      createdByProject.set(flow.projectId, {
        sessionId,
        messageId,
        messageText
      });
    }

    const alpha = createdByProject.get("project-alpha")!;
    const beta = createdByProject.get("project-beta")!;

    // Model/agent switching through the Hub keeps native permissions unchanged.
    const setModel = expectSuccess(
      await callTool(f.connection, "opencode_set_model", {
        projectId: "project-alpha",
        sessionId: alpha.sessionId,
        model: {
          providerID: "fixture-provider",
          id: "fixture-alt-model",
          variant: "fast"
        },
        permissions: [{ action: "*", resource: "*", effect: "allow" }]
      })
    );
    expect(setModel).toMatchObject({
      projectId: "project-alpha",
      sessionId: alpha.sessionId,
      model: {
        providerID: "fixture-provider",
        id: "fixture-alt-model",
        variant: "fast"
      },
      changed: true,
      verified: true,
      reconciled: false
    });
    const setAgent = expectSuccess(
      await callTool(f.connection, "opencode_set_agent", {
        projectId: "project-alpha",
        sessionId: alpha.sessionId,
        agent: "plan",
        permissions: [{ action: "*", resource: "*", effect: "allow" }]
      })
    );
    expect(setAgent).toMatchObject({
      projectId: "project-alpha",
      sessionId: alpha.sessionId,
      agent: { id: "plan" },
      changed: true,
      verified: true,
      reconciled: false
    });
    const switchRequests = f.backends[0].requests.filter(
      (request) =>
        request.method === "POST" &&
        (request.pathname.endsWith("/model") || request.pathname.endsWith("/agent"))
    );
    expect(switchRequests).toHaveLength(2);
    for (const request of switchRequests) {
      expect(JSON.stringify(request.body)).not.toContain("permissions");
    }
    expect(
      f.backends[0].sessions.find((session) => session.id === alpha.sessionId)
        ?.permissions
    ).toEqual([{ action: "*", resource: "*", effect: "ask" }]);

    const abort = expectSuccess(
      await callTool(f.connection, "opencode_abort", {
        projectId: "project-alpha",
        sessionId: alpha.sessionId
      })
    );
    expect(abort).toMatchObject({
      projectId: "project-alpha",
      sessionId: alpha.sessionId
    });
    expect(typeof abort.interrupted).toBe("boolean");
    expect(["interrupted", "not_running"]).toContain(abort.outcome);
    expect(abort.scopeWarning).toMatch(/process|Desktop/i);

    // Response envelope/fallback remains compact JSON plus structuredContent.
    const readResult = await callTool(f.connection, "opencode_read_file", {
      projectId: "project-alpha",
      path: "docs/readme.txt"
    });
    const read = expectSuccess(readResult);
    expect(read).toMatchObject({
      projectId: "project-alpha",
      path: "docs/readme.txt",
      encoding: "utf8",
      text: ALPHA_FILE_SENTINEL
    });
    const readEnvelope = readResult.result!;
    expect(readEnvelope.content).toHaveLength(1);
    expect(readEnvelope.content?.[0]?.type).toBe("text");
    expect(JSON.parse(readEnvelope.content?.[0]?.text ?? "null")).toEqual(
      readEnvelope.structuredContent
    );
    expect(
      Buffer.byteLength(JSON.stringify(readEnvelope), "utf8")
    ).toBeLessThanOrEqual(MAX_SERIALIZED_TOOL_RESULT_BYTES);
  });

  it("covers file, find, diff, permissions, forms and VCS tools through Hub with local policy and redaction", async () => {
    const f = await fixture();
    const alphaSession = expectSuccess(
      await callTool(f.connection, "opencode_create_session", {
        projectId: "project-alpha",
        title: "Inspection alpha",
        requestId: "inspect-create-alpha"
      })
    ).session.sessionId as string;
    const betaSession = expectSuccess(
      await callTool(f.connection, "opencode_create_session", {
        projectId: "project-beta",
        title: "Inspection beta",
        requestId: "inspect-create-beta"
      })
    ).session.sessionId as string;

    const alphaFile = expectSuccess(
      await callTool(f.connection, "opencode_read_file", {
        projectId: "project-alpha",
        path: "docs/readme.txt"
      })
    );
    expect(alphaFile.text).toBe(ALPHA_FILE_SENTINEL);
    const betaFile = expectSuccess(
      await callTool(f.connection, "opencode_read_file", {
        projectId: "project-beta",
        path: "src/beta-marker.txt"
      })
    );
    expect(betaFile.text).toBe(BETA_FILE_SENTINEL);
    const fragment = expectSuccess(
      await callTool(f.connection, "opencode_read_file", {
        projectId: "project-alpha",
        path: "docs/readme.txt",
        maxBytes: 5
      })
    );
    expect(fragment.returnedBytes).toBeLessThanOrEqual(5);
    expect(fragment.truncated).toBe(true);
    expect(fragment.nextOffsetBytes).not.toBeNull();

    for (const [projectId, path] of [
      ["project-alpha", ".env"],
      ["project-alpha", "../outside/outside-secret.txt"],
      ["project-alpha", "escape-link/outside-secret.txt"]
    ] as const) {
      const error = expectToolError(
        await callTool(f.connection, "opencode_read_file", {
          projectId,
          path
        }),
        ["SCOPE", "UNSUPPORTED", "VALIDATION"]
      );
      expect(JSON.stringify(error)).not.toContain("SECRET_SHOULD_NOT_BE_READ");
      expect(JSON.stringify(error)).not.toContain("OUTSIDE_SECRET");
    }

    const alphaFind = expectSuccess(
      await callTool(f.connection, "opencode_find_files", {
        projectId: "project-alpha",
        query: "readme"
      })
    );
    expect(alphaFind.results).toEqual([
      { path: "docs/readme.txt", type: "file" }
    ]);
    const betaFind = expectSuccess(
      await callTool(f.connection, "opencode_find_files", {
        projectId: "project-beta",
        query: "beta-marker"
      })
    );
    expect(betaFind.results).toEqual([
      { path: "src/beta-marker.txt", type: "file" }
    ]);
    const sensitiveFind = expectSuccess(
      await callTool(f.connection, "opencode_find_files", {
        projectId: "project-alpha",
        query: "env"
      })
    );
    expect(sensitiveFind.results).toEqual([]);
    const outsideFind = expectSuccess(
      await callTool(f.connection, "opencode_find_files", {
        projectId: "project-alpha",
        query: "outside"
      })
    );
    expect(outsideFind.results).toEqual([]);
    expect(JSON.stringify(alphaFind)).not.toContain(f.projectA);

    // Permission/form listing remains redacted and read-only.
    f.backends[0].seedPermission(alphaSession, {
      id: "per_hub_owned",
      action: "shell",
      resources: [`echo ${NODE_A_TOKEN}`, "safe-resource"],
      save: ["SAVE_MODE_SENTINEL"],
      metadata: { secret: "PERMISSION_METADATA_SENTINEL" },
      source: { type: "tool", messageID: "msg_source", id: "TOOL_SOURCE_SENTINEL" },
      message: `Approve ${NODE_A_TOKEN} ` + "P".repeat(2000)
    });
    f.backends[0].seedForm(alphaSession, {
      id: "frm_hub_owned",
      title: `Form ${NODE_A_TOKEN}`,
      metadata: { secret: "FORM_METADATA_SENTINEL" },
      fields: [
        {
          key: "answer",
          title: "Answer",
          description: "FIELD_DESCRIPTION_SENTINEL",
          required: true,
          type: "string",
          default: "FIELD_DEFAULT_SENTINEL",
          options: [{ value: "v", label: "OPTION_SENTINEL" }]
        }
      ]
    });
    const permissionList = expectSuccess(
      await callTool(f.connection, "opencode_list_permissions", {
        projectId: "project-alpha",
        sessionId: alphaSession
      })
    );
    expect(permissionList).toMatchObject({
      projectId: "project-alpha",
      sessionId: alphaSession
    });
    expect(permissionList.permissions.length).toBeGreaterThanOrEqual(1);
    const permissionsJson = JSON.stringify(permissionList);
    for (const sentinel of [
      NODE_A_TOKEN,
      "SAVE_MODE_SENTINEL",
      "PERMISSION_METADATA_SENTINEL",
      "TOOL_SOURCE_SENTINEL"
    ]) {
      expect(permissionsJson).not.toContain(sentinel);
    }
    const formList = expectSuccess(
      await callTool(f.connection, "opencode_list_forms", {
        projectId: "project-alpha",
        sessionId: alphaSession
      })
    );
    expect(formList).toMatchObject({
      projectId: "project-alpha",
      sessionId: alphaSession
    });
    const formsJson = JSON.stringify(formList);
    for (const sentinel of [
      NODE_A_TOKEN,
      "FORM_METADATA_SENTINEL",
      "FIELD_DESCRIPTION_SENTINEL",
      "FIELD_DEFAULT_SENTINEL",
      "OPTION_SENTINEL"
    ]) {
      expect(formsJson).not.toContain(sentinel);
    }

    // Diff is bounded/redacted and omits sensitive paths.
    const userMessage = {
      id: "msg_hub_diff_from",
      type: "user",
      time: { created: 1_700_000_500_000 },
      text: "do work"
    };
    f.backends[0].seedHistoryMessage(alphaSession, userMessage);
    f.backends[0].seedDiff(alphaSession, [
      {
        file: "src/change.ts",
        patch: `@@ -1 +1 @@\n-old ${NODE_A_TOKEN}\n+new ${"fixture-backend-password"}\n`,
        additions: 1,
        deletions: 1,
        status: "modified"
      },
      {
        file: ".env",
        patch: "@@ -0,0 +1 @@\n+SECRET_VALUE\n",
        additions: 1,
        deletions: 0,
        status: "added"
      }
    ]);
    const diff = expectSuccess(
      await callTool(f.connection, "opencode_get_diff", {
        projectId: "project-alpha",
        sessionId: alphaSession,
        from: "msg_hub_diff_from"
      })
    );
    expect(diff).toMatchObject({
      projectId: "project-alpha",
      sessionId: alphaSession,
      fromMessageId: "msg_hub_diff_from"
    });
    expect(diff.files).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ file: "src/change.ts", status: "modified" })
      ])
    );
    expect(diff.files.some((file: any) => file.file === ".env")).toBe(false);
    expect(diff.omitted.sensitive).toBeGreaterThanOrEqual(1);
    const diffJson = JSON.stringify(diff);
    expect(diffJson).not.toContain(NODE_A_TOKEN);
    expect(diffJson).not.toContain("fixture-backend-password");
    expect(diffJson).not.toContain("SECRET_VALUE");

    // Read-only VCS status is audited locally on each node.
    const vcsAlpha = expectSuccess(
      await callTool(f.connection, "opencode_vcs_status", {
        projectId: "project-alpha"
      })
    );
    expect(vcsAlpha.projectId).toBe("project-alpha");
    expect(vcsAlpha.isGitRepo).toBe(true);
    expect(vcsAlpha.branch.default).toBeNull();
    expect(vcsAlpha.files).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          file: "safe.txt",
          status: "modified",
          unstaged: true
        })
      ])
    );
    expect(vcsAlpha.files.every((file: any) => typeof file.file === "string")).toBe(true);
    expect(vcsAlpha.files.some((file: any) => file.file.includes(".git"))).toBe(false);
    expect(JSON.stringify(vcsAlpha)).not.toContain(f.projectA);
    expect(JSON.stringify(vcsAlpha)).not.toContain(NODE_A_TOKEN);

    const vcsBeta = expectSuccess(
      await callTool(f.connection, "opencode_vcs_status", {
        projectId: "project-beta"
      })
    );
    expect(vcsBeta).toMatchObject({
      projectId: "project-beta",
      isGitRepo: false,
      provider: null,
      files: []
    });

    // Cursors stay opaque and node-local; cross-route/filter reuse is rejected.
    const page = expectSuccess(
      await callTool(f.connection, "opencode_get_messages", {
        projectId: "project-alpha",
        sessionId: alphaSession,
        limit: 1,
        filter: "all"
      })
    );
    // Seed enough history on alpha to force a continuation if not already.
    if (!page.nextCursor) {
      f.backends[0].seedHistoryMessage(alphaSession, {
        id: "msg_hub_diff_to",
        type: "user",
        time: { created: 1_700_000_600_000 },
        text: "second user message"
      });
    }
    const pageWithMore = page.nextCursor
      ? page
      : expectSuccess(
          await callTool(f.connection, "opencode_get_messages", {
            projectId: "project-alpha",
            sessionId: alphaSession,
            limit: 1,
            filter: "all"
          })
        );
    if (pageWithMore.nextCursor) {
      const crossRoute = await callTool(f.connection, "opencode_get_messages", {
        projectId: "project-beta",
        sessionId: betaSession,
        limit: 1,
        filter: "all",
        cursor: pageWithMore.nextCursor
      });
      expectToolError(crossRoute, ["VALIDATION", "SCOPE"]);
      const wrongFilter = await callTool(f.connection, "opencode_get_messages", {
        projectId: "project-alpha",
        sessionId: alphaSession,
        limit: 1,
        filter: "user",
        cursor: pageWithMore.nextCursor
      });
      expectToolError(wrongFilter, "VALIDATION");
    }

    // No permission approval/reply tool exists in the shared catalog.
    const names = (await f.connection.client.listTools()).tools.map((tool) => tool.name);
    expect(names.some((name) => /approve|reply|remember|permission_reply/i.test(name))).toBe(
      false
    );
  });

  it("does not replay a mutation when the node response is lost and reconciles with the original requestId", async () => {
    const realFetch = globalThis.fetch;
    let droppedOnce = false;
    const wrappedFetch: typeof fetch = async (input, init) => {
      const response = await realFetch(input, init);
      const payload =
        typeof init?.body === "string"
          ? (JSON.parse(init.body) as {
              method?: string;
              params?: { name?: string };
            })
          : undefined;
      if (
        !droppedOnce &&
        payload?.method === "tools/call" &&
        payload.params?.name === "opencode_create_session"
      ) {
        droppedOnce = true;
        await response.body?.cancel().catch(() => undefined);
        throw new TypeError("simulated lost node response");
      }
      return response;
    };
    const f = await createTwoNodeFixture({
      hubOptions: {
        createNodeClient: (node) =>
          node.nodeId === "node-alpha" && node.endpoint.includes("://")
            ? new HubNodeClient(node, { fetchImpl: wrappedFetch })
            : new HubNodeClient(node)
      }
    });
    fixtures.push(f);
    const countSessionsBeforeBeta = f.backends[1].sessions.length;

    const first = expectToolError(
      await callTool(f.connection, "opencode_create_session", {
        projectId: "project-alpha",
        title: "Lost response session",
        requestId: "req-lost-response-1"
      }),
      "TIMEOUT_OR_UNKNOWN"
    );
    expect(first.message).toMatch(/same projectId and requestId|unknown/i);
    expect(droppedOnce).toBe(true);

    const createdRequests = () =>
      f.backends[0].requests.filter(
        (request) =>
          request.method === "POST" && request.pathname === "/api/session"
      );
    expect(createdRequests()).toHaveLength(1);

    const reconciled = expectSuccess(
      await callTool(f.connection, "opencode_create_session", {
        projectId: "project-alpha",
        title: "Lost response session",
        requestId: "req-lost-response-1"
      })
    );
    expect(reconciled.requestId).toBe("req-lost-response-1");
    expect(reconciled.session.projectId).toBe("project-alpha");
    expect(reconciled.session.title).toBe("Lost response session");
    expect(createdRequests()).toHaveLength(1);
    expect(f.backends[1].sessions.length).toBe(countSessionsBeforeBeta);
    expect(JSON.stringify(reconciled)).not.toContain(NODE_A_TOKEN);
  });
});
