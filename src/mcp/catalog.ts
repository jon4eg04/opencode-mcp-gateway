import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { objectFromShape } from "@modelcontextprotocol/sdk/server/zod-compat.js";
import { toJsonSchemaCompat } from "@modelcontextprotocol/sdk/server/zod-json-schema-compat.js";
import { z } from "zod/v4";
import type { JsonValue } from "../types.js";
import { safeTool } from "./results.js";

export type ToolName =
  | "bridge_health"
  | "list_projects"
  | "opencode_list_sessions"
  | "opencode_get_session"
  | "opencode_create_session"
  | "opencode_send_message"
  | "opencode_get_session_status"
  | "opencode_get_messages"
  | "opencode_abort"
  | "opencode_capabilities"
  | "opencode_set_model"
  | "opencode_set_agent"
  | "opencode_list_permissions"
  | "opencode_list_forms"
  | "opencode_get_diff"
  | "opencode_read_file"
  | "opencode_find_files"
  | "opencode_vcs_status";

export type ProjectToolName = Exclude<ToolName, "bridge_health" | "list_projects">;

export function isProjectToolName(name: ToolName): name is ProjectToolName {
  return name !== "bridge_health" && name !== "list_projects";
}

export type ToolAnnotations = {
  readOnlyHint: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint: boolean;
};

export type ToolDefinition = {
  name: ToolName;
  title: string;
  description: string;
  inputSchema: Record<string, z.ZodType>;
  annotations: ToolAnnotations;
};

export type ToolExtra = {
  signal?: AbortSignal;
};

export type JsonObject = Record<string, JsonValue>;

export type ToolHandler = (
  args: Record<string, unknown>,
  extra: ToolExtra
) => Promise<JsonObject> | JsonObject;

export type ToolHandlerMap = Record<ToolName, ToolHandler>;

export const LOCAL_TOOL_NAMES: readonly ToolName[] = [
  "bridge_health",
  "list_projects",
  "opencode_list_sessions",
  "opencode_get_session",
  "opencode_create_session",
  "opencode_send_message",
  "opencode_get_session_status",
  "opencode_get_messages",
  "opencode_abort",
  "opencode_capabilities",
  "opencode_set_model",
  "opencode_set_agent",
  "opencode_list_permissions",
  "opencode_list_forms",
  "opencode_get_diff",
  "opencode_read_file",
  "opencode_find_files",
  "opencode_vcs_status"
];

export const PROJECT_TOOL_NAMES: readonly ProjectToolName[] = [
  "opencode_list_sessions",
  "opencode_get_session",
  "opencode_create_session",
  "opencode_send_message",
  "opencode_get_session_status",
  "opencode_get_messages",
  "opencode_abort",
  "opencode_capabilities",
  "opencode_set_model",
  "opencode_set_agent",
  "opencode_list_permissions",
  "opencode_list_forms",
  "opencode_get_diff",
  "opencode_read_file",
  "opencode_find_files",
  "opencode_vcs_status"
];

export const WRITE_TOOL_NAMES: ReadonlySet<ToolName> = new Set<ToolName>([
  "opencode_create_session",
  "opencode_send_message",
  "opencode_abort",
  "opencode_set_model",
  "opencode_set_agent"
]);

const modelRefInputSchema = z.object({
  providerID: z.string().describe("OpenCode provider ID from opencode_capabilities"),
  id: z.string().describe("OpenCode model ID from opencode_capabilities"),
  variant: z
    .string()
    .describe("Optional verified variant ID from opencode_capabilities")
    .optional()
});

export const TOOL_DEFINITIONS: readonly ToolDefinition[] = [
  {
    name: "bridge_health",
    title: "Bridge health",
    description:
      "Report safe local Gateway readiness, OpenCode v2 compatibility, live-verified capability metadata and explicit operational limitations without secrets or internal paths.",
    inputSchema: {},
    annotations: { readOnlyHint: true, openWorldHint: false }
  },
  {
    name: "list_projects",
    title: "List configured projects",
    description:
      "List the explicitly configured projects by stable projectId and name with current directory availability.",
    inputSchema: {},
    annotations: { readOnlyHint: true, openWorldHint: false }
  },
  {
    name: "opencode_list_sessions",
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
  {
    name: "opencode_get_session",
    title: "Get OpenCode session",
    description:
      "Read one native OpenCode session by projectId and native sessionId. Rejects unknown, stale or foreign sessions, location mismatches, and moved sessions whose history provenance cannot be verified within the selected project.",
    inputSchema: {
      projectId: z.string().describe("Configured Gateway project ID"),
      sessionId: z.string().describe("Native OpenCode session ID (ses...)")
    },
    annotations: { readOnlyHint: true, openWorldHint: false }
  },
  {
    name: "opencode_create_session",
    title: "Create OpenCode session",
    description:
      "Create an idempotent native OpenCode session in one explicitly configured project with metadata marker. Native permissions are inherited from OpenCode; Gateway does not inject, override or track session permissions, and permission arguments are ignored. Optional model/agent must be currently available in the project catalog and are included in the idempotency fingerprint. requestId is mandatory and maps deterministically to the native session ID; retrying the same original payload returns the same session, including when its model/agent were later legitimately switched without resetting them, while an incompatible payload is rejected. No parentID/fork/delete is exposed.",
    inputSchema: {
      projectId: z.string().describe("Configured Gateway project ID"),
      title: z.string().describe("Session title (1-200 characters)"),
      requestId: z.string().describe("Stable client request ID required for idempotency"),
      model: modelRefInputSchema
        .optional()
        .describe("Optional verified catalog model selection"),
      agent: z.string().describe("Optional verified selectable agent ID").optional()
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false
    }
  },
  {
    name: "opencode_send_message",
    title: "Send async OpenCode message",
    description:
      "Accept a user message asynchronously in a scoped native OpenCode session. requestId is mandatory and maps deterministically to the native message ID; repeated compatible requests return the same acceptance, incompatible repeats are rejected. Sends explicit delivery=queue and resume=true, never steer; returns acceptance only, not the final answer. Allowed only for Gateway-managed sessions, explicit projects[].allowedSessionIds, or projects[].allowAllSessions: true; native OpenCode permissions are inherited and not matched by Gateway. Rejects active, pending-inbox, pending permission/form or uncertain history sessions with BUSY and serializes writes per session; protection does not extend to another Desktop process.",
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
  {
    name: "opencode_get_session_status",
    title: "Get OpenCode session task status",
    description:
      "Report a scoped session/task state with evidence: queued, running, waiting_permission, needs_input, succeeded, failed, interrupted, idle or unknown. Success/failure is correlated to the supplied native messageId via the following idle marker in native order, never a stale session outcome; session-wide state is not attributed to an older turn, and partial/unprovable history returns unknown. Optional waitMs performs bounded polling within limits; it never waits for the whole task runtime.",
    inputSchema: {
      projectId: z.string().describe("Configured Gateway project ID"),
      sessionId: z.string().describe("Native OpenCode session ID (ses...)"),
      messageId: z
        .string()
        .describe("Optional native message ID (msg...) to correlate")
        .optional(),
      waitMs: z
        .number()
        .describe("Optional bounded polling duration in ms (0-5000)")
        .optional()
    },
    annotations: { readOnlyHint: true, openWorldHint: false }
  },
  {
    name: "opencode_get_messages",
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
  {
    name: "opencode_abort",
    title: "Interrupt scoped OpenCode execution",
    description:
      "Request interruption of execution owned by this OpenCode server process for a scoped native session, always with resume=false. Requires the same managed-session, explicit projects[].allowedSessionIds, or projects[].allowAllSessions: true authorization and scope as writes; it does not allow interrupting foreign read-only sessions or override scope/provenance restrictions. This control operation is not blocked by the per-session write lock/guard; work in another process, including Desktop, is explicitly not affected. Permission/form approvals are not exposed.",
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
  {
    name: "opencode_capabilities",
    title: "Discover OpenCode models and agents",
    description:
      "Discover safe allowlisted model and agent availability for one configured project from the configured OpenCode backend. Gateway does not define or return a permission policy; OpenCode owns native permissions. Returns only bounded id/providerID/label/variant/availability DTOs; raw provider settings, credentials, headers, agent instructions and raw permission metadata are never exposed. Requires a scoped projectId and never changes global settings.",
    inputSchema: {
      projectId: z.string().describe("Configured Gateway project ID")
    },
    annotations: { readOnlyHint: true, openWorldHint: false }
  },
  {
    name: "opencode_set_model",
    title: "Switch model for an idle OpenCode session",
    description:
      "Explicitly switch the model and optional verified variant of one controlled idle session. Accepts only currently available non-deprecated catalog models and verified variants. The session must be Gateway-managed, explicitly listed in projects[].allowedSessionIds, or covered by projects[].allowAllSessions: true. Gateway inherits native OpenCode permissions and never edits session policy; tool arguments cannot change permissions. Requires an idle session (no active, inbox, pending permission/form or uncertain turn), shares the per-session write guard with other writes, performs read-only post-mutation verification and never auto-retries or changes global/Desktop settings.",
    inputSchema: {
      projectId: z.string().describe("Configured Gateway project ID"),
      sessionId: z.string().describe("Native OpenCode session ID (ses...)"),
      model: modelRefInputSchema.describe("Verified catalog model reference")
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false
    }
  },
  {
    name: "opencode_set_agent",
    title: "Switch agent for an idle OpenCode session",
    description:
      "Explicitly switch the agent of one controlled idle session to a currently available selectable non-hidden primary agent. The session must be Gateway-managed, explicitly listed in projects[].allowedSessionIds, or covered by projects[].allowAllSessions: true. Agent selection never bypasses native OpenCode permissions; Gateway does not edit session policy and no permissions argument is accepted. Requires an idle session, shares the per-session write guard with other writes, performs read-only post-mutation verification and never auto-retries or changes global/Desktop settings.",
    inputSchema: {
      projectId: z.string().describe("Configured Gateway project ID"),
      sessionId: z.string().describe("Native OpenCode session ID (ses...)"),
      agent: z
        .string()
        .describe("Verified selectable agent ID from opencode_capabilities")
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false
    }
  },
  {
    name: "opencode_list_permissions",
    title: "List pending permissions safely",
    description:
      "List a bounded, redacted, read-only safe view of pending permission requests owned by one scoped native OpenCode session. Only requestId, action, bounded resources and redacted message are returned; raw metadata, source, save modes, payloads and items owned by another session are omitted. This tool never approves, rejects or replies; human approval remains in the OpenCode UI and no always/remember/bulk approval is supported.",
    inputSchema: {
      projectId: z.string().describe("Configured Gateway project ID"),
      sessionId: z.string().describe("Native OpenCode session ID (ses...)")
    },
    annotations: { readOnlyHint: true, openWorldHint: false }
  },
  {
    name: "opencode_list_forms",
    title: "List pending forms safely",
    description:
      "List a bounded, redacted, read-only safe view of pending input forms owned by one scoped native OpenCode session. Only formId, redacted title and allowlisted field key/label/type/required are returned; metadata, defaults, options, external URLs, descriptions, extra payloads and items owned by another session are omitted. This tool never submits or approves form values; responses remain in the OpenCode UI.",
    inputSchema: {
      projectId: z.string().describe("Configured Gateway project ID"),
      sessionId: z.string().describe("Native OpenCode session ID (ses...)")
    },
    annotations: { readOnlyHint: true, openWorldHint: false }
  },
  {
    name: "opencode_get_diff",
    title: "Inspect one OpenCode session turn diff",
    description:
      "Read the bounded per-file diff of one concrete turn in a scoped native OpenCode session. from must reference a delivered user message in that session history; optional to extends through a later delivered user message of the same session. Returns only safe project-relative files with status, additions, deletions and redacted patches; paths are revalidated against the selected project (including deleted-file parents) and sensitive or unsafe paths are omitted explicitly. Patches are bounded and truncation/native incompleteness is reported. Read-only; no revert, stage, commit, push or arbitrary Git operation is exposed.",
    inputSchema: {
      projectId: z.string().describe("Configured Gateway project ID"),
      sessionId: z.string().describe("Native OpenCode session ID (ses...)"),
      from: z
        .string()
        .describe("Delivered native user message ID (msg...) identifying the turn"),
      to: z
        .string()
        .describe("Optional later delivered user message ID extending the diff range")
        .optional(),
      context: z
        .number()
        .describe("Optional unchanged context lines (integer 0-20; omit for full-file patches)")
        .optional()
    },
    annotations: { readOnlyHint: true, openWorldHint: false }
  },
  {
    name: "opencode_read_file",
    title: "Read bounded UTF-8 text from a scoped project file",
    description:
      "Read a bounded UTF-8 fragment of one regular text file by projectId and safe project-relative path. Paths are validated lexically and canonically inside the selected project (including original, canonical and intermediate symlink/junction components), checked against the default sensitive-path deny policy plus optional operator readDenyPatterns (.env secrets, private keys, credential files and .git internals are denied; .env.example-style demonstration files remain allowed), and rechecked around the bounded native backend Range read. The backend response must be a matching 206 with exact Content-Range, requested offset, file size, returned length and local file bytes; ignored/mismatched Range responses are rejected and 416 responses trigger a scope/size recheck. Binary, non-UTF-8, special-file and unsafe paths are rejected. Known secrets are redacted; if a known secret crosses the returned fragment boundary, the read fails closed with UNSUPPORTED instead of returning a partially redacted secret. This is not full DLP.",
    inputSchema: {
      projectId: z.string().describe("Configured Gateway project ID"),
      path: z.string().describe("Safe project-relative path using '/' separators"),
      offsetBytes: z
        .number()
        .describe(
          "Optional non-negative byte offset; aligned forward if inside a UTF-8 code point"
        )
        .optional(),
      maxBytes: z
        .number()
        .describe("Optional maximum UTF-8 bytes to return (1-16384, default 16384)")
        .optional()
    },
    annotations: { readOnlyHint: true, openWorldHint: false }
  },
  {
    name: "opencode_find_files",
    title: "Find files within a scoped project",
    description:
      "Search bounded project-relative file and directory paths inside one selected project by case-insensitive substring query. Traversal is a streaming bounded directory walk with depth, entry-count, time, result and serialized-result limits; unreadable directories, access errors and omitted subtrees are reported via truncated/limitations and never as a complete search. Every returned path is revalidated against the project and the same original/canonical/intermediate sensitive-path deny policy as file reading. Symlinks/junctions are never followed; links to sensitive targets are counted as omittedSensitive, other symlinks and registered nested projects are omitted. Results are relative only, deterministic and bounded, never include absolute paths.",
    inputSchema: {
      projectId: z.string().describe("Configured Gateway project ID"),
      query: z.string().describe("Case-insensitive substring (1-200 printable characters)"),
      type: z
        .enum(["file", "directory"])
        .describe("Optional entry type filter")
        .optional(),
      limit: z.number().describe("Maximum results (integer 1-50, default 20)").optional()
    },
    annotations: { readOnlyHint: true, openWorldHint: false }
  },
  {
    name: "opencode_vcs_status",
    title: "Inspect safe read-only VCS status for a project",
    description:
      "Return safe read-only Git status for one configured project: whether it is a Git repository, branch info, and a bounded list of changed project-relative files with status and staged/unstaged/untracked classification. Uses only an audited local Git invocation after a fail-closed metadata preflight; the native /api/vcs endpoints are not called. Repositories with configured filters, diff/merge drivers, includes, aliases, credentials, GPG/signing helpers, submodules, .gitmodules, unsafe attributes, nested/non-local .git metadata or incomplete safety scans return no files with explicit limitations. A resolved trusted absolute Git executable is used (project-local fake git binaries are ignored), with sanitized environment and global/system Git config disabled. Paths are revalidated inside the selected project against the original/canonical/intermediate sensitive-path policy; sensitive/unsafe/oversized paths are omitted explicitly. Supports normal repositories, linked worktrees and non-Git projects. Line stats are null with line_stats_unavailable, branch.default is null, and raw Git config, remotes, credentials and .git internals are never returned; no commit/push/stage/deploy mutation is exposed.",
    inputSchema: {
      projectId: z.string().describe("Configured Gateway project ID")
    },
    annotations: { readOnlyHint: true, openWorldHint: false }
  }
];

export const TOOL_DEFINITION_BY_NAME: ReadonlyMap<ToolName, ToolDefinition> = new Map(
  TOOL_DEFINITIONS.map((definition) => [definition.name, definition])
);

export function getToolDefinition(name: ToolName): ToolDefinition {
  const definition = TOOL_DEFINITION_BY_NAME.get(name);
  if (!definition) throw new Error(`Unknown tool definition: ${name}`);
  return definition;
}

export type LocalToolContractEntry = {
  name: ToolName;
  inputSchema: Record<string, unknown>;
  annotations: ToolAnnotations;
};

let cachedLocalContract: readonly LocalToolContractEntry[] | undefined;

export function getLocalToolContract(): readonly LocalToolContractEntry[] {
  if (cachedLocalContract) return cachedLocalContract;
  cachedLocalContract = TOOL_DEFINITIONS.map((definition) => {
    const normalized = objectFromShape(definition.inputSchema);
    return {
      name: definition.name,
      inputSchema: toJsonSchemaCompat(normalized, {
        strictUnions: true,
        pipeStrategy: "input"
      }) as Record<string, unknown>,
      annotations: definition.annotations
    };
  });
  return cachedLocalContract;
}

export function registerToolCatalog(
  server: McpServer,
  handlers: ToolHandlerMap,
  descriptionOverrides: Partial<Record<ToolName, string>> = {}
): void {
  for (const definition of TOOL_DEFINITIONS) {
    const handler = handlers[definition.name];
    server.registerTool(
      definition.name,
      {
        title: definition.title,
        description: descriptionOverrides[definition.name] ?? definition.description,
        inputSchema: definition.inputSchema,
        annotations: definition.annotations
      },
      async (args, extra) =>
        await safeTool(async () => await handler(args, extra))
    );
  }
}
