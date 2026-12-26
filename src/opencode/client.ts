import { z } from "zod/v4";
import {
  FetchSizeLimitError,
  FetchTimeoutError,
  FetchTransportError,
  fetchWithTimeout
} from "../server/fetch.js";

export const SUPPORTED_OPENCODE_VERSION = "2.6.7";
export const OPENCODE_RESPONSE_TOO_LARGE_MESSAGE =
  "OpenCode backend response exceeded the size limit";

const DEFAULT_TIMEOUT_MS = 15_000;
const MIN_BOUNDED_READ_RESPONSE_BYTES = 2048;

const DEFAULT_MAX_RESPONSE_BYTES = 128 * 1024;
// Real OpenCode 2.6.7 catalogs are much larger than ordinary API responses:
// /api/model carries provider/model metadata that is stripped before the safe
// MCP DTO is built (observed ~324 KiB for 394 models), while /api/agent is
// compact (observed ~8.8 KiB for 7 agents). Keep these endpoint-specific
// limits bounded and do not raise the global per-request limit.
export const MAX_MODEL_CATALOG_RESPONSE_BYTES = 1024 * 1024;
export const MAX_AGENT_CATALOG_RESPONSE_BYTES = 256 * 1024;
// A message page carries up to 50 full native records (including tool output),
// which routinely exceeds the global 128 KiB cap before adaptive pagination can
// help. Keep this endpoint-specific, finite, and far below unbounded history;
// the global limit for all other endpoints remains unchanged.
export const MAX_HISTORY_RESPONSE_BYTES = 512 * 1024;

export type OpencodeClientErrorCode =
  | "VALIDATION"
  | "AUTH"
  | "NOT_FOUND"
  | "BUSY"
  | "UNSUPPORTED"
  | "PROTOCOL"
  | "UPSTREAM_UNAVAILABLE"
  | "TIMEOUT_OR_UNKNOWN";

export class OpencodeClientError extends Error {
  readonly code: OpencodeClientErrorCode;
  readonly retryable: boolean;
  readonly httpStatus?: number;

  constructor(
    code: OpencodeClientErrorCode,
    message: string,
    options: { retryable?: boolean; httpStatus?: number } = {}
  ) {
    super(message);
    this.name = "OpencodeClientError";
    this.code = code;
    this.retryable = options.retryable ?? false;
    if (options.httpStatus !== undefined) this.httpStatus = options.httpStatus;
  }
}

export type OpencodeClientOptions = {
  baseUrl: string;
  username?: string;
  password?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  maxResponseBytes?: number;
};

export type OpencodeQueryValue = string | number | boolean | undefined;

export type OpencodeRequestOptions<T> = {
  method?: "GET" | "POST" | "PATCH" | "DELETE";
  path: string;
  query?: Record<string, OpencodeQueryValue>;
  location?: string;
  body?: unknown;
  expectStatus?: number | number[];
  deadlineAt?: number;
  maxResponseBytes?: number;
  decode?: (value: unknown) => T;
};

export type OpencodeCallContext = {
  deadlineAt?: number;
};

export type OpencodeServerInfo = {
  version: string;
  capabilities: { persistentPty: boolean | null } | null;
};

const serverInfoSchema = z
  .object({
    version: z.string().min(1),
    pid: z.number().int().nonnegative(),
    hostname: z.string().nullable().optional(),
    urls: z.array(z.string()),
    paths: z
      .object({
        tmp: z.string()
      })
      .strict(),
    capabilities: z
      .object({
        persistentPty: z.boolean().nullable().optional()
      })
      .strict()
      .nullable()
      .optional()
  })
  .strict();

const sessionIdSchema = z.string().regex(/^ses/);
const locationRefSchema = z.object({ directory: z.string() }).strict();
const modelRefSchema = z
  .object({
    id: z.string(),
    providerID: z.string(),
    variant: z.string().optional()
  })
  .strict();
const permissionRuleSchema = z
  .object({
    action: z.string(),
    resource: z.string(),
    effect: z.enum(["allow", "deny", "ask"])
  })
  .strict();
export type OpencodePermissionRule = z.infer<typeof permissionRuleSchema>;
const fileDiffSchema = z
  .object({
    file: z.string(),
    patch: z.string(),
    additions: z.number().int().nonnegative(),
    deletions: z.number().int().nonnegative(),
    status: z.enum(["added", "deleted", "modified"]),
    more: z.literal(true).optional()
  })
  .strict();
const sessionForkBoundarySchema = z.union([
  z
    .object({
      type: z.literal("before"),
      messageID: z.string().regex(/^msg_/)
    })
    .strict(),
  z
    .object({
      type: z.literal("through"),
      messageID: z.string().regex(/^msg_/)
    })
    .strict()
]);
const sessionRevertSchema = z
  .object({
    messageID: z.string().regex(/^msg_/),
    partID: z.string().optional(),
    snapshot: z.string().optional(),
    files: z.array(fileDiffSchema).optional()
  })
  .strict();
const sessionSchema = z
  .object({
    id: sessionIdSchema,
    parentID: sessionIdSchema.optional(),
    fork: z
      .object({
        sessionID: sessionIdSchema,
        boundary: sessionForkBoundarySchema
      })
      .strict()
      .optional(),
    projectID: z.string(),
    agent: z.string().optional(),
    model: modelRefSchema.optional(),
    cost: z.number(),
    tokens: z
      .object({
        input: z.number(),
        output: z.number(),
        reasoning: z.number(),
        cache: z.object({ read: z.number(), write: z.number() }).strict()
      })
      .strict(),
    outcome: z.enum(["succeeded", "failed", "interrupted"]).optional(),
    time: z
      .object({
        created: z.number(),
        updated: z.number(),
        busy: z.number().optional(),
        idle: z.number().optional(),
        viewed: z.number().optional(),
        archived: z.number().optional()
      })
      .strict(),
    title: z.string().optional(),
    subpath: z.string().optional(),
    metadata: z.record(z.string(), z.unknown()).optional(),
    permissions: z.array(permissionRuleSchema).optional(),
    revert: sessionRevertSchema.optional(),
    location: locationRefSchema
  })
  .strict();

const sessionsCursorSchema = z
  .object({
    previous: z.string().nullable(),
    next: z.string().nullable()
  })
  .strict();

const sessionEnvelopeSchema = z.object({ data: sessionSchema }).strict();
const sessionListEnvelopeSchema = z
  .object({
    data: z.array(sessionSchema),
    cursor: sessionsCursorSchema
  })
  .strict();

const locationSwitchEventSchema = z
  .object({
    id: z.string().regex(/^msg_/),
    metadata: z.record(z.string(), z.unknown()).optional(),
    time: z.object({ created: z.number() }).strict(),
    type: z.literal("location-switched"),
    projectID: z.string().optional(),
    subpath: z.string().optional(),
    location: locationRefSchema,
    previous: z
      .object({
        location: locationRefSchema,
        projectID: z.string().optional(),
        subpath: z.string().optional()
      })
      .strict()
      .nullable()
  })
  .strict();

const locationSwitchEnvelopeSchema = z
  .object({
    data: z.array(locationSwitchEventSchema),
    cursor: sessionsCursorSchema
  })
  .strict();

const messageIdSchema = z.string().regex(/^msg_/);
const tokenUsageSchema = z
  .object({
    input: z.number(),
    output: z.number(),
    reasoning: z.number(),
    cache: z.object({ read: z.number(), write: z.number() }).strict()
  })
  .strict();
const inboxUserPayloadSchema = z
  .object({
    text: z.string(),
    files: z.array(z.unknown()).optional(),
    agents: z.array(z.unknown()).optional(),
    skills: z.array(z.unknown()).optional(),
    metadata: z.record(z.string(), z.unknown()).optional()
  })
  .strict();
const inboxUserSchema = z
  .object({
    id: messageIdSchema,
    sessionID: sessionIdSchema,
    time: z.object({ created: z.number() }).strict(),
    type: z.literal("user"),
    payload: inboxUserPayloadSchema,
    delivery: z.enum(["steer", "queue"])
  })
  .strict();
const promptEnvelopeSchema = z.object({ data: inboxUserSchema }).strict();
const inboxOtherSchema = z
  .object({
    id: messageIdSchema,
    sessionID: sessionIdSchema,
    time: z.object({ created: z.number() }).passthrough(),
    type: z.enum(["synthetic", "compaction", "move"])
  })
  .passthrough();
const inboxEnvelopeSchema = z
  .object({ data: z.array(z.union([inboxUserSchema, inboxOtherSchema])) })
  .strict();

const messageUserSchema = z
  .object({
    id: messageIdSchema,
    metadata: z.record(z.string(), z.unknown()).optional(),
    time: z.object({ created: z.number() }).strict(),
    text: z.string(),
    files: z.array(z.unknown()).optional(),
    agents: z.array(z.unknown()).optional(),
    skills: z.array(z.unknown()).optional(),
    type: z.literal("user")
  })
  .strict();
const assistantTextPartSchema = z
  .object({
    type: z.literal("text"),
    text: z.string(),
    native: z.record(z.string(), z.unknown()).optional()
  })
  .strict();
const assistantReasoningPartSchema = z
  .object({
    type: z.literal("reasoning"),
    text: z.string(),
    native: z.record(z.string(), z.unknown()).optional(),
    time: z
      .object({ created: z.number(), completed: z.number().optional() })
      .strict()
      .optional()
  })
  .strict();
const assistantToolPartSchema = z
  .object({
    type: z.literal("tool"),
    id: z.string(),
    name: z.string(),
    executed: z.boolean().optional(),
    native: z.record(z.string(), z.unknown()).optional(),
    state: z.unknown(),
    time: z
      .object({
        created: z.number(),
        ran: z.number().optional(),
        completed: z.number().optional()
      })
      .strict()
  })
  .strict();
const assistantMessageSchema = z
  .object({
    id: messageIdSchema,
    metadata: z.record(z.string(), z.unknown()).optional(),
    time: z
      .object({
        created: z.number(),
        firstToken: z.number().optional(),
        streamed: z.number().optional(),
        completed: z.number().optional()
      })
      .strict(),
    type: z.literal("assistant"),
    agent: z.string(),
    model: modelRefSchema,
    credentialID: z.string().optional(),
    content: z.array(
      z.union([
        assistantTextPartSchema,
        assistantReasoningPartSchema,
        assistantToolPartSchema
      ])
    ),
    snapshot: z
      .object({
        start: z.string().optional(),
        end: z.string().optional(),
        files: z.array(z.string()).optional()
      })
      .strict()
      .optional(),
    finish: z
      .enum(["stop", "length", "tool-calls", "content-filter", "error", "unknown"])
      .optional(),
    rawFinish: z.string().optional(),
    native: z.record(z.string(), z.unknown()).optional(),
    cost: z.number().optional(),
    tokens: tokenUsageSchema.optional(),
    error: z.record(z.string(), z.unknown()).optional(),
    retry: z.record(z.string(), z.unknown()).optional()
  })
  .strict();
const otherMessageSchema = z
  .object({
    id: messageIdSchema,
    time: z.object({ created: z.number() }).passthrough(),
    type: z.enum([
      "agent-switched",
      "model-switched",
      "location-switched",
      "synthetic",
      "system",
      "skill",
      "shell",
      "compaction",
      "idle"
    ])
  })
  .passthrough();
const messageSchema = z.union([
  messageUserSchema,
  assistantMessageSchema,
  otherMessageSchema
]);
const messagesEnvelopeSchema = z
  .object({
    data: z.array(messageSchema),
    cursor: sessionsCursorSchema
  })
  .strict();
const messageEnvelopeSchema = z.object({ data: messageSchema }).strict();
const activeEnvelopeSchema = z
  .object({
    data: z.record(
      z.string().regex(/^ses[A-Za-z0-9._-]*$/),
      z.object({ type: z.literal("running") }).strict()
    )
  })
  .strict();
const permissionRequestSchema = z
  .object({
    id: z.string(),
    sessionID: sessionIdSchema,
    action: z.string(),
    resources: z.array(z.string()),
    save: z.array(z.string()).optional(),
    metadata: z.record(z.string(), z.unknown()).optional(),
    source: z.unknown().optional(),
    message: z.string().optional()
  })
  .strict();
const permissionEnvelopeSchema = z
  .object({ data: z.array(permissionRequestSchema) })
  .strict();
const formInfoSchema = z
  .object({
    id: z.string(),
    sessionID: sessionIdSchema,
    title: z.string(),
    metadata: z.record(z.string(), z.unknown()).optional(),
    fields: z.array(z.unknown())
  })
  .strict();
const formEnvelopeSchema = z.object({ data: z.array(formInfoSchema) }).strict();
const interruptResponseSchema = z.object({ interrupted: z.boolean() }).strict();

const modelVariantSchema = z
  .object({
    id: z.string(),
    settings: z.record(z.string(), z.unknown()).optional(),
    headers: z.record(z.string(), z.string()).optional(),
    body: z.record(z.string(), z.unknown()).optional()
  })
  .strict();
const modelInfoSchema = z
  .object({
    id: z.string(),
    modelID: z.string(),
    providerID: z.string(),
    canonical: z.string().optional(),
    type: z.string().optional(),
    family: z.string().optional(),
    name: z.string(),
    compatibility: z.unknown().optional(),
    package: z.string().optional(),
    realtime: z.unknown().optional(),
    settings: z.record(z.string(), z.unknown()).optional(),
    headers: z.record(z.string(), z.string()).optional(),
    body: z.record(z.string(), z.unknown()).optional(),
    capabilities: z
      .object({
        tools: z.boolean(),
        input: z.array(z.string()),
        output: z.array(z.string()),
        temperature: z.boolean().optional(),
        freeform: z.array(z.unknown()).optional()
      })
      .strict(),
    variants: z.array(modelVariantSchema),
    experimental: z.record(z.string(), z.unknown()).optional(),
    time: z.object({ released: z.number() }).strict(),
    cost: z.array(z.unknown()),
    status: z.enum(["alpha", "beta", "deprecated", "active"]),
    enabled: z.boolean(),
    limit: z
      .object({
        context: z.number(),
        output: z.number(),
        input: z.number().optional()
      })
      .strict()
  })
  .strict();
const modelListEnvelopeSchema = z
  .object({
    location: locationRefSchema,
    data: z.array(modelInfoSchema)
  })
  .strict();

const agentInfoSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    model: modelRefSchema.optional(),
    request: z.record(z.string(), z.unknown()),
    system: z.string().optional(),
    instructions: z
      .union([
        z.string(),
        z
          .object({
            selected: z.string(),
            unselected: z.string()
          })
          .strict()
      ])
      .optional(),
    description: z.string().optional(),
    mode: z.enum(["subagent", "primary", "all"]),
    hidden: z.boolean(),
    color: z.unknown().optional(),
    steps: z.number().optional(),
    permissions: z.array(permissionRuleSchema)
  })
  .strict();
const agentListEnvelopeSchema = z
  .object({
    location: locationRefSchema,
    data: z.array(agentInfoSchema)
  })
  .strict();

const vcsInfoSchema = z
  .object({
    provider: z.string().optional(),
    branch: z
      .object({
        current: z.string().optional(),
        default: z.string().optional()
      })
      .strict()
  })
  .strict();
const vcsStatusSchema = z
  .object({
    file: z.string(),
    additions: z.number().int().nonnegative(),
    deletions: z.number().int().nonnegative(),
    status: z.enum(["added", "deleted", "modified"])
  })
  .strict();
const diffEnvelopeSchema = z.object({ data: z.array(fileDiffSchema) }).strict();
const vcsInfoEnvelopeSchema = z
  .object({ location: locationRefSchema, data: vcsInfoSchema })
  .strict();
const vcsStatusEnvelopeSchema = z
  .object({ location: locationRefSchema, data: z.array(vcsStatusSchema) })
  .strict();

export type OpencodeModelInfo = z.infer<typeof modelInfoSchema>;
export type OpencodeAgentInfo = z.infer<typeof agentInfoSchema>;
export type OpencodeFileDiff = z.infer<typeof fileDiffSchema>;
export type OpencodeVcsFileStatus = z.infer<typeof vcsStatusSchema>;
export type OpencodeVcsInfo = z.infer<typeof vcsInfoSchema>;
export type OpencodeFileReadResult = {
  status: 200 | 206 | 416;
  data: Buffer;
  contentRange: string | null;
};

export type OpencodePermissionItem = {
  id: string;
  sessionID: string;
  action: string;
  resources: string[];
  message: string | null;
  detailsOmitted: boolean;
};

export type OpencodeFormItem = {
  id: string;
  sessionID: string;
  title: string;
  fields: Array<{
    key: string;
    label: string;
    type: string;
    required: boolean;
  }>;
  detailsOmitted: boolean;
};

export type OpencodeInboxUser = {
  id: string;
  sessionID: string;
  created: number;
  type: "user";
  text: string;
  delivery: "steer" | "queue";
};

export type OpencodeInboxItem =
  | OpencodeInboxUser
  | {
      id: string;
      sessionID: string;
      created: number;
      type: "synthetic" | "compaction" | "move";
    };

export type OpencodePromptInput = {
  id: string;
  text: string;
  delivery: "steer" | "queue";
  resume: boolean;
};

export type OpencodeMessage = z.infer<typeof messageSchema>;

export type OpencodeMessageListResult = {
  messages: OpencodeMessage[];
  cursor: { previous: string | null; next: string | null };
};

export type OpencodeSession = z.infer<typeof sessionSchema>;
export type OpencodeLocationSwitchEvent = z.infer<typeof locationSwitchEventSchema>;

export type OpencodeSessionListOptions = {
  directory: string;
  limit?: number;
  search?: string;
  cursor?: string;
};

export type OpencodeSessionListResult = {
  sessions: OpencodeSession[];
  cursor: { previous: string | null; next: string | null };
};

export type OpencodeCreateSessionInput = {
  id: string;
  title?: string;
  location: { directory: string };
  metadata?: Record<string, unknown>;
  agent?: string;
  model?: { providerID: string; id: string; variant?: string };
};

export type OpencodeLocationSwitchListResult = {
  events: OpencodeLocationSwitchEvent[];
  cursor: { previous: string | null; next: string | null };
};

function clientError(
  code: OpencodeClientErrorCode,
  message: string,
  options: { retryable?: boolean; httpStatus?: number } = {}
): OpencodeClientError {
  return new OpencodeClientError(code, message, options);
}

function errorForStatus(status: number): OpencodeClientError {
  if (status === 400 || status === 422) {
    return clientError("VALIDATION", `OpenCode backend rejected the request (HTTP ${status})`, {
      httpStatus: status
    });
  }
  if (status === 401 || status === 403) {
    return clientError("AUTH", `OpenCode backend authentication failed (HTTP ${status})`, {
      httpStatus: status
    });
  }
  if (status === 404) {
    return clientError("NOT_FOUND", `OpenCode backend resource was not found (HTTP ${status})`, {
      httpStatus: status
    });
  }
  if (status === 409) {
    return clientError(
      "BUSY",
      `OpenCode backend reported a conflict or busy state (HTTP ${status})`,
      { httpStatus: status }
    );
  }
  if (status === 429 || status === 502 || status === 503 || status === 504) {
    return clientError(
      "UPSTREAM_UNAVAILABLE",
      `OpenCode backend is temporarily unavailable (HTTP ${status})`,
      { retryable: true, httpStatus: status }
    );
  }
  if (status >= 500) {
    return clientError(
      "UPSTREAM_UNAVAILABLE",
      `OpenCode backend request failed (HTTP ${status})`,
      { retryable: true, httpStatus: status }
    );
  }
  if (status === 204) {
    return clientError("PROTOCOL", "OpenCode backend returned an unexpected empty response", {
      httpStatus: status
    });
  }
  return clientError("PROTOCOL", `OpenCode backend returned an unexpected HTTP status (${status})`, {
    httpStatus: status
  });
}

function validatePath(path: string): void {
  if (
    typeof path !== "string" ||
    !path.startsWith("/api/") ||
    path.includes("?") ||
    path.includes("#") ||
    path.includes("\\") ||
    /[\0\r\n]/.test(path)
  ) {
    throw clientError("VALIDATION", "OpenCode operation path must be a safe /api/ path");
  }
  const segments = path.split("/").slice(2);
  if (segments.length === 0 || segments.some((segment) => segment.length === 0)) {
    throw clientError("VALIDATION", "OpenCode operation path must not contain empty segments");
  }
  for (const segment of segments) {
    let decoded = segment;
    for (let pass = 0; pass < 4; pass += 1) {
      let next: string;
      try {
        next = decodeURIComponent(decoded);
      } catch {
        throw clientError("VALIDATION", "OpenCode operation path has invalid percent-encoding");
      }
      if (
        next === "." ||
        next === ".." ||
        /[\/\\\0\r\n]/.test(next) ||
        next.length === 0
      ) {
        throw clientError("VALIDATION", "OpenCode operation path contains an unsafe segment");
      }
      if (next === decoded) break;
      decoded = next;
      if (pass === 3) {
        throw clientError("VALIDATION", "OpenCode operation path encoding is ambiguous");
      }
    }
  }
}

export class OpencodeClient {
  private readonly baseUrl: string;
  private readonly username: string;
  private readonly password?: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly maxResponseBytes: number;

  constructor(options: OpencodeClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.username = options.username ?? "opencode";
    this.password = options.password;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.maxResponseBytes = options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
  }

  async request<T>(options: OpencodeRequestOptions<T>): Promise<T> {
    validatePath(options.path);
    const method = options.method ?? "GET";
    if (!["GET", "POST", "PATCH", "DELETE"].includes(method)) {
      throw clientError("VALIDATION", "Unsupported OpenCode request method");
    }

    const url = new URL(`${this.baseUrl}${options.path}`);
    if (url.pathname !== options.path) {
      throw clientError("VALIDATION", "OpenCode operation path was altered by URL normalization");
    }
    if (options.query) {
      for (const key of Object.keys(options.query)) {
        const normalized = key.toLowerCase();
        if (normalized === "location" || normalized.startsWith("location[")) {
          throw clientError(
            "VALIDATION",
            "Query parameters cannot override the operation-controlled location"
          );
        }
      }
    }
    if (options.location !== undefined) {
      url.searchParams.set("location[directory]", options.location);
    }
    if (options.query) {
      for (const [key, value] of Object.entries(options.query)) {
        if (value !== undefined) url.searchParams.set(key, String(value));
      }
    }

    const headers: Record<string, string> = { Accept: "application/json" };
    if (this.password) {
      const basic = Buffer.from(`${this.username}:${this.password}`, "utf8").toString("base64");
      headers.Authorization = `Basic ${basic}`;
    }
    let body: string | undefined;
    if (options.body !== undefined) {
      headers["Content-Type"] = "application/json";
      body = JSON.stringify(options.body);
    }

    let timeoutMs = this.timeoutMs;
    if (options.deadlineAt !== undefined) {
      const remaining = options.deadlineAt - Date.now();
      if (remaining <= 0) {
        throw clientError("TIMEOUT_OR_UNKNOWN", "OpenCode backend request timed out", {
          retryable: true
        });
      }
      timeoutMs = Math.min(timeoutMs, remaining);
    }

    let response: Response;
    try {
      response = await fetchWithTimeout(
        url.toString(),
        {
          method,
          headers,
          ...(body !== undefined ? { body } : {}),
          redirect: "manual"
        },
        timeoutMs,
        options.maxResponseBytes ?? this.maxResponseBytes,
        this.fetchImpl
      );
    } catch (error) {
      if (error instanceof FetchTimeoutError) {
        throw clientError("TIMEOUT_OR_UNKNOWN", "OpenCode backend request timed out", {
          retryable: true
        });
      }
      if (error instanceof FetchSizeLimitError) {
        throw clientError("PROTOCOL", OPENCODE_RESPONSE_TOO_LARGE_MESSAGE);
      }
      throw clientError("UPSTREAM_UNAVAILABLE", "OpenCode backend is unavailable", {
        retryable: true
      });
    }

    if (response.status >= 300 && response.status < 400) {
      throw clientError("PROTOCOL", "OpenCode backend redirects are not allowed", {
        httpStatus: response.status
      });
    }

    const expected = Array.isArray(options.expectStatus)
      ? options.expectStatus
      : [options.expectStatus ?? 200];
    if (!expected.includes(response.status)) {
      throw errorForStatus(response.status);
    }
    if (response.status === 204) {
      return undefined as T;
    }

    const contentType = response.headers.get("content-type") ?? "";
    if (!contentType.toLowerCase().includes("application/json")) {
      throw clientError("PROTOCOL", "OpenCode backend returned a non-JSON response");
    }
    const text = await response.text();
    if (text.length === 0) {
      throw clientError("PROTOCOL", "OpenCode backend returned an empty response");
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text) as unknown;
    } catch {
      throw clientError("PROTOCOL", "OpenCode backend returned invalid JSON");
    }
    if (!options.decode) return parsed as T;
    try {
      return options.decode(parsed);
    } catch (error) {
      if (error instanceof OpencodeClientError) throw error;
      throw clientError("PROTOCOL", "OpenCode backend response did not match the expected contract");
    }
  }

  async getInfo(context: OpencodeCallContext = {}): Promise<OpencodeServerInfo> {
    const info = await this.request({
      method: "GET",
      path: "/api/info",
      expectStatus: 200,
      ...(context.deadlineAt !== undefined ? { deadlineAt: context.deadlineAt } : {}),
      decode: (value) => serverInfoSchema.parse(value)
    });
    if (info.version !== SUPPORTED_OPENCODE_VERSION) {
      throw clientError(
        "UNSUPPORTED",
        `Unsupported OpenCode version; Gateway requires ${SUPPORTED_OPENCODE_VERSION}`
      );
    }
    return {
      version: info.version,
      capabilities: info.capabilities
        ? { persistentPty: info.capabilities.persistentPty ?? null }
        : null
    };
  }

  async listSessions(
    options: OpencodeSessionListOptions,
    context: OpencodeCallContext = {}
  ): Promise<OpencodeSessionListResult> {
    const query: Record<string, OpencodeQueryValue> = {
      directory: options.directory,
      ...(options.limit !== undefined ? { limit: options.limit } : {}),
      ...(options.search ? { search: options.search } : {}),
      ...(options.cursor ? { cursor: options.cursor } : {})
    };
    const result = await this.request({
      method: "GET",
      path: "/api/session",
      query,
      expectStatus: 200,
      ...(context.deadlineAt !== undefined ? { deadlineAt: context.deadlineAt } : {}),
      decode: (value) => sessionListEnvelopeSchema.parse(value)
    });
    return { sessions: result.data, cursor: result.cursor };
  }

  async createSession(
    input: OpencodeCreateSessionInput,
    context: OpencodeCallContext = {}
  ): Promise<OpencodeSession> {
    const body = {
      id: input.id,
      ...(input.title !== undefined ? { title: input.title } : {}),
      location: { directory: input.location.directory },
      ...(input.agent !== undefined ? { agent: input.agent } : {}),
      ...(input.model !== undefined
        ? {
            model: {
              providerID: input.model.providerID,
              id: input.model.id,
              ...(input.model.variant !== undefined ? { variant: input.model.variant } : {})
            }
          }
        : {}),
      ...(input.metadata !== undefined ? { metadata: input.metadata } : {})
    };
    const result = await this.request({
      method: "POST",
      path: "/api/session",
      body,
      expectStatus: 200,
      ...(context.deadlineAt !== undefined ? { deadlineAt: context.deadlineAt } : {}),
      decode: (value) => sessionEnvelopeSchema.parse(value)
    });
    return result.data;
  }

  async updateSessionPermissions(
    sessionId: string,
    permissions: OpencodePermissionRule[],
    context: OpencodeCallContext = {}
  ): Promise<void> {
    await this.request({
      method: "PATCH",
      path: `/api/session/${encodeURIComponent(sessionId)}`,
      body: { permissions },
      expectStatus: 204,
      ...(context.deadlineAt !== undefined ? { deadlineAt: context.deadlineAt } : {})
    });
  }

  async getSession(
    sessionId: string,
    context: OpencodeCallContext = {}
  ): Promise<OpencodeSession> {
    const result = await this.request({
      method: "GET",
      path: `/api/session/${encodeURIComponent(sessionId)}`,
      expectStatus: 200,
      ...(context.deadlineAt !== undefined ? { deadlineAt: context.deadlineAt } : {}),
      decode: (value) => sessionEnvelopeSchema.parse(value)
    });
    return result.data;
  }

  async listLocationSwitchedEvents(
    sessionId: string,
    options: { limit?: number; cursor?: string } = {},
    context: OpencodeCallContext = {}
  ): Promise<OpencodeLocationSwitchListResult> {
    const query: Record<string, OpencodeQueryValue> = {
      type: "location-switched",
      limit: options.limit ?? 50,
      ...(options.cursor ? { cursor: options.cursor } : {})
    };
    const result = await this.request({
      method: "GET",
      path: `/api/session/${encodeURIComponent(sessionId)}/message`,
      query,
      expectStatus: 200,
      ...(context.deadlineAt !== undefined ? { deadlineAt: context.deadlineAt } : {}),
      decode: (value) => locationSwitchEnvelopeSchema.parse(value)
    });
    return { events: result.data, cursor: result.cursor };
  }

  async sendPrompt(
    sessionId: string,
    input: OpencodePromptInput,
    context: OpencodeCallContext = {}
  ): Promise<OpencodeInboxUser> {
    const result = await this.request({
      method: "POST",
      path: `/api/session/${encodeURIComponent(sessionId)}/prompt`,
      body: {
        id: input.id,
        text: input.text,
        delivery: input.delivery,
        resume: input.resume
      },
      expectStatus: 200,
      ...(context.deadlineAt !== undefined ? { deadlineAt: context.deadlineAt } : {}),
      decode: (value) => promptEnvelopeSchema.parse(value)
    });
    return {
      id: result.data.id,
      sessionID: result.data.sessionID,
      created: result.data.time.created,
      type: "user",
      text: result.data.payload.text,
      delivery: result.data.delivery
    };
  }

  async listInbox(
    sessionId: string,
    context: OpencodeCallContext = {}
  ): Promise<OpencodeInboxItem[]> {
    const result = await this.request({
      method: "GET",
      path: `/api/session/${encodeURIComponent(sessionId)}/inbox`,
      expectStatus: 200,
      ...(context.deadlineAt !== undefined ? { deadlineAt: context.deadlineAt } : {}),
      decode: (value) => inboxEnvelopeSchema.parse(value)
    });
    return result.data.map((item) => {
      if (item.type === "user") {
        return {
          id: item.id,
          sessionID: item.sessionID,
          created: item.time.created,
          type: "user",
          text: item.payload.text,
          delivery: item.delivery
        };
      }
      return {
        id: item.id,
        sessionID: item.sessionID,
        created: item.time.created,
        type: item.type
      };
    });
  }

  async listMessages(
    sessionId: string,
    options: {
      limit?: number;
      order?: "asc" | "desc";
      cursor?: string;
      type?: string;
    } = {},
    context: OpencodeCallContext = {}
  ): Promise<OpencodeMessageListResult> {
    const query: Record<string, OpencodeQueryValue> = {
      ...(options.limit !== undefined ? { limit: options.limit } : {}),
      ...(options.order !== undefined ? { order: options.order } : {}),
      ...(options.cursor !== undefined ? { cursor: options.cursor } : {}),
      ...(options.type !== undefined ? { type: options.type } : {})
    };
    const result = await this.request({
      method: "GET",
      path: `/api/session/${encodeURIComponent(sessionId)}/message`,
      query,
      expectStatus: 200,
      maxResponseBytes: MAX_HISTORY_RESPONSE_BYTES,
      ...(context.deadlineAt !== undefined ? { deadlineAt: context.deadlineAt } : {}),
      decode: (value) => messagesEnvelopeSchema.parse(value)
    });
    return { messages: result.data, cursor: result.cursor };
  }

  async getMessage(
    sessionId: string,
    messageId: string,
    context: OpencodeCallContext = {}
  ): Promise<OpencodeMessage> {
    const result = await this.request({
      method: "GET",
      path: `/api/session/${encodeURIComponent(sessionId)}/message/${encodeURIComponent(messageId)}`,
      expectStatus: 200,
      ...(context.deadlineAt !== undefined ? { deadlineAt: context.deadlineAt } : {}),
      decode: (value) => messageEnvelopeSchema.parse(value)
    });
    return result.data;
  }

  async getActiveSessionIds(context: OpencodeCallContext = {}): Promise<string[]> {
    const result = await this.request({
      method: "GET",
      path: "/api/session/active",
      expectStatus: 200,
      ...(context.deadlineAt !== undefined ? { deadlineAt: context.deadlineAt } : {}),
      decode: (value) => activeEnvelopeSchema.parse(value)
    });
    return Object.keys(result.data).sort();
  }

  async listPermissions(
    sessionId: string,
    context: OpencodeCallContext = {}
  ): Promise<OpencodePermissionItem[]> {
    const result = await this.request({
      method: "GET",
      path: `/api/session/${encodeURIComponent(sessionId)}/permission`,
      expectStatus: 200,
      ...(context.deadlineAt !== undefined ? { deadlineAt: context.deadlineAt } : {}),
      decode: (value) => permissionEnvelopeSchema.parse(value)
    });
    return result.data.map((item) => ({
      id: item.id,
      sessionID: item.sessionID,
      action: item.action,
      resources: [...item.resources],
      message: item.message ?? null,
      detailsOmitted:
        item.save !== undefined ||
        item.metadata !== undefined ||
        item.source !== undefined
    }));
  }

  async listForms(
    sessionId: string,
    context: OpencodeCallContext = {}
  ): Promise<OpencodeFormItem[]> {
    const result = await this.request({
      method: "GET",
      path: `/api/session/${encodeURIComponent(sessionId)}/form`,
      expectStatus: 200,
      ...(context.deadlineAt !== undefined ? { deadlineAt: context.deadlineAt } : {}),
      decode: (value) => formEnvelopeSchema.parse(value)
    });
    return result.data.map((form) => {
      let detailsOmitted = form.metadata !== undefined;
      const safeFieldKeys = new Set(["key", "title", "type", "required"]);
      const fields = form.fields.map((rawField) => {
        if (!rawField || typeof rawField !== "object" || Array.isArray(rawField)) {
          throw clientError("PROTOCOL", "OpenCode backend returned an invalid form field");
        }
        const field = rawField as Record<string, unknown>;
        if (
          Object.keys(field).some((key) => !safeFieldKeys.has(key))
        ) {
          detailsOmitted = true;
        }
        if (typeof field.key !== "string" || typeof field.type !== "string") {
          throw clientError("PROTOCOL", "OpenCode backend returned an invalid form field");
        }
        return {
          key: field.key,
          label: typeof field.title === "string" ? field.title : field.key,
          type: field.type,
          required: field.required === true
        };
      });
      return {
        id: form.id,
        sessionID: form.sessionID,
        title: form.title,
        fields,
        detailsOmitted
      };
    });
  }

  async listModels(
    directory: string,
    context: OpencodeCallContext = {}
  ): Promise<OpencodeModelInfo[]> {
    const result = await this.request({
      method: "GET",
      path: "/api/model",
      location: directory,
      expectStatus: 200,
      maxResponseBytes: MAX_MODEL_CATALOG_RESPONSE_BYTES,
      ...(context.deadlineAt !== undefined ? { deadlineAt: context.deadlineAt } : {}),
      decode: (value) => modelListEnvelopeSchema.parse(value)
    });
    return result.data;
  }

  async listAgents(
    directory: string,
    context: OpencodeCallContext = {}
  ): Promise<OpencodeAgentInfo[]> {
    const result = await this.request({
      method: "GET",
      path: "/api/agent",
      location: directory,
      expectStatus: 200,
      maxResponseBytes: MAX_AGENT_CATALOG_RESPONSE_BYTES,
      ...(context.deadlineAt !== undefined ? { deadlineAt: context.deadlineAt } : {}),
      decode: (value) => agentListEnvelopeSchema.parse(value)
    });
    return result.data;
  }

  async switchSessionModel(
    sessionId: string,
    model: { providerID: string; id: string; variant?: string },
    context: OpencodeCallContext = {}
  ): Promise<void> {
    await this.request({
      method: "POST",
      path: `/api/session/${encodeURIComponent(sessionId)}/model`,
      body: {
        model: {
          providerID: model.providerID,
          id: model.id,
          ...(model.variant !== undefined ? { variant: model.variant } : {})
        }
      },
      expectStatus: 204,
      ...(context.deadlineAt !== undefined ? { deadlineAt: context.deadlineAt } : {})
    });
  }

  async switchSessionAgent(
    sessionId: string,
    agent: string,
    context: OpencodeCallContext = {}
  ): Promise<void> {
    await this.request({
      method: "POST",
      path: `/api/session/${encodeURIComponent(sessionId)}/agent`,
      body: { agent },
      expectStatus: 204,
      ...(context.deadlineAt !== undefined ? { deadlineAt: context.deadlineAt } : {})
    });
  }

  async getSessionDiff(
    sessionId: string,
    options: { from?: string; to?: string; context?: number } = {},
    context: OpencodeCallContext = {}
  ): Promise<OpencodeFileDiff[]> {
    const result = await this.request({
      method: "GET",
      path: `/api/session/${encodeURIComponent(sessionId)}/diff`,
      query: {
        from: options.from,
        to: options.to,
        context: options.context
      },
      expectStatus: 200,
      ...(context.deadlineAt !== undefined ? { deadlineAt: context.deadlineAt } : {}),
      decode: (value) => diffEnvelopeSchema.parse(value)
    });
    return result.data;
  }

  async getVcsInfo(
    directory: string,
    context: OpencodeCallContext = {}
  ): Promise<{ locationDirectory: string; info: OpencodeVcsInfo }> {
    const result = await this.request({
      method: "GET",
      path: "/api/vcs",
      location: directory,
      expectStatus: 200,
      ...(context.deadlineAt !== undefined ? { deadlineAt: context.deadlineAt } : {}),
      decode: (value) => vcsInfoEnvelopeSchema.parse(value)
    });
    return { locationDirectory: result.location.directory, info: result.data };
  }

  async getVcsStatus(
    directory: string,
    context: OpencodeCallContext = {}
  ): Promise<{ locationDirectory: string; files: OpencodeVcsFileStatus[] }> {
    const result = await this.request({
      method: "GET",
      path: "/api/vcs/status",
      location: directory,
      expectStatus: 200,
      ...(context.deadlineAt !== undefined ? { deadlineAt: context.deadlineAt } : {}),
      decode: (value) => vcsStatusEnvelopeSchema.parse(value)
    });
    return { locationDirectory: result.location.directory, files: result.data };
  }

  async readFileRange(
    directory: string,
    relativePath: string,
    options: { offsetBytes: number; maxBytes: number },
    context: OpencodeCallContext = {}
  ): Promise<OpencodeFileReadResult> {
    const encoded = relativePath
      .split("/")
      .map((segment) => encodeURIComponent(segment))
      .join("/");
    const path = `/api/fs/read/${encoded}`;
    validatePath(path);
    const url = new URL(`${this.baseUrl}${path}`);
    if (url.pathname !== path) {
      throw clientError(
        "VALIDATION",
        "OpenCode file read path was altered by URL normalization"
      );
    }
    url.searchParams.set("location[directory]", directory);
    const headers: Record<string, string> = {
      Accept: "*/*",
      Range: `bytes=${options.offsetBytes}-${options.offsetBytes + options.maxBytes - 1}`
    };
    if (this.password) {
      const basic = Buffer.from(`${this.username}:${this.password}`, "utf8").toString(
        "base64"
      );
      headers.Authorization = `Basic ${basic}`;
    }
    let timeoutMs = this.timeoutMs;
    if (context.deadlineAt !== undefined) {
      const remaining = context.deadlineAt - Date.now();
      if (remaining <= 0) {
        throw clientError("TIMEOUT_OR_UNKNOWN", "OpenCode backend request timed out", {
          retryable: true
        });
      }
      timeoutMs = Math.min(timeoutMs, remaining);
    }
    let response: Response;
    try {
      response = await fetchWithTimeout(
        url.toString(),
        { method: "GET", headers, redirect: "manual" },
        timeoutMs,
        Math.min(
          this.maxResponseBytes,
          Math.max(options.maxBytes + 16, MIN_BOUNDED_READ_RESPONSE_BYTES)
        ),
        this.fetchImpl
      );
    } catch (error) {
      if (error instanceof FetchTimeoutError) {
        throw clientError("TIMEOUT_OR_UNKNOWN", "OpenCode backend request timed out", {
          retryable: true
        });
      }
      if (error instanceof FetchSizeLimitError) {
        throw clientError("PROTOCOL", OPENCODE_RESPONSE_TOO_LARGE_MESSAGE);
      }
      if (error instanceof FetchTransportError || error instanceof Error) {
        throw clientError("UPSTREAM_UNAVAILABLE", "OpenCode backend is unavailable", {
          retryable: true
        });
      }
      throw clientError("UPSTREAM_UNAVAILABLE", "OpenCode backend is unavailable", {
        retryable: true
      });
    }
    if (response.status >= 300 && response.status < 400) {
      throw clientError("PROTOCOL", "OpenCode backend redirects are not allowed", {
        httpStatus: response.status
      });
    }
    if (response.status === 416) {
      await response.body?.cancel().catch(() => undefined);
      return { status: 416, data: Buffer.alloc(0), contentRange: null };
    }
    if (response.status !== 200 && response.status !== 206) {
      throw errorForStatus(response.status);
    }
    const buffer = Buffer.from(await response.arrayBuffer());
    return {
      status: response.status,
      data: buffer,
      contentRange: response.headers.get("content-range")
    };
  }

  async interruptSession(
    sessionId: string,
    options: { resume?: boolean } = {},
    context: OpencodeCallContext = {}
  ): Promise<boolean> {
    const result = await this.request({
      method: "POST",
      path: `/api/session/${encodeURIComponent(sessionId)}/interrupt`,
      query: { resume: options.resume ?? false },
      expectStatus: 200,
      ...(context.deadlineAt !== undefined ? { deadlineAt: context.deadlineAt } : {}),
      decode: (value) => interruptResponseSchema.parse(value)
    });
    return result.interrupted;
  }
}
