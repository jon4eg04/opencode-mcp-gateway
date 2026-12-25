import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod/v4";
import type { GatewayConfig } from "../config/gateway.js";
import { OpencodeClient, OpencodeClientError } from "../opencode/client.js";
import { ProjectRegistry } from "../security/projects.js";
import type { SessionAccessor } from "../sessions/accessor.js";
import { safeTool } from "./results.js";
import { omitExperimentalToolExecution } from "./sdk-compat.js";

export type RegisterContext = {
  config: GatewayConfig;
  registry: ProjectRegistry;
  sessions: SessionAccessor;
};

type BackendHealth = {
  available: boolean;
  compatible: boolean;
  version?: string;
  errorCode?: string;
};

async function probeBackendHealth(config: GatewayConfig): Promise<BackendHealth> {
  const client = new OpencodeClient({
    baseUrl: config.opencode.baseUrl,
    username: config.opencode.username,
    password: config.opencode.password
  });
  try {
    const info = await client.getInfo();
    return { available: true, compatible: true, version: info.version };
  } catch (error) {
    if (error instanceof OpencodeClientError) {
      if (error.code === "UNSUPPORTED") {
        return { available: true, compatible: false, errorCode: error.code };
      }
      return { available: false, compatible: false, errorCode: error.code };
    }
    return { available: false, compatible: false, errorCode: "UPSTREAM_UNAVAILABLE" };
  }
}

const VERIFIED_CAPABILITIES = [
  "project_registry",
  "opencode_v2_info",
  "session_list_get_create",
  "session_send_message_async",
  "session_status",
  "session_messages",
  "session_abort"
] as const;

const LIMITATIONS = [
  "Send and abort require a Gateway-managed session or explicit projects[].allowedSessionIds, plus an exact restrictive deny-all permission policy.",
  "Interrupt affects only execution owned by the configured OpenCode server process; Desktop or another process is not affected.",
  "Permission and form approval tools are not exposed; approvals remain in the OpenCode UI.",
  "Native model tool-call execution, denial and approval enforcement are not verified by live tests; do not treat model tool actions as sandboxed.",
  "Live verification used an isolated OpenCode 2.6.7 process with DeepSeek; real GUI Desktop end-to-end remains unverified."
];

export function createBridgeMcpServer(ctx: RegisterContext): McpServer {
  const server = new McpServer(
    { name: "opencode-chatgpt-bridge", version: "0.1.0" },
    { instructions: ctx.config.instructions?.text ?? "" }
  );

  server.registerTool(
    "bridge_health",
    {
      title: "Bridge health",
      description:
        "Report safe local Gateway readiness, OpenCode v2 compatibility, live-verified capability metadata and explicit operational limitations without secrets or internal paths.",
      inputSchema: {},
      annotations: { readOnlyHint: true, openWorldHint: false }
    },
    async () =>
      safeTool(async () => {
        const backend = await probeBackendHealth(ctx.config);
        const backendDependent = backend.compatible;
        return {
          ok: true,
          gateway: { name: "opencode-mcp-gateway", version: "0.1.0" },
          authMode: ctx.config.auth?.mode ?? "bearer",
          backend,
          capabilities: [
            ...VERIFIED_CAPABILITIES.map((id) => ({
              id,
              available: id === "project_registry" ? true : backendDependent,
              verification: "live",
              scope: "mcp_tool_semantics"
            })),
            {
              id: "model_tool_action_enforcement",
              available: false,
              verification: "unverified",
              scope: "model_tool_runtime_safety"
            }
          ],
          limitations: LIMITATIONS,
          projectCount: ctx.registry.list().length
        };
      })
  );

  server.registerTool(
    "list_projects",
    {
      title: "List configured projects",
      description:
        "List the explicitly configured projects by stable projectId and name with current directory availability.",
      inputSchema: {},
      annotations: { readOnlyHint: true, openWorldHint: false }
    },
    async () =>
      safeTool(async () => ({
        projects: ctx.registry.list()
      }))
  );

  server.registerTool(
    "opencode_list_sessions",
    {
      title: "List OpenCode sessions",
      description:
        "List native OpenCode sessions for one explicitly configured project. Results are scoped to the project's canonical location, filtered per entry, and paginated with bounded opaque cursors bound to projectId, limit and search.",
      inputSchema: {
        projectId: z.string().describe("Configured Gateway project ID"),
        limit: z.number().describe("Page size from 1 to 50 (default 20)").optional(),
        search: z.string().describe("Optional case-insensitive title search text").optional(),
        cursor: z.string().describe("Opaque next/previous cursor from a previous call").optional()
      },
      annotations: { readOnlyHint: true, openWorldHint: false }
    },
    async (args) => safeTool(async () => await ctx.sessions.listSessions(args))
  );

  server.registerTool(
    "opencode_get_session",
    {
      title: "Get OpenCode session",
      description:
        "Read one native OpenCode session by projectId and native sessionId. Rejects unknown, stale or foreign sessions, location mismatches, and moved sessions whose history provenance cannot be verified within the selected project.",
      inputSchema: {
        projectId: z.string().describe("Configured Gateway project ID"),
        sessionId: z.string().describe("Native OpenCode session ID (ses...)")
      },
      annotations: { readOnlyHint: true, openWorldHint: false }
    },
    async (args) => safeTool(async () => await ctx.sessions.getSession(args))
  );

  server.registerTool(
    "opencode_create_session",
    {
      title: "Create OpenCode session",
      description:
        "Create an idempotent native OpenCode session in one explicitly configured project with metadata marker and restrictive deny-all native permission policy. requestId is mandatory and maps deterministically to the native session ID; retrying the same request with an identical payload returns the same session, while an incompatible payload is rejected. No parentID/fork/delete is exposed.",
      inputSchema: {
        projectId: z.string().describe("Configured Gateway project ID"),
        title: z.string().describe("Session title (1-200 characters)"),
        requestId: z.string().describe("Stable client request ID required for idempotency")
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      }
    },
    async (args) => safeTool(async () => await ctx.sessions.createSession(args))
  );

  server.registerTool(
    "opencode_send_message",
    {
      title: "Send async OpenCode message",
      description:
        "Accept a user message asynchronously in a scoped native OpenCode session. requestId is mandatory and maps deterministically to the native message ID; repeated compatible requests return the same acceptance, incompatible repeats are rejected. Sends explicit delivery=queue and resume=true, never steer; returns acceptance only, not the final answer. Allowed only for Gateway-managed sessions or explicit projects[].allowedSessionIds with exact deny-all policy. Rejects active, pending-inbox, pending permission/form or uncertain history sessions with BUSY and serializes writes per session; protection does not extend to another Desktop process.",
      inputSchema: {
        projectId: z.string().describe("Configured Gateway project ID"),
        sessionId: z.string().describe("Native OpenCode session ID (ses...)"),
        text: z.string().describe("Message text (1-16000 characters)"),
        requestId: z.string().describe("Stable client request ID required for idempotency")
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      }
    },
    async (args) => safeTool(async () => await ctx.sessions.sendMessage(args))
  );

  server.registerTool(
    "opencode_get_session_status",
    {
      title: "Get OpenCode session task status",
      description:
        "Report a scoped session/task state with evidence: queued, running, waiting_permission, needs_input, succeeded, failed, interrupted, idle or unknown. Success/failure is correlated to the supplied native messageId via the following idle marker in native order, never a stale session outcome; session-wide state is not attributed to an older turn, and partial/unprovable history returns unknown. Optional waitMs performs bounded polling within limits; it never waits for the whole task runtime.",
      inputSchema: {
        projectId: z.string().describe("Configured Gateway project ID"),
        sessionId: z.string().describe("Native OpenCode session ID (ses...)"),
      messageId: z.string().describe("Optional native message ID (msg...) to correlate").optional(),
        waitMs: z.number().describe("Optional bounded polling duration in ms (0-5000)").optional()
      },
      annotations: { readOnlyHint: true, openWorldHint: false }
    },
    async (args) => safeTool(async () => await ctx.sessions.getSessionStatus(args))
  );

  server.registerTool(
    "opencode_get_messages",
    {
      title: "Get bounded OpenCode session history",
      description:
        "Return bounded, paginated visible user/assistant messages for a scoped native OpenCode session. Backend pages are fetched adaptively within strict response limits; if one message exceeds the safe limit, an explicit limitation is returned. Reasoning, tool payloads, metadata and raw upstream fields are never returned; known Gateway/backend secrets are redacted in visible text and UTF-8 truncation is explicit. Continuations are opaque handles bound to project, session, limit and filter.",
      inputSchema: {
        projectId: z.string().describe("Configured Gateway project ID"),
        sessionId: z.string().describe("Native OpenCode session ID (ses...)"),
        limit: z.number().describe("Page size from 1 to 50 (default 20)").optional(),
        cursor: z.string().describe("Opaque next/previous message cursor").optional(),
        filter: z
          .enum(["all", "user", "assistant"])
          .describe("Visible message filter (default all)")
          .optional()
      },
      annotations: { readOnlyHint: true, openWorldHint: false }
    },
    async (args) => safeTool(async () => await ctx.sessions.getMessages(args))
  );

  server.registerTool(
    "opencode_abort",
    {
      title: "Interrupt scoped OpenCode execution",
      description:
        "Request interruption of execution owned by this OpenCode server process for a scoped native session, always with resume=false, using the same managed or explicit allowedSessionIds authorization and exact deny-all policy as writes. This control operation is not blocked by the per-session write lock/guard; work in another process, including Desktop, is explicitly not affected. Permission/form approvals are not exposed.",
      inputSchema: {
        projectId: z.string().describe("Configured Gateway project ID"),
        sessionId: z.string().describe("Native OpenCode session ID (ses...)")
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false
      }
    },
    async (args) => safeTool(async () => await ctx.sessions.abortSession(args))
  );

  omitExperimentalToolExecution(server);
  return server;
}
