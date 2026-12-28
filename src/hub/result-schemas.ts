import { z } from "zod/v4";
import { PROJECT_ID_PATTERN } from "../security/projects.js";
import type { ProjectToolName } from "../mcp/catalog.js";

const MAX_TEXT_CHARS = 64 * 1024;
const MAX_PATH_CHARS = 4096;
const MAX_LIMITATION_CHARS = 512;
const MAX_CURSOR_CHARS = 256;
const MAX_ID_CHARS = 256;

const shortString = z.string().max(512);
const limitationString = z.string().max(MAX_LIMITATION_CHARS);
const idString = z.string().min(1).max(MAX_ID_CHARS);
const projectIdSchema = z.string().regex(PROJECT_ID_PATTERN);
const cursorSchema = idString.max(MAX_CURSOR_CHARS);
const nullableCursor = cursorSchema.nullable();
const limitationList = z.array(limitationString).max(64);
const modelRefSchema = z
  .object({
    id: z.string().min(1).max(256),
    providerID: z.string().min(1).max(256),
    variant: z.string().max(256).nullable()
  })
  .strict();
const publicSessionSchema = z
  .object({
    sessionId: idString,
    projectId: projectIdSchema,
    title: z.string().max(4096).nullable(),
    agent: z.string().max(256).nullable(),
    model: modelRefSchema.nullable(),
    archived: z.boolean(),
    time: z
      .object({
        created: z.number(),
        updated: z.number(),
        archived: z.number().nullable()
      })
      .strict()
  })
  .strict();

export const toolErrorSchema = z
  .object({
    code: z.enum([
      "VALIDATION",
      "AUTH",
      "SCOPE",
      "NOT_FOUND",
      "BUSY",
      "UPSTREAM_UNAVAILABLE",
      "TIMEOUT_OR_UNKNOWN",
      "PROTOCOL",
      "UNSUPPORTED",
      "UNKNOWN"
    ]),
    message: z.string().min(1).max(4096),
    retryable: z.boolean()
  })
  .strict();

export const toolErrorResultSchema = z
  .object({
    ok: z.literal(false),
    error: toolErrorSchema
  })
  .strict();

export const nodeHealthResultSchema = z
  .object({
    ok: z.literal(true),
    gateway: z
      .object({
        name: shortString,
        version: shortString
      })
      .strict(),
    authMode: z.enum(["bearer", "oauth2"]),
    backend: z
      .object({
        available: z.boolean(),
        compatible: z.boolean(),
        version: shortString.optional(),
        errorCode: shortString.optional()
      })
      .strict(),
    capabilities: z
      .array(
        z
          .object({
            id: shortString,
            available: z.boolean(),
            verification: shortString,
            scope: shortString
          })
          .strict()
      )
      .max(64),
    verification: z
      .object({
        windowsLive: z.array(shortString).max(64),
        ciOnly: z.array(shortString).max(64),
        pending: z.array(shortString).max(64)
      })
      .strict(),
    limitations: z.array(z.string().max(4096)).max(64),
    projectCount: z.number().int().min(0).max(1_000_000)
  })
  .strict();

export const nodeListProjectsResultSchema = z
  .object({
    projects: z
      .array(
        z
          .object({
            id: projectIdSchema,
            name: z.string().min(1).max(512),
            available: z.boolean()
          })
          .strict()
      )
      .max(256)
  })
  .strict();

const listSessionsSchema = z
  .object({
    projectId: projectIdSchema,
    sessions: z.array(publicSessionSchema).max(50),
    limit: z.number().int().min(1).max(50),
    returned: z.number().int().min(0).max(50),
    hasMore: z.boolean(),
    nextCursor: nullableCursor,
    previousCursor: nullableCursor
  })
  .strict()
  .refine((value) => value.returned === value.sessions.length, {
    message: "returned does not match sessions length"
  });

const getSessionSchema = z
  .object({
    projectId: projectIdSchema,
    session: publicSessionSchema
  })
  .strict();

const createSessionSchema = z
  .object({
    projectId: projectIdSchema,
    requestId: idString,
    session: publicSessionSchema
  })
  .strict();

const sendMessageSchema = z
  .object({
    projectId: projectIdSchema,
    sessionId: idString,
    requestId: idString,
    messageId: idString,
    accepted: z.literal(true),
    delivery: z.literal("queue"),
    resume: z.literal(true),
    reconciled: z.boolean()
  })
  .strict();

const statusSchema = z
  .object({
    projectId: projectIdSchema,
    sessionId: idString,
    targetMessageId: idString.nullable(),
    state: z.enum([
      "queued",
      "running",
      "waiting_permission",
      "needs_input",
      "succeeded",
      "failed",
      "interrupted",
      "idle",
      "unknown"
    ]),
    source: z.enum([
      "inbox",
      "active",
      "permission",
      "form",
      "idle_marker",
      "messages",
      "session",
      "limited",
      "unknown"
    ]),
    limitation: limitationString.nullable(),
    evidence: z
      .object({
        targetMessageId: idString.nullable(),
        assistantMessageId: idString.nullable(),
        idleMessageId: idString.nullable(),
        outcome: z.enum(["succeeded", "failed", "interrupted"]).nullable(),
        inboxCount: z.number().int().min(0),
        pendingPermissions: z.number().int().min(0),
        pendingForms: z.number().int().min(0),
        activeInProcess: z.boolean()
      })
      .strict(),
    polling: z
      .object({
        waitedMs: z.number().int().min(0),
        attempts: z.number().int().min(0),
        timedOut: z.boolean()
      })
      .strict()
  })
  .strict();

const historyMessageSchema = z
  .object({
    messageId: idString,
    role: z.enum(["user", "assistant"]),
    text: z.string().max(MAX_TEXT_CHARS),
    truncated: z.boolean(),
    time: z
      .object({
        created: z.number(),
        completed: z.number().nullable()
      })
      .strict(),
    agent: z.string().max(256).nullable(),
    model: modelRefSchema.nullable(),
    finish: z.string().max(256).nullable()
  })
  .strict();

const getMessagesSchema = z
  .object({
    projectId: projectIdSchema,
    sessionId: idString,
    filter: z.enum(["all", "user", "assistant"]),
    limit: z.number().int().min(1).max(50),
    returned: z.number().int().min(0).max(50),
    messages: z.array(historyMessageSchema).max(50),
    hasMore: z.boolean(),
    nextCursor: nullableCursor,
    previousCursor: nullableCursor,
    truncated: z.boolean(),
    limitation: limitationString.nullable()
  })
  .strict()
  .refine((value) => value.returned === value.messages.length, {
    message: "returned does not match messages length"
  });

const abortSchema = z
  .object({
    projectId: projectIdSchema,
    sessionId: idString,
    interrupted: z.boolean(),
    outcome: z.enum(["interrupted", "not_running"]),
    scopeWarning: z.string().min(1).max(4096)
  })
  .strict();

const capabilitiesSchema = z
  .object({
    projectId: projectIdSchema,
    models: z
      .array(
        z
          .object({
            id: z.string().max(256),
            providerID: z.string().max(256),
            label: z.string().max(1024),
            variants: z.array(z.string().max(256)).max(256),
            available: z.boolean()
          })
          .strict()
      )
      .max(4096),
    agents: z
      .array(
        z
          .object({
            id: z.string().max(256),
            label: z.string().max(1024),
            description: z.string().max(4096).nullable(),
            available: z.boolean()
          })
          .strict()
      )
      .max(2048)
  })
  .strict();

const setModelSchema = z
  .object({
    projectId: projectIdSchema,
    sessionId: idString,
    model: modelRefSchema,
    changed: z.boolean(),
    verified: z.literal(true),
    reconciled: z.boolean()
  })
  .strict();

const publicAgentSchema = z
  .object({
    id: z.string().max(256),
    label: z.string().max(1024),
    description: z.string().max(4096).nullable(),
    available: z.boolean()
  })
  .strict();

const setAgentSchema = z
  .object({
    projectId: projectIdSchema,
    sessionId: idString,
    agent: publicAgentSchema,
    changed: z.boolean(),
    verified: z.literal(true),
    reconciled: z.boolean()
  })
  .strict();

const permissionsSchema = z
  .object({
    projectId: projectIdSchema,
    sessionId: idString,
    permissions: z
      .array(
        z
          .object({
            requestId: idString,
            action: z.string().max(256),
            resources: z.array(z.string().max(4096)).max(20),
            message: z.string().max(4096).nullable()
          })
          .strict()
      )
      .max(50),
    returned: z.number().int().min(0).max(50),
    truncated: z.boolean()
  })
  .strict()
  .refine((value) => value.returned === value.permissions.length, {
    message: "returned does not match permissions length"
  });

const formsSchema = z
  .object({
    projectId: projectIdSchema,
    sessionId: idString,
    forms: z
      .array(
        z
          .object({
            formId: idString,
            title: z.string().max(1024),
            fields: z
              .array(
                z
                  .object({
                    key: z.string().max(256),
                    label: z.string().max(512),
                    type: z.string().max(128),
                    required: z.boolean()
                  })
                  .strict()
              )
              .max(20)
          })
          .strict()
      )
      .max(50),
    returned: z.number().int().min(0).max(50),
    truncated: z.boolean()
  })
  .strict()
  .refine((value) => value.returned === value.forms.length, {
    message: "returned does not match forms length"
  });

const diffSchema = z
  .object({
    projectId: projectIdSchema,
    sessionId: idString,
    fromMessageId: idString,
    toMessageId: idString.nullable(),
    context: z.number().int().min(0).max(20).nullable(),
    files: z
      .array(
        z
          .object({
            file: z.string().max(MAX_PATH_CHARS),
            status: z.enum(["added", "deleted", "modified"]),
            additions: z.number().int().min(0),
            deletions: z.number().int().min(0),
            patch: z.string().max(MAX_TEXT_CHARS),
            truncated: z.boolean()
          })
          .strict()
      )
      .max(50),
    returned: z.number().int().min(0).max(50),
    truncated: z.boolean(),
    omitted: z
      .object({
        unsafe: z.number().int().min(0),
        sensitive: z.number().int().min(0),
        limit: z.number().int().min(0)
      })
      .strict(),
    limitations: limitationList
  })
  .strict()
  .refine((value) => value.returned === value.files.length, {
    message: "returned does not match files length"
  });

const readFileSchema = z
  .object({
    projectId: projectIdSchema,
    path: z.string().max(MAX_PATH_CHARS),
    encoding: z.literal("utf8"),
    text: z.string().max(MAX_TEXT_CHARS),
    offsetBytes: z.number().int().min(0),
    nextOffsetBytes: z.number().int().min(0).nullable(),
    returnedBytes: z.number().int().min(0),
    totalBytes: z.number().int().min(0),
    truncated: z.boolean(),
    redacted: z.boolean(),
    limitation: limitationString.nullable()
  })
  .strict();

const findFilesSchema = z
  .object({
    projectId: projectIdSchema,
    query: z.string().max(512),
    type: z.enum(["file", "directory"]).nullable(),
    limit: z.number().int().min(1).max(50),
    results: z
      .array(
        z
          .object({
            path: z.string().max(MAX_PATH_CHARS),
            type: z.enum(["file", "directory"])
          })
          .strict()
      )
      .max(50),
    returned: z.number().int().min(0).max(50),
    truncated: z.boolean(),
    omittedSensitive: z.number().int().min(0),
    omittedUnsafe: z.number().int().min(0),
    limitations: limitationList
  })
  .strict()
  .refine((value) => value.returned === value.results.length, {
    message: "returned does not match results length"
  });

const vcsStatusSchema = z
  .object({
    projectId: projectIdSchema,
    isGitRepo: z.boolean(),
    provider: z.string().max(64).nullable(),
    branch: z
      .object({
        current: z.string().max(512).nullable(),
        default: z.null()
      })
      .strict(),
    files: z
      .array(
        z
          .object({
            file: z.string().max(MAX_PATH_CHARS),
            status: z.enum(["added", "deleted", "modified"]),
            additions: z.number().int().min(0).nullable(),
            deletions: z.number().int().min(0).nullable(),
            staged: z.boolean(),
            unstaged: z.boolean(),
            untracked: z.boolean()
          })
          .strict()
      )
      .max(50),
    returned: z.number().int().min(0).max(50),
    truncated: z.boolean(),
    omittedSensitive: z.number().int().min(0),
    omittedUnsafe: z.number().int().min(0),
    omittedLimit: z.number().int().min(0),
    limitations: limitationList
  })
  .strict()
  .refine((value) => value.returned === value.files.length, {
    message: "returned does not match files length"
  });

export const FORWARDED_TOOL_RESULT_SCHEMAS: Record<
  ProjectToolName,
  z.ZodType
> = {
  opencode_list_sessions: listSessionsSchema,
  opencode_get_session: getSessionSchema,
  opencode_create_session: createSessionSchema,
  opencode_send_message: sendMessageSchema,
  opencode_get_session_status: statusSchema,
  opencode_get_messages: getMessagesSchema,
  opencode_abort: abortSchema,
  opencode_capabilities: capabilitiesSchema,
  opencode_set_model: setModelSchema,
  opencode_set_agent: setAgentSchema,
  opencode_list_permissions: permissionsSchema,
  opencode_list_forms: formsSchema,
  opencode_get_diff: diffSchema,
  opencode_read_file: readFileSchema,
  opencode_find_files: findFilesSchema,
  opencode_vcs_status: vcsStatusSchema
};
