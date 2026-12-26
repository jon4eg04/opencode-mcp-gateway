import { createHash } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import { isAbsolute } from "node:path";
import { ToolError } from "../mcp/results.js";
import {
  OPENCODE_RESPONSE_TOO_LARGE_MESSAGE,
  OpencodeClient,
  OpencodeClientError,
  type OpencodeAgentInfo,
  type OpencodeFormItem,
  type OpencodeInboxItem,
  type OpencodeMessage,
  type OpencodeModelInfo,
  type OpencodePermissionItem,
  type OpencodeSession
} from "../opencode/client.js";
import { UserError } from "../errors.js";
import {
  ProjectRegistry,
  projectPathKey,
  type ProjectConfig
} from "../security/projects.js";
import {
  effectivePermissionPolicy,
  permissionPoliciesEqual,
  type PermissionRule
} from "../security/permissions.js";
import {
  MessageCursorStore,
  SessionCursorStore,
  type MessageCursorContext,
  type MessageFilter,
  type SessionCursorContext
} from "./cursors.js";

const DEFAULT_PAGE_SIZE = 20;
const MAX_PAGE_SIZE = 50;
const MAX_TITLE_LENGTH = 200;
const MAX_SEARCH_LENGTH = 200;
const MAX_MESSAGE_TEXT_LENGTH = 16_000;
const MAX_REQUEST_ID_LENGTH = 128;
const MAX_SESSION_ID_LENGTH = 128;
const MAX_PROVENANCE_PAGES = 10;
const PROVENANCE_PAGE_SIZE = 50;
const DEFAULT_OPERATION_DEADLINE_MS = 15_000;
const DEFAULT_MAX_OPERATION_REQUESTS = 96;
const MAX_STATUS_WAIT_MS = 5_000;
const MAX_STATUS_POLLS = 8;
const STATUS_POLL_MIN_SPACING_MS = 25;
const MAX_TOTAL_VISIBLE_BYTES = 32 * 1024;
const MAX_SINGLE_MESSAGE_BYTES = 32 * 1024;

const REQUEST_ID_PATTERN = /^[A-Za-z0-9._:-]+$/;
const SESSION_ID_PATTERN = /^ses[A-Za-z0-9._-]*$/;
const MESSAGE_ID_PATTERN = /^msg_[A-Za-z0-9._-]+$/;
const GATEWAY_METADATA_KEY = "opencode-mcp-gateway";
const MAX_OPERATOR_VISIBLE_ITEMS = 50;
const MAX_OPERATOR_VISIBLE_BYTES = 96 * 1024;
const MAX_PERMISSION_RESOURCES = 20;
const MAX_PERMISSION_MESSAGE_BYTES = 1024;
const MAX_FORM_FIELDS = 20;
const AGENT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const ABORT_SCOPE_WARNING =
  "Interrupt applies only to execution owned by this OpenCode server process; work in another process, including Desktop, is not affected.";

export type PublicSession = {
  sessionId: string;
  projectId: string;
  title: string | null;
  agent: string | null;
  model: { id: string; providerID: string; variant: string | null } | null;
  archived: boolean;
  time: { created: number; updated: number; archived: number | null };
};

export type ListSessionsResult = {
  projectId: string;
  sessions: PublicSession[];
  limit: number;
  returned: number;
  hasMore: boolean;
  nextCursor: string | null;
  previousCursor: string | null;
};

export type GetSessionResult = {
  projectId: string;
  session: PublicSession;
};

export type CreateSessionResult = {
  projectId: string;
  requestId: string;
  session: PublicSession;
};

export type SendMessageInput = {
  projectId: string;
  sessionId: string;
  text: string;
  requestId: string;
};

export type SendMessageResult = {
  projectId: string;
  sessionId: string;
  requestId: string;
  messageId: string;
  accepted: true;
  delivery: "queue";
  resume: true;
  reconciled: boolean;
};

export type SessionTaskState =
  | "queued"
  | "running"
  | "waiting_permission"
  | "needs_input"
  | "succeeded"
  | "failed"
  | "interrupted"
  | "idle"
  | "unknown";

export type SessionStatusSource =
  | "inbox"
  | "active"
  | "permission"
  | "form"
  | "idle_marker"
  | "messages"
  | "session"
  | "limited"
  | "unknown";

export type GetSessionStatusInput = {
  projectId: string;
  sessionId: string;
  messageId?: string;
  waitMs?: number;
};

export type GetSessionStatusResult = {
  projectId: string;
  sessionId: string;
  targetMessageId: string | null;
  state: SessionTaskState;
  source: SessionStatusSource;
  limitation: string | null;
  evidence: {
    targetMessageId: string | null;
    assistantMessageId: string | null;
    idleMessageId: string | null;
    outcome: "succeeded" | "failed" | "interrupted" | null;
    inboxCount: number;
    pendingPermissions: number;
    pendingForms: number;
    activeInProcess: boolean;
  };
  polling: {
    waitedMs: number;
    attempts: number;
    timedOut: boolean;
  };
};

export type PublicHistoryMessage = {
  messageId: string;
  role: "user" | "assistant";
  text: string;
  truncated: boolean;
  time: { created: number; completed: number | null };
  agent: string | null;
  model: { id: string; providerID: string; variant: string | null } | null;
  finish: string | null;
};

export type GetMessagesInput = {
  projectId: string;
  sessionId: string;
  limit?: number;
  cursor?: string;
  filter?: MessageFilter;
};

export type GetMessagesResult = {
  projectId: string;
  sessionId: string;
  filter: MessageFilter;
  limit: number;
  returned: number;
  messages: PublicHistoryMessage[];
  hasMore: boolean;
  nextCursor: string | null;
  previousCursor: string | null;
  truncated: boolean;
  limitation: string | null;
};

export type AbortSessionInput = {
  projectId: string;
  sessionId: string;
};

export type AbortSessionResult = {
  projectId: string;
  sessionId: string;
  interrupted: boolean;
  outcome: "interrupted" | "not_running";
  scopeWarning: string;
};

export type ListSessionsInput = {
  projectId: string;
  limit?: number;
  search?: string;
  cursor?: string;
};

export type GetSessionInput = {
  projectId: string;
  sessionId: string;
};

export type CreateSessionInput = {
  projectId: string;
  title: string;
  requestId: string;
  agent?: string;
  model?: { providerID: string; id: string; variant?: string };
};

export type CapabilitiesInput = { projectId: string };
export type PublicModel = {
  id: string;
  providerID: string;
  label: string;
  variants: string[];
  available: boolean;
};
export type PublicAgent = {
  id: string;
  label: string;
  description: string | null;
  available: boolean;
};
export type GetCapabilitiesResult = {
  projectId: string;
  models: PublicModel[];
  agents: PublicAgent[];
  permissionPolicy: { rules: PermissionRule[] };
};

export type SetModelInput = {
  projectId: string;
  sessionId: string;
  model: { providerID: string; id: string; variant?: string };
};
export type SetModelResult = {
  projectId: string;
  sessionId: string;
  model: { providerID: string; id: string; variant: string | null };
  changed: boolean;
  verified: true;
  reconciled: boolean;
};
export type SetAgentInput = { projectId: string; sessionId: string; agent: string };
export type SetAgentResult = {
  projectId: string;
  sessionId: string;
  agent: PublicAgent;
  changed: boolean;
  verified: true;
  reconciled: boolean;
};
export type ListPermissionsInput = { projectId: string; sessionId: string };
export type PublicPermission = {
  requestId: string;
  action: string;
  resources: string[];
  message: string | null;
};
export type ListPermissionsResult = {
  projectId: string;
  sessionId: string;
  permissions: PublicPermission[];
  returned: number;
  truncated: boolean;
};
export type ListFormsInput = { projectId: string; sessionId: string };
export type PublicFormField = {
  key: string;
  label: string;
  type: string;
  required: boolean;
};
export type PublicForm = {
  formId: string;
  title: string;
  fields: PublicFormField[];
};
export type ListFormsResult = {
  projectId: string;
  sessionId: string;
  forms: PublicForm[];
  returned: number;
  truncated: boolean;
};
type ExpectedCreateSession = {
  nativeId: string;
  title: string;
  agent?: string;
  model?: { providerID: string; id: string; variant?: string };
  policy: PermissionRule[];
  fingerprint: string;
};

export type SessionAccessorOptions = {
  operationDeadlineMs?: number;
  maxOperationRequests?: number;
  now?: () => number;
  redactionSecrets?: string[];
};

type OperationContext = {
  deadlineAt: number;
  remainingRequests: number;
};

type StatusSnapshot = Omit<GetSessionStatusResult, "polling">;

type NativeMessageLookup =
  | { found: false }
  | {
      found: true;
      kind: "user";
      text: string;
      delivery: "queue" | "steer" | null;
      source: "history" | "inbox";
    }
  | { found: true; kind: "other"; source: "history" | "inbox" };

function isInsideProject(project: ProjectConfig, directory: string): boolean {
  if (
    typeof directory !== "string" ||
    directory.length === 0 ||
    directory.includes("\0") ||
    !isAbsolute(directory)
  ) {
    return false;
  }
  try {
    const canonical = realpathSync(directory);
    if (!statSync(canonical).isDirectory()) return false;
    return projectPathKey(canonical) === projectPathKey(project.directory);
  } catch {
    return false;
  }
}

function toPublicSession(projectId: string, session: OpencodeSession): PublicSession {
  return {
    sessionId: session.id,
    projectId,
    title: session.title ?? null,
    agent: session.agent ?? null,
    model: session.model
      ? {
          id: session.model.id,
          providerID: session.model.providerID,
          variant: session.model.variant ?? null
        }
      : null,
    archived: session.time.archived !== undefined,
    time: {
      created: session.time.created,
      updated: session.time.updated,
      archived: session.time.archived ?? null
    }
  };
}

function nativeSessionId(projectId: string, requestId: string): string {
  const digest = createHash("sha256")
    .update(`opencode-mcp-gateway:create-session:v1\0${projectId}\0${requestId}`, "utf8")
    .digest("hex");
  return `ses_${digest.slice(0, 40)}`;
}

function nativeMessageId(projectId: string, requestId: string): string {
  const digest = createHash("sha256")
    .update(`opencode-mcp-gateway:send-message:v1\0${projectId}\0${requestId}`, "utf8")
    .digest("hex");
  return `msg_${digest.slice(0, 40)}`;
}

function isGatewayManagedSession(metadata: unknown): boolean {
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) return false;
  const marker = (metadata as Record<string, unknown>)[GATEWAY_METADATA_KEY];
  if (!marker || typeof marker !== "object" || Array.isArray(marker)) return false;
  const record = marker as Record<string, unknown>;
  return record.managed === true && record.version === 1;
}

function gatewaySessionFingerprint(metadata: unknown): string | null {
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) return null;
  const marker = (metadata as Record<string, unknown>)[GATEWAY_METADATA_KEY];
  if (!marker || typeof marker !== "object" || Array.isArray(marker)) return null;
  const fingerprint = (marker as Record<string, unknown>).fingerprint;
  return typeof fingerprint === "string" && fingerprint.length > 0 ? fingerprint : null;
}

function createSessionFingerprint(
  projectId: string,
  title: string,
  agent: string | undefined,
  model: { providerID: string; id: string; variant?: string } | undefined
): string {
  const payload = {
    projectId,
    title,
    agent: agent ?? null,
    model: model
      ? {
          providerID: model.providerID,
          id: model.id,
          variant: model.variant ?? null
        }
      : null
  };
  return createHash("sha256")
    .update(`opencode-mcp-gateway:create-session-fingerprint:v1\0${JSON.stringify(payload)}`, "utf8")
    .digest("hex");
}

function isModelAvailable(model: OpencodeModelInfo): boolean {
  return model.enabled && model.status !== "deprecated";
}

function isAgentSelectable(agent: OpencodeAgentInfo): boolean {
  return !agent.hidden && (agent.mode === "primary" || agent.mode === "all");
}

function modelRefMatches(
  actual: { providerID: string; id: string; variant?: string } | undefined,
  expected: { providerID: string; id: string; variant?: string }
): boolean {
  if (!actual) return false;
  if (actual.providerID !== expected.providerID || actual.id !== expected.id) return false;
  if (expected.variant !== undefined && actual.variant !== expected.variant) return false;
  return true;
}

function readIdleOutcome(
  message: OpencodeMessage | undefined
): "succeeded" | "failed" | "interrupted" | null {
  if (!message || message.type !== "idle") return null;
  const outcome = (message as { outcome?: unknown }).outcome;
  return outcome === "succeeded" || outcome === "failed" || outcome === "interrupted"
    ? outcome
    : null;
}

function truncateUtf8(text: string, maxBytes: number): { text: string; truncated: boolean } {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return { text, truncated: false };
  let bytes = 0;
  let output = "";
  for (const character of text) {
    const size = Buffer.byteLength(character, "utf8");
    if (bytes + size > maxBytes) break;
    output += character;
    bytes += size;
  }
  return { text: output, truncated: true };
}

function mapClientError(error: unknown): ToolError {
  if (error instanceof ToolError) return error;
  if (error instanceof OpencodeClientError) {
    if (error.code === "NOT_FOUND") {
      return new ToolError("NOT_FOUND", "OpenCode resource was not found", false);
    }
    return new ToolError(error.code, error.message, error.retryable);
  }
  if (error instanceof UserError) {
    return new ToolError("VALIDATION", error.message, false);
  }
  return new ToolError("UNKNOWN", "Unexpected session operation failure", false);
}

export class SessionAccessor {
  private readonly operationDeadlineMs: number;
  private readonly maxOperationRequests: number;
  private readonly now: () => number;
  private readonly activeWrites = new Set<string>();
  private readonly messageCursors = new MessageCursorStore();
  private readonly redactionSecrets: string[];

  constructor(
    private readonly client: OpencodeClient,
    private readonly registry: ProjectRegistry,
    private readonly cursors: SessionCursorStore = new SessionCursorStore(),
    options: SessionAccessorOptions = {}
  ) {
    this.operationDeadlineMs = options.operationDeadlineMs ?? DEFAULT_OPERATION_DEADLINE_MS;
    this.maxOperationRequests = options.maxOperationRequests ?? DEFAULT_MAX_OPERATION_REQUESTS;
    this.now = options.now ?? (() => Date.now());
    this.redactionSecrets = [
      ...new Set(
        (options.redactionSecrets ?? []).filter(
          (secret): secret is string => typeof secret === "string" && secret.length >= 4
        )
      )
    ].sort((left, right) => right.length - left.length);
  }

  async listSessions(input: ListSessionsInput): Promise<ListSessionsResult> {
    try {
      const project = this.verifiedProject(input.projectId);
      const limit = input.limit ?? DEFAULT_PAGE_SIZE;
      if (
        typeof limit !== "number" ||
        !Number.isInteger(limit) ||
        limit < 1 ||
        limit > MAX_PAGE_SIZE
      ) {
        throw new ToolError(
          "VALIDATION",
          `limit must be an integer between 1 and ${MAX_PAGE_SIZE}`,
          false
        );
      }
      if (input.search !== undefined && typeof input.search !== "string") {
        throw new ToolError("VALIDATION", "search must be a string", false);
      }
      if (
        typeof input.search === "string" &&
        (input.search.includes("\0") || input.search.trim().length > MAX_SEARCH_LENGTH)
      ) {
        throw new ToolError("VALIDATION", "search is too long or invalid", false);
      }
      const search = typeof input.search === "string" ? input.search.trim() : "";
      const context: SessionCursorContext = { projectId: project.id, limit, search };
      let nativeCursor: string | undefined;
      if (input.cursor !== undefined) {
        if (
          typeof input.cursor !== "string" ||
          input.cursor.length === 0 ||
          input.cursor.length > 256
        ) {
          throw new ToolError("VALIDATION", "Invalid or expired session cursor", false);
        }
        const stored = this.cursors.get(input.cursor);
        if (!stored) {
          throw new ToolError("VALIDATION", "Invalid or expired session cursor", false);
        }
        if (stored.context.projectId !== project.id) {
          throw new ToolError(
            "SCOPE",
            "Session cursor does not belong to the selected project",
            false
          );
        }
        if (stored.context.limit !== limit || stored.context.search !== search) {
          throw new ToolError("VALIDATION", "Session cursor does not match request filters", false);
        }
        nativeCursor = stored.nativeCursor;
      }

      const operation = this.startOperation();
      await this.ensureCompatible(operation);
      const page = await this.backend(operation, (deadlineAt) =>
        this.client.listSessions(
          {
            directory: project.directory,
            limit,
            ...(search ? { search } : {}),
            ...(nativeCursor ? { cursor: nativeCursor } : {})
          },
          { deadlineAt }
        )
      );

      const sessions: PublicSession[] = [];
      for (const session of page.sessions) {
        try {
          sessions.push(await this.guardedSession(project, session, operation));
        } catch (error) {
          if (
            error instanceof ToolError &&
            (error.code === "SCOPE" || error.code === "NOT_FOUND")
          ) {
            continue;
          }
          throw error;
        }
      }

      const nextCursor = page.cursor.next
        ? this.cursors.issue(context, page.cursor.next)
        : null;
      const previousCursor = page.cursor.previous
        ? this.cursors.issue(context, page.cursor.previous)
        : null;
      return {
        projectId: project.id,
        sessions,
        limit,
        returned: sessions.length,
        hasMore: nextCursor !== null,
        nextCursor,
        previousCursor
      };
    } catch (error) {
      throw mapClientError(error);
    }
  }

  async getSession(input: GetSessionInput): Promise<GetSessionResult> {
    try {
      const project = this.verifiedProject(input.projectId);
      this.validateSessionId(input.sessionId);
      const operation = this.startOperation();
      await this.ensureCompatible(operation);
      const session = await this.getRawGuardedSession(project, input.sessionId, operation);
      return { projectId: project.id, session: toPublicSession(project.id, session) };
    } catch (error) {
      throw mapClientError(error);
    }
  }

  async createSession(input: CreateSessionInput): Promise<CreateSessionResult> {
    try {
      const project = this.verifiedProject(input.projectId);
      this.validateRequestId(input.requestId);
      if (typeof input.title !== "string" || input.title.includes("\0")) {
        throw new ToolError("VALIDATION", "title must be a non-empty string", false);
      }
      const title = input.title.trim();
      if (title.length === 0 || title.length > MAX_TITLE_LENGTH) {
        throw new ToolError(
          "VALIDATION",
          `title must be 1-${MAX_TITLE_LENGTH} characters`,
          false
        );
      }
      const agent = input.agent === undefined ? undefined : this.validateAgentId(input.agent);
      const model =
        input.model === undefined ? undefined : this.validateModelRefInput(input.model);
      const policy = effectivePermissionPolicy(project);

      const operation = this.startOperation();
      await this.ensureCompatible(operation);
      const nativeId = nativeSessionId(project.id, input.requestId);
      const fingerprint = createSessionFingerprint(project.id, title, agent, model);
      const expected: ExpectedCreateSession = {
        nativeId,
        title,
        ...(agent !== undefined ? { agent } : {}),
        ...(model !== undefined ? { model } : {}),
        policy,
        fingerprint
      };
      const existing = await this.lookupExistingCreateSession(nativeId, operation);
      if (existing) {
        const session = await this.validateExistingCreateSession(
          project,
          existing,
          expected,
          operation
        );
        return { projectId: project.id, requestId: input.requestId, session };
      }
      if (agent !== undefined) await this.resolveAvailableAgent(project, agent, operation);
      if (model !== undefined) await this.resolveAvailableModel(project, model, operation);
      let created: OpencodeSession;
      try {
        created = await this.backend(operation, (deadlineAt) =>
          this.client.createSession(
            {
              id: nativeId,
              title,
              location: { directory: project.directory },
              ...(agent !== undefined ? { agent } : {}),
              ...(model !== undefined ? { model } : {}),
              metadata: {
                [GATEWAY_METADATA_KEY]: {
                  managed: true,
                  version: 1,
                  fingerprint
                }
              },
              permissions: policy.map((rule) => ({ ...rule }))
            },
            { deadlineAt }
          )
        );
      } catch (error) {
        if (
          error instanceof ToolError &&
          (error.code === "TIMEOUT_OR_UNKNOWN" || error.code === "UPSTREAM_UNAVAILABLE")
        ) {
          const reconciled = await this.reconcileCreate(project, expected, operation);
          if (reconciled) {
            return { projectId: project.id, requestId: input.requestId, session: reconciled };
          }
        }
        throw error;
      }
      const session = await this.validateCreateResult(project, created, expected, operation);
      return { projectId: project.id, requestId: input.requestId, session };
    } catch (error) {
      throw mapClientError(error);
    }
  }
  async sendMessage(input: SendMessageInput): Promise<SendMessageResult> {
    try {
      const project = this.verifiedProject(input.projectId);
      this.validateSessionId(input.sessionId);
      this.validateRequestId(input.requestId);
      if (
        typeof input.text !== "string" ||
        input.text.includes("\0") ||
        input.text.trim().length === 0 ||
        input.text.length > MAX_MESSAGE_TEXT_LENGTH
      ) {
        throw new ToolError(
          "VALIDATION",
          `text must be a non-empty string up to ${MAX_MESSAGE_TEXT_LENGTH} characters`,
          false
        );
      }
      const writeKey = `${project.id}\0${input.sessionId}`;
      if (this.activeWrites.has(writeKey)) {
        throw new ToolError(
          "BUSY",
          "Another write operation is already in progress for this session",
          true
        );
      }
      this.activeWrites.add(writeKey);
      try {
        const operation = this.startOperation();
        await this.ensureCompatible(operation);
        const session = await this.getRawGuardedSession(project, input.sessionId, operation);
        this.assertControlledSession(project, session);
        const nativeId = nativeMessageId(project.id, input.requestId);

        const existing = await this.lookupNativeMessage(
          input.sessionId,
          nativeId,
          operation
        );
        if (existing.found) {
          if (existing.kind !== "user") {
            throw new ToolError(
              "VALIDATION",
              "requestId conflicts with an existing non-user item",
              false
            );
          }
          if (existing.delivery !== null && existing.delivery !== "queue") {
            throw new ToolError(
              "VALIDATION",
              "requestId was already used with an incompatible delivery mode",
              false
            );
          }
          if (existing.text !== input.text) {
            throw new ToolError(
              "VALIDATION",
              "requestId was already used with an incompatible payload",
              false
            );
          }
          return {
            projectId: project.id,
            sessionId: input.sessionId,
            requestId: input.requestId,
            messageId: nativeId,
            accepted: true,
            delivery: "queue",
            resume: true,
            reconciled: true
          };
        }

        await this.assertSessionIdle(input.sessionId, operation);

        let accepted;
        try {
          accepted = await this.backend(operation, (deadlineAt) =>
            this.client.sendPrompt(
              input.sessionId,
              {
                id: nativeId,
                text: input.text,
                delivery: "queue",
                resume: true
              },
              { deadlineAt }
            )
          );
        } catch (error) {
          if (error instanceof ToolError && error.code === "BUSY") {
            throw new ToolError(
              "VALIDATION",
              "requestId conflicts with an existing message in another session or item kind",
              false
            );
          }
          if (
            error instanceof ToolError &&
            (error.code === "TIMEOUT_OR_UNKNOWN" || error.code === "UPSTREAM_UNAVAILABLE")
          ) {
            let reconciled;
            try {
              reconciled = await this.reconcileMessage(
                project.id,
                input.requestId,
                input.sessionId,
                nativeId,
                input.text,
                operation
              );
            } catch (reconciliationError) {
              if (
                reconciliationError instanceof ToolError &&
                (reconciliationError.code === "TIMEOUT_OR_UNKNOWN" ||
                  reconciliationError.code === "UPSTREAM_UNAVAILABLE")
              ) {
                throw new ToolError(
                  "TIMEOUT_OR_UNKNOWN",
                  "Message delivery is unknown; retry with the same requestId",
                  true
                );
              }
              throw reconciliationError;
            }
            if (reconciled) return reconciled;
            throw new ToolError(
              "TIMEOUT_OR_UNKNOWN",
              "Message delivery is unknown; retry with the same requestId",
              true
            );
          }
          throw error;
        }
        if (
          accepted.id !== nativeId ||
          accepted.sessionID !== input.sessionId
        ) {
          throw new ToolError(
            "PROTOCOL",
            "OpenCode backend returned a mismatched message acceptance",
            false
          );
        }
        if (accepted.text !== input.text) {
          throw new ToolError(
            "VALIDATION",
            "requestId was already used with an incompatible payload",
            false
          );
        }
        if (accepted.delivery !== "queue") {
          throw new ToolError(
            "PROTOCOL",
            "OpenCode backend did not preserve the requested delivery mode",
            false
          );
        }
        return {
          projectId: project.id,
          sessionId: input.sessionId,
          requestId: input.requestId,
          messageId: nativeId,
          accepted: true,
          delivery: "queue",
          resume: true,
          reconciled: false
        };
      } finally {
        this.activeWrites.delete(writeKey);
      }
    } catch (error) {
      throw mapClientError(error);
    }
  }

  async getSessionStatus(input: GetSessionStatusInput): Promise<GetSessionStatusResult> {
    try {
      const project = this.verifiedProject(input.projectId);
      this.validateSessionId(input.sessionId);
      if (input.messageId !== undefined) {
        if (
          typeof input.messageId !== "string" ||
          input.messageId.length === 0 ||
          input.messageId.length > 128 ||
          !MESSAGE_ID_PATTERN.test(input.messageId)
        ) {
          throw new ToolError("VALIDATION", "Invalid messageId", false);
        }
      }
      const waitMs = input.waitMs ?? 0;
      if (
        typeof waitMs !== "number" ||
        !Number.isInteger(waitMs) ||
        waitMs < 0 ||
        waitMs > MAX_STATUS_WAIT_MS
      ) {
        throw new ToolError(
          "VALIDATION",
          `waitMs must be an integer between 0 and ${MAX_STATUS_WAIT_MS}`,
          false
        );
      }
      const operation = this.startOperation();
      await this.ensureCompatible(operation);
      const started = this.now();
      let attempts = 0;
      let snapshot: StatusSnapshot | undefined;
      let timedOut = false;
      while (true) {
        attempts += 1;
        snapshot = await this.readStatusSnapshot(
          project,
          input.sessionId,
          input.messageId,
          operation
        );
        const elapsed = this.now() - started;
        const settled =
          snapshot.state === "succeeded" ||
          snapshot.state === "failed" ||
          snapshot.state === "interrupted" ||
          snapshot.state === "idle";
        if (waitMs === 0 || settled || elapsed >= waitMs || attempts >= MAX_STATUS_POLLS) {
          timedOut =
            waitMs > 0 &&
            !settled &&
            (elapsed >= waitMs || attempts >= MAX_STATUS_POLLS);
          break;
        }
        const spacing = Math.max(
          STATUS_POLL_MIN_SPACING_MS,
          Math.floor(waitMs / MAX_STATUS_POLLS)
        );
        const remaining = Math.min(waitMs - elapsed, Math.max(0, operation.deadlineAt - this.now()));
        const sleepMs = Math.min(spacing, remaining);
        if (sleepMs <= 0) {
          timedOut = !settled;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, sleepMs));
      }
      if (!snapshot) {
        throw new ToolError("UNKNOWN", "Unable to determine session status", false);
      }
      return {
        ...snapshot,
        polling: {
          waitedMs: Math.max(0, this.now() - started),
          attempts,
          timedOut
        }
      };
    } catch (error) {
      throw mapClientError(error);
    }
  }

  async getMessages(input: GetMessagesInput): Promise<GetMessagesResult> {
    try {
      const project = this.verifiedProject(input.projectId);
      this.validateSessionId(input.sessionId);
      const limit = input.limit ?? DEFAULT_PAGE_SIZE;
      if (
        typeof limit !== "number" ||
        !Number.isInteger(limit) ||
        limit < 1 ||
        limit > MAX_PAGE_SIZE
      ) {
        throw new ToolError(
          "VALIDATION",
          `limit must be an integer between 1 and ${MAX_PAGE_SIZE}`,
          false
        );
      }
      const filter = input.filter ?? "all";
      if (filter !== "all" && filter !== "user" && filter !== "assistant") {
        throw new ToolError("VALIDATION", "filter must be all, user or assistant", false);
      }
      const cursorContext: MessageCursorContext = {
        projectId: project.id,
        sessionId: input.sessionId,
        limit,
        filter
      };
      let nativeCursor: string | undefined;
      let backendLimit = limit;
      if (input.cursor !== undefined) {
        if (
          typeof input.cursor !== "string" ||
          input.cursor.length === 0 ||
          input.cursor.length > 256
        ) {
          throw new ToolError("VALIDATION", "Invalid or expired message cursor", false);
        }
        const stored = this.messageCursors.get(input.cursor);
        if (!stored) {
          throw new ToolError("VALIDATION", "Invalid or expired message cursor", false);
        }
        if (stored.context.projectId !== project.id) {
          throw new ToolError(
            "SCOPE",
            "Message cursor does not belong to the selected project",
            false
          );
        }
        if (
          stored.context.sessionId !== input.sessionId ||
          stored.context.limit !== limit ||
          stored.context.filter !== filter
        ) {
          throw new ToolError(
            "VALIDATION",
            "Message cursor does not match request filters",
            false
          );
        }
        nativeCursor = stored.nativeCursor;
        backendLimit = stored.context.nativeLimit ?? limit;
      }

      const operation = this.startOperation();
      await this.ensureCompatible(operation);
      await this.getRawGuardedSession(project, input.sessionId, operation);
      let page;
      for (;;) {
        try {
          page = await this.backend(operation, (deadlineAt) =>
            this.client.listMessages(
              input.sessionId,
              {
                limit: backendLimit,
                ...(nativeCursor
                  ? { cursor: nativeCursor }
                  : { order: "desc" as const }),
                ...(filter !== "all" ? { type: filter } : {})
              },
              { deadlineAt }
            )
          );
          break;
        } catch (error) {
          if (
            error instanceof ToolError &&
            error.code === "PROTOCOL" &&
            error.message === OPENCODE_RESPONSE_TOO_LARGE_MESSAGE
          ) {
            if (!nativeCursor && backendLimit > 1) {
              backendLimit = Math.max(1, Math.floor(backendLimit / 2));
              continue;
            }
            throw new ToolError(
              "UNSUPPORTED",
              nativeCursor
                ? "History page exceeds the safe response limit; cannot safely fetch continuation"
                : "History page exceeds the safe response limit and cannot be returned",
              false
            );
          }
          throw error;
        }
      }

      const perMessageMaxBytes = Math.max(
        1,
        Math.min(
          MAX_SINGLE_MESSAGE_BYTES,
          Math.floor(MAX_TOTAL_VISIBLE_BYTES / limit)
        )
      );
      const messages: PublicHistoryMessage[] = [];
      for (const message of page.messages) {
        if (message.type === "user") {
          if (filter === "assistant") continue;
          const visible = this.redactVisibleText(message.text);
          const clipped = truncateUtf8(visible, perMessageMaxBytes);
          messages.push({
            messageId: message.id,
            role: "user",
            text: clipped.text,
            truncated: clipped.truncated,
            time: { created: message.time.created, completed: null },
            agent: null,
            model: null,
            finish: null
          });
        } else if (message.type === "assistant") {
          if (filter === "user") continue;
          const text = message.content
            .filter((part) => part.type === "text")
            .map((part) => (part.type === "text" ? part.text : ""))
            .join("\n");
          if (text.length === 0) continue;
          const visible = this.redactVisibleText(text);
          const clipped = truncateUtf8(visible, perMessageMaxBytes);
          messages.push({
            messageId: message.id,
            role: "assistant",
            text: clipped.text,
            truncated: clipped.truncated,
            time: {
              created: message.time.created,
              completed: message.time.completed ?? null
            },
            agent: message.agent,
            model: message.model
              ? {
                  id: message.model.id,
                  providerID: message.model.providerID,
                  variant: message.model.variant ?? null
                }
              : null,
            finish: message.finish ?? null
          });
        }
      }
      const issueContext: MessageCursorContext = {
        ...cursorContext,
        nativeLimit: backendLimit
      };
      const maybeHasMore =
        page.cursor.next !== null && page.messages.length >= backendLimit;
      const nextCursor =
        maybeHasMore && page.cursor.next
          ? this.messageCursors.issue(issueContext, page.cursor.next)
          : null;
      const previousCursor = page.cursor.previous
        ? this.messageCursors.issue(issueContext, page.cursor.previous)
        : null;
      return {
        projectId: project.id,
        sessionId: input.sessionId,
        filter,
        limit,
        returned: messages.length,
        messages,
        hasMore: nextCursor !== null,
        nextCursor,
        previousCursor,
        truncated: messages.some((message) => message.truncated),
        limitation: null
      };
    } catch (error) {
      throw mapClientError(error);
    }
  }

  async abortSession(input: AbortSessionInput): Promise<AbortSessionResult> {
    try {
      const project = this.verifiedProject(input.projectId);
      this.validateSessionId(input.sessionId);
      const operation = this.startOperation();
      await this.ensureCompatible(operation);
      const rawSession = await this.getRawGuardedSession(project, input.sessionId, operation);
      this.assertControlledSession(project, rawSession, { requirePolicy: false });
      const interrupted = await this.backend(operation, (deadlineAt) =>
        this.client.interruptSession(input.sessionId, { resume: false }, { deadlineAt })
      );
      return {
        projectId: project.id,
        sessionId: input.sessionId,
        interrupted,
        outcome: interrupted ? "interrupted" : "not_running",
        scopeWarning: ABORT_SCOPE_WARNING
      };
    } catch (error) {
      throw mapClientError(error);
    }
  }

  async getCapabilities(input: CapabilitiesInput): Promise<GetCapabilitiesResult> {
    try {
      const project = this.verifiedProject(input.projectId);
      const operation = this.startOperation();
      await this.ensureCompatible(operation);
      const models = await this.backend(operation, (deadlineAt) =>
        this.client.listModels(project.directory, { deadlineAt })
      );
      const agents = await this.backend(operation, (deadlineAt) =>
        this.client.listAgents(project.directory, { deadlineAt })
      );
      return {
        projectId: project.id,
        models: models.map((model) => ({
          id: this.safeDisplayText(model.id, 200),
          providerID: this.safeDisplayText(model.providerID, 200),
          label: this.safeDisplayText(model.name, 512),
          variants: model.variants.map((variant) =>
            this.safeDisplayText(variant.id, 128)
          ),
          available: isModelAvailable(model)
        })),
        agents: agents.map((agent) => this.toPublicAgent(agent)),
        permissionPolicy: {
          rules: effectivePermissionPolicy(project).map((rule) => ({ ...rule }))
        }
      };
    } catch (error) {
      throw mapClientError(error);
    }
  }

  async setModel(input: SetModelInput): Promise<SetModelResult> {
    try {
      const project = this.verifiedProject(input.projectId);
      this.validateSessionId(input.sessionId);
      const model = this.validateModelRefInput(input.model);
      const writeKey = `${project.id}\0${input.sessionId}`;
      if (this.activeWrites.has(writeKey)) {
        throw new ToolError(
          "BUSY",
          "Another write operation is already in progress for this session",
          true
        );
      }
      this.activeWrites.add(writeKey);
      try {
        const operation = this.startOperation();
        await this.ensureCompatible(operation);
        const before = await this.getRawGuardedSession(
          project,
          input.sessionId,
          operation
        );
        this.assertControlledSession(project, before);
        await this.resolveAvailableModel(project, model, operation);
        await this.assertSessionIdle(input.sessionId, operation);

        let writeFailure: ToolError | null = null;
        try {
          await this.backend(operation, (deadlineAt) =>
            this.client.switchSessionModel(input.sessionId, model, { deadlineAt })
          );
        } catch (error) {
          if (
            error instanceof ToolError &&
            (error.code === "TIMEOUT_OR_UNKNOWN" ||
              error.code === "UPSTREAM_UNAVAILABLE")
          ) {
            writeFailure = error;
          } else {
            throw error;
          }
        }

        let after: OpencodeSession;
        try {
          after = await this.getRawGuardedSession(project, input.sessionId, operation);
        } catch (error) {
          if (writeFailure) throw writeFailure;
          throw error;
        }
        this.assertControlledSession(project, after);
        if (!modelRefMatches(after.model, model)) {
          if (writeFailure) throw writeFailure;
          throw new ToolError(
            "PROTOCOL",
            "OpenCode backend did not apply the requested session model",
            false
          );
        }
        return {
          projectId: project.id,
          sessionId: input.sessionId,
          model: {
            providerID: model.providerID,
            id: model.id,
            variant: after.model?.variant ?? null
          },
          changed: !modelRefMatches(before.model, model),
          verified: true,
          reconciled: writeFailure !== null
        };
      } finally {
        this.activeWrites.delete(writeKey);
      }
    } catch (error) {
      throw mapClientError(error);
    }
  }

  async setAgent(input: SetAgentInput): Promise<SetAgentResult> {
    try {
      const project = this.verifiedProject(input.projectId);
      this.validateSessionId(input.sessionId);
      const agentId = this.validateAgentId(input.agent);
      const writeKey = `${project.id}\0${input.sessionId}`;
      if (this.activeWrites.has(writeKey)) {
        throw new ToolError(
          "BUSY",
          "Another write operation is already in progress for this session",
          true
        );
      }
      this.activeWrites.add(writeKey);
      try {
        const operation = this.startOperation();
        await this.ensureCompatible(operation);
        const before = await this.getRawGuardedSession(
          project,
          input.sessionId,
          operation
        );
        this.assertControlledSession(project, before);
        const resolved = await this.resolveAvailableAgent(project, agentId, operation);
        await this.assertSessionIdle(input.sessionId, operation);

        let writeFailure: ToolError | null = null;
        try {
          await this.backend(operation, (deadlineAt) =>
            this.client.switchSessionAgent(input.sessionId, agentId, { deadlineAt })
          );
        } catch (error) {
          if (
            error instanceof ToolError &&
            (error.code === "TIMEOUT_OR_UNKNOWN" ||
              error.code === "UPSTREAM_UNAVAILABLE")
          ) {
            writeFailure = error;
          } else {
            throw error;
          }
        }

        let after: OpencodeSession;
        try {
          after = await this.getRawGuardedSession(project, input.sessionId, operation);
        } catch (error) {
          if (writeFailure) throw writeFailure;
          throw error;
        }
        this.assertControlledSession(project, after);
        if (after.agent !== agentId) {
          if (writeFailure) throw writeFailure;
          throw new ToolError(
            "PROTOCOL",
            "OpenCode backend did not apply the requested session agent",
            false
          );
        }
        return {
          projectId: project.id,
          sessionId: input.sessionId,
          agent: this.toPublicAgent(resolved),
          changed: before.agent !== agentId,
          verified: true,
          reconciled: writeFailure !== null
        };
      } finally {
        this.activeWrites.delete(writeKey);
      }
    } catch (error) {
      throw mapClientError(error);
    }
  }

  async listPermissions(input: ListPermissionsInput): Promise<ListPermissionsResult> {
    try {
      const project = this.verifiedProject(input.projectId);
      this.validateSessionId(input.sessionId);
      const operation = this.startOperation();
      await this.ensureCompatible(operation);
      await this.getRawGuardedSession(project, input.sessionId, operation);
      const items = await this.backend(operation, (deadlineAt) =>
        this.client.listPermissions(input.sessionId, { deadlineAt })
      );
      const { permissions, truncated } = this.buildPermissionList(
        input.sessionId,
        items
      );
      return {
        projectId: project.id,
        sessionId: input.sessionId,
        permissions,
        returned: permissions.length,
        truncated
      };
    } catch (error) {
      throw mapClientError(error);
    }
  }

  async listForms(input: ListFormsInput): Promise<ListFormsResult> {
    try {
      const project = this.verifiedProject(input.projectId);
      this.validateSessionId(input.sessionId);
      const operation = this.startOperation();
      await this.ensureCompatible(operation);
      await this.getRawGuardedSession(project, input.sessionId, operation);
      const items = await this.backend(operation, (deadlineAt) =>
        this.client.listForms(input.sessionId, { deadlineAt })
      );
      const { forms, truncated } = this.buildFormList(input.sessionId, items);
      return {
        projectId: project.id,
        sessionId: input.sessionId,
        forms,
        returned: forms.length,
        truncated
      };
    } catch (error) {
      throw mapClientError(error);
    }
  }

  private startOperation(): OperationContext {
    return {
      deadlineAt: this.now() + this.operationDeadlineMs,
      remainingRequests: this.maxOperationRequests
    };
  }

  private async ensureCompatible(operation: OperationContext): Promise<void> {
    await this.backend(operation, (deadlineAt) => this.client.getInfo({ deadlineAt }));
  }

  private async backend<T>(
    operation: OperationContext,
    call: (deadlineAt: number) => Promise<T>
  ): Promise<T> {
    if (this.now() > operation.deadlineAt) {
      throw new ToolError("TIMEOUT_OR_UNKNOWN", "Operation deadline exceeded", false);
    }
    if (operation.remainingRequests <= 0) {
      throw new ToolError("TIMEOUT_OR_UNKNOWN", "Operation request budget exceeded", false);
    }
    operation.remainingRequests -= 1;
    try {
      const result = await call(operation.deadlineAt);
      if (this.now() > operation.deadlineAt) {
        throw new ToolError("TIMEOUT_OR_UNKNOWN", "Operation deadline exceeded", false);
      }
      return result;
    } catch (error) {
      throw mapClientError(error);
    }
  }

  private async lookupExistingCreateSession(
    nativeId: string,
    operation: OperationContext
  ): Promise<OpencodeSession | null> {
    try {
      return await this.backend(operation, (deadlineAt) =>
        this.client.getSession(nativeId, { deadlineAt })
      );
    } catch (error) {
      if (error instanceof ToolError && error.code === "NOT_FOUND") return null;
      throw error;
    }
  }

  private async reconcileCreate(
    project: ProjectConfig,
    expected: ExpectedCreateSession,
    operation: OperationContext
  ): Promise<PublicSession | null> {
    let existing: OpencodeSession;
    try {
      existing = await this.backend(operation, (deadlineAt) =>
        this.client.getSession(expected.nativeId, { deadlineAt })
      );
    } catch (error) {
      if (error instanceof ToolError && error.code === "NOT_FOUND") return null;
      return null;
    }
    return await this.validateExistingCreateSession(project, existing, expected, operation);
  }

  private assertCreateEnvelope(
    session: OpencodeSession,
    expected: ExpectedCreateSession
  ): string | null {
    if (session.id !== expected.nativeId) {
      throw new ToolError(
        "PROTOCOL",
        "OpenCode backend returned a mismatched session ID",
        false
      );
    }
    if (session.title !== expected.title) {
      throw new ToolError(
        "VALIDATION",
        "requestId was already used with an incompatible payload",
        false
      );
    }
    if (!isGatewayManagedSession(session.metadata)) {
      throw new ToolError(
        "PROTOCOL",
        "OpenCode backend did not preserve Gateway session metadata",
        false
      );
    }
    const storedFingerprint = gatewaySessionFingerprint(session.metadata);
    if (storedFingerprint !== null && storedFingerprint !== expected.fingerprint) {
      throw new ToolError(
        "VALIDATION",
        "requestId was already used with an incompatible payload",
        false
      );
    }
    if (!permissionPoliciesEqual(session.permissions, expected.policy)) {
      throw new ToolError(
        "PROTOCOL",
        "OpenCode backend did not apply the required session permission policy",
        false
      );
    }
    return storedFingerprint;
  }

  private async validateCreateResult(
    project: ProjectConfig,
    session: OpencodeSession,
    expected: ExpectedCreateSession,
    operation: OperationContext
  ): Promise<PublicSession> {
    const storedFingerprint = this.assertCreateEnvelope(session, expected);
    if (storedFingerprint === null) {
      if (
        (expected.agent !== undefined && session.agent !== expected.agent) ||
        (expected.model !== undefined && !modelRefMatches(session.model, expected.model))
      ) {
        throw new ToolError(
          "VALIDATION",
          "requestId was already used with an incompatible payload",
          false
        );
      }
    }
    if (expected.agent !== undefined && session.agent !== expected.agent) {
      throw new ToolError(
        "PROTOCOL",
        "OpenCode backend did not apply the requested session agent",
        false
      );
    }
    if (expected.model !== undefined && !modelRefMatches(session.model, expected.model)) {
      throw new ToolError(
        "PROTOCOL",
        "OpenCode backend did not apply the requested session model",
        false
      );
    }
    return await this.guardedSession(project, session, operation);
  }

  private async validateExistingCreateSession(
    project: ProjectConfig,
    session: OpencodeSession,
    expected: ExpectedCreateSession,
    operation: OperationContext
  ): Promise<PublicSession> {
    const storedFingerprint = this.assertCreateEnvelope(session, expected);
    if (storedFingerprint === null) {
      if (
        (expected.agent !== undefined && session.agent !== expected.agent) ||
        (expected.model !== undefined && !modelRefMatches(session.model, expected.model))
      ) {
        throw new ToolError(
          "VALIDATION",
          "requestId was already used with an incompatible payload",
          false
        );
      }
    }
    return await this.guardedSession(project, session, operation);
  }

  private async getRawGuardedSession(
    project: ProjectConfig,
    sessionId: string,
    operation: OperationContext
  ): Promise<OpencodeSession> {
    const session = await this.backend(operation, (deadlineAt) =>
      this.client.getSession(sessionId, { deadlineAt })
    );
    if (session.id !== sessionId) {
      throw new ToolError(
        "PROTOCOL",
        "OpenCode backend returned a mismatched session ID",
        false
      );
    }
    if (session.parentID !== undefined || session.fork !== undefined) {
      throw new ToolError(
        "SCOPE",
        "Inherited session history provenance cannot be verified",
        false
      );
    }
    if (!isInsideProject(project, session.location.directory)) {
      throw new ToolError("SCOPE", "Session is outside the selected project", false);
    }
    await this.assertProvenance(project, session.id, operation);
    return session;
  }

  private async guardedSession(
    project: ProjectConfig,
    session: OpencodeSession,
    operation: OperationContext
  ): Promise<PublicSession> {
    if (
      typeof session.id !== "string" ||
      session.id.length > MAX_SESSION_ID_LENGTH ||
      !SESSION_ID_PATTERN.test(session.id)
    ) {
      throw new ToolError("PROTOCOL", "OpenCode backend returned an invalid session ID", false);
    }
    if (session.parentID !== undefined || session.fork !== undefined) {
      throw new ToolError(
        "SCOPE",
        "Inherited session history provenance cannot be verified",
        false
      );
    }
    if (!isInsideProject(project, session.location.directory)) {
      throw new ToolError("SCOPE", "Session is outside the selected project", false);
    }
    await this.assertProvenance(project, session.id, operation);
    return toPublicSession(project.id, session);
  }

  private async assertProvenance(
    project: ProjectConfig,
    sessionId: string,
    operation: OperationContext
  ): Promise<void> {
    let cursor: string | undefined;
    for (let pageNumber = 0; pageNumber < MAX_PROVENANCE_PAGES; pageNumber += 1) {
      const page = await this.backend(operation, (deadlineAt) =>
        this.client.listLocationSwitchedEvents(
          sessionId,
          {
            limit: PROVENANCE_PAGE_SIZE,
            ...(cursor ? { cursor } : {})
          },
          { deadlineAt }
        )
      );
      for (const event of page.events) {
        if (!isInsideProject(project, event.location.directory)) {
          throw new ToolError(
            "SCOPE",
            "Session history provenance is outside the selected project",
            false
          );
        }
        if (event.previous === null) {
          throw new ToolError(
            "SCOPE",
            "Session history provenance cannot be verified",
            false
          );
        }
        if (!isInsideProject(project, event.previous.location.directory)) {
          throw new ToolError(
            "SCOPE",
            "Session history provenance is outside the selected project",
            false
          );
        }
      }
      if (!page.cursor.next) return;
      cursor = page.cursor.next;
    }
    throw new ToolError("SCOPE", "Session history provenance cannot be verified", false);
  }

  private assertControlledSession(
    project: ProjectConfig,
    session: OpencodeSession,
    options: { requirePolicy?: boolean } = {}
  ): void {
    if (
      options.requirePolicy !== false &&
      !permissionPoliciesEqual(session.permissions, effectivePermissionPolicy(project))
    ) {
      throw new ToolError(
        "SCOPE",
        "Session permission policy is not compatible with Gateway control operations",
        false
      );
    }
    const managed = isGatewayManagedSession(session.metadata);
    const allowedByOwner = project.allowedSessionIds?.includes(session.id) ?? false;
    if (!managed && !allowedByOwner) {
      throw new ToolError(
        "SCOPE",
        "Session was not created by Gateway and is not explicitly allowed for control operations",
        false
      );
    }
  }

  private async lookupNativeMessage(
    sessionId: string,
    nativeId: string,
    operation: OperationContext
  ): Promise<NativeMessageLookup> {
    try {
      const message = await this.backend(operation, (deadlineAt) =>
        this.client.getMessage(sessionId, nativeId, { deadlineAt })
      );
      if (message.id !== nativeId) {
        throw new ToolError(
          "PROTOCOL",
          "OpenCode backend returned a mismatched message ID",
          false
        );
      }
      if (message.type === "user") {
        return {
          found: true,
          kind: "user",
          text: message.text,
          delivery: null,
          source: "history"
        };
      }
      return { found: true, kind: "other", source: "history" };
    } catch (error) {
      if (!(error instanceof ToolError && error.code === "NOT_FOUND")) throw error;
    }
    const inbox = await this.backend(operation, (deadlineAt) =>
      this.client.listInbox(sessionId, { deadlineAt })
    );
    const item = inbox.find((candidate) => candidate.id === nativeId);
    if (!item) return { found: false };
    if (item.sessionID !== sessionId) {
      throw new ToolError(
        "PROTOCOL",
        "OpenCode backend returned a mismatched message session ID",
        false
      );
    }
    if (item.type === "user") {
      return {
        found: true,
        kind: "user",
        text: item.text,
        delivery: item.delivery,
        source: "inbox"
      };
    }
    return { found: true, kind: "other", source: "inbox" };
  }

  private async reconcileMessage(
    projectId: string,
    requestId: string,
    sessionId: string,
    nativeId: string,
    text: string,
    operation: OperationContext
  ): Promise<SendMessageResult | null> {
    const lookup = await this.lookupNativeMessage(sessionId, nativeId, operation);
    if (!lookup.found) return null;
    if (
      lookup.kind !== "user" ||
      lookup.text !== text ||
      (lookup.delivery !== null && lookup.delivery !== "queue")
    ) {
      throw new ToolError(
        "VALIDATION",
        "requestId was already used with an incompatible payload",
        false
      );
    }
    return {
      projectId,
      sessionId,
      requestId,
      messageId: nativeId,
      accepted: true,
      delivery: "queue",
      resume: true,
      reconciled: true
    };
  }

  private async hasUncertainTurn(
    sessionId: string,
    operation: OperationContext
  ): Promise<boolean> {
    let page;
    try {
      page = await this.backend(operation, (deadlineAt) =>
        this.client.listMessages(sessionId, { limit: 20, order: "desc" }, { deadlineAt })
      );
    } catch (error) {
      if (
        error instanceof ToolError &&
        error.code === "PROTOCOL" &&
        error.message === OPENCODE_RESPONSE_TOO_LARGE_MESSAGE
      ) {
        throw new ToolError(
          "BUSY",
          "Session history exceeds the safe response limit; cannot verify idle state",
          false
        );
      }
      throw error;
    }
    const partialHistory =
      page.cursor.next !== null && page.messages.length >= 20;
    const ordered = [...page.messages].reverse();
    let latestUserIndex = -1;
    for (let index = 0; index < ordered.length; index += 1) {
      if (ordered[index]?.type === "user") latestUserIndex = index;
    }
    if (latestUserIndex < 0) return partialHistory;
    return !ordered
      .slice(latestUserIndex + 1)
      .some((message) => readIdleOutcome(message) !== null);
  }

  private async readStatusSnapshot(
    project: ProjectConfig,
    sessionId: string,
    targetMessageId: string | undefined,
    operation: OperationContext
  ): Promise<StatusSnapshot> {
    await this.getRawGuardedSession(project, sessionId, operation);
    const activeIds = await this.backend(operation, (deadlineAt) =>
      this.client.getActiveSessionIds({ deadlineAt })
    );
    const inbox: OpencodeInboxItem[] = await this.backend(operation, (deadlineAt) =>
      this.client.listInbox(sessionId, { deadlineAt })
    );
    const permissionItems = await this.backend(operation, (deadlineAt) =>
      this.client.listPermissions(sessionId, { deadlineAt })
    );
    const formItems = await this.backend(operation, (deadlineAt) =>
      this.client.listForms(sessionId, { deadlineAt })
    );
    const ownedPermissions = permissionItems.filter(
      (item) => item.sessionID === sessionId
    );
    const ownedForms = formItems.filter((item) => item.sessionID === sessionId);
    const active = activeIds.includes(sessionId);
    const baseEvidence = {
      targetMessageId: targetMessageId ?? null,
      assistantMessageId: null as string | null,
      idleMessageId: null as string | null,
      outcome: null as "succeeded" | "failed" | "interrupted" | null,
      inboxCount: inbox.length,
      pendingPermissions: ownedPermissions.length,
      pendingForms: ownedForms.length,
      activeInProcess: active
    };
    const snapshot = (
      state: SessionTaskState,
      source: SessionStatusSource,
      evidence: Partial<GetSessionStatusResult["evidence"]> = {},
      limitation: string | null = null
    ): StatusSnapshot => ({
      projectId: project.id,
      sessionId,
      targetMessageId: targetMessageId ?? null,
      state,
      source,
      limitation,
      evidence: { ...baseEvidence, ...evidence }
    });
    let messagePage;
    try {
      messagePage = await this.backend(operation, (deadlineAt) =>
        this.client.listMessages(sessionId, { limit: 50, order: "desc" }, { deadlineAt })
      );
    } catch (error) {
      if (
        error instanceof ToolError &&
        error.code === "PROTOCOL" &&
        error.message === OPENCODE_RESPONSE_TOO_LARGE_MESSAGE
      ) {
        return snapshot("unknown", "limited", {}, "history_response_too_large");
      }
      throw error;
    }
    const ordered = [...messagePage.messages].reverse();
    const partialHistory =
      messagePage.cursor.next !== null && messagePage.messages.length >= 50;
    const turnFor = (
      user: OpencodeMessage,
      userIndex: number
    ): {
      idle?: OpencodeMessage;
      assistant?: OpencodeMessage;
      hasNewerUser: boolean;
    } => {
      let assistant: OpencodeMessage | undefined;
      for (let cursor = userIndex + 1; cursor < ordered.length; cursor += 1) {
        const message = ordered[cursor]!;
        if (message.type === "user") {
          return { assistant, hasNewerUser: true };
        }
        if (message.type === "assistant" && !assistant) assistant = message;
        if (readIdleOutcome(message) !== null) {
          return { idle: message, assistant, hasNewerUser: false };
        }
      }
      return { assistant, hasNewerUser: false };
    };
    const terminalFromTurn = (turn: {
      idle?: OpencodeMessage;
      assistant?: OpencodeMessage;
    }): StatusSnapshot | null => {
      const outcome = readIdleOutcome(turn.idle);
      if (!outcome || !turn.idle) return null;
      return snapshot(outcome, "idle_marker", {
        assistantMessageId: turn.assistant?.id ?? null,
        idleMessageId: turn.idle.id,
        outcome
      });
    };

    if (targetMessageId) {
      if (inbox.some((item) => item.id === targetMessageId)) {
        return snapshot("queued", "inbox");
      }
      let targetIndex = -1;
      for (let index = 0; index < ordered.length; index += 1) {
        const message = ordered[index]!;
        if (message.id === targetMessageId && message.type === "user") {
          targetIndex = index;
          break;
        }
      }
      if (targetIndex < 0) {
        return snapshot("unknown", partialHistory ? "messages" : "unknown");
      }
      const target = ordered[targetIndex]!;
      const turn = turnFor(target, targetIndex);
      const terminal = terminalFromTurn(turn);
      if (terminal) return terminal;
      if (turn.hasNewerUser) return snapshot("unknown", "messages");
      if (ownedPermissions.length > 0) return snapshot("waiting_permission", "permission");
      if (ownedForms.length > 0) return snapshot("needs_input", "form");
      if (active) return snapshot("running", "active");
      return snapshot("unknown", "messages");
    }

    let latestUserIndex = -1;
    for (let index = 0; index < ordered.length; index += 1) {
      if (ordered[index]?.type === "user") latestUserIndex = index;
    }
    if (latestUserIndex < 0) {
      if (partialHistory) return snapshot("unknown", "messages");
      if (ownedPermissions.length > 0) return snapshot("waiting_permission", "permission");
      if (ownedForms.length > 0) return snapshot("needs_input", "form");
      if (active) return snapshot("running", "active");
      if (inbox.length > 0) return snapshot("queued", "inbox");
      return snapshot("idle", "session");
    }
    if (ownedPermissions.length > 0) return snapshot("waiting_permission", "permission");
    if (ownedForms.length > 0) return snapshot("needs_input", "form");
    if (active) return snapshot("running", "active");
    if (inbox.length > 0) return snapshot("queued", "inbox");
    const latest = ordered[latestUserIndex]!;
    const terminal = terminalFromTurn(turnFor(latest, latestUserIndex));
    if (terminal) return terminal;
    return snapshot("unknown", "messages");
  }

  private redactVisibleText(text: string): string {
    let output = text;
    for (const secret of this.redactionSecrets) {
      if (output.includes(secret)) {
        output = output.split(secret).join("[REDACTED]");
      }
    }
    return output;
  }

  private verifiedProject(projectId: string): ProjectConfig {
    if (typeof projectId !== "string" || projectId.trim().length === 0) {
      throw new ToolError("VALIDATION", "projectId is required", false);
    }
    try {
      return this.registry.getVerified(projectId);
    } catch {
      throw new ToolError("SCOPE", "Unknown or disallowed projectId", false);
    }
  }

  private safeDisplayText(value: string, maxBytes: number): string {
    return truncateUtf8(this.redactVisibleText(value), maxBytes).text;
  }

  private clipDisplayField(
    value: string,
    maxBytes: number
  ): { text: string; clipped: boolean } {
    const result = truncateUtf8(this.redactVisibleText(value), maxBytes);
    return { text: result.text, clipped: result.truncated };
  }

  private toPublicAgent(agent: OpencodeAgentInfo): PublicAgent {
    return {
      id: this.safeDisplayText(agent.id, 128),
      label: this.safeDisplayText(agent.name, 512),
      description:
        agent.description === undefined
          ? null
          : this.safeDisplayText(agent.description, 2048),
      available: isAgentSelectable(agent)
    };
  }

  private validateModelPart(
    value: unknown,
    field: "providerID" | "id" | "variant"
  ): string {
    if (
      typeof value !== "string" ||
      value.length === 0 ||
      value.length > 200 ||
      value.trim() !== value ||
      /[\s\u0000-\u001f\u007f]/.test(value)
    ) {
      throw new ToolError("VALIDATION", `Invalid model ${field}`, false);
    }
    return value;
  }

  private validateModelRefInput(input: unknown): {
    providerID: string;
    id: string;
    variant?: string;
  } {
    if (input === null || typeof input !== "object" || Array.isArray(input)) {
      throw new ToolError(
        "VALIDATION",
        "model must be an object with providerID and id",
        false
      );
    }
    const record = input as Record<string, unknown>;
    for (const key of Object.keys(record)) {
      if (key !== "providerID" && key !== "id" && key !== "variant") {
        throw new ToolError("VALIDATION", "model contains unsupported fields", false);
      }
    }
    const providerID = this.validateModelPart(record.providerID, "providerID");
    const id = this.validateModelPart(record.id, "id");
    const variant =
      record.variant === undefined
        ? undefined
        : this.validateModelPart(record.variant, "variant");
    return {
      providerID,
      id,
      ...(variant !== undefined ? { variant } : {})
    };
  }

  private validateAgentId(agent: unknown): string {
    if (typeof agent !== "string" || !AGENT_ID_PATTERN.test(agent)) {
      throw new ToolError("VALIDATION", "Invalid agent ID", false);
    }
    return agent;
  }

  private async resolveAvailableModel(
    project: ProjectConfig,
    model: { providerID: string; id: string; variant?: string },
    operation: OperationContext
  ): Promise<OpencodeModelInfo> {
    const models = await this.backend(operation, (deadlineAt) =>
      this.client.listModels(project.directory, { deadlineAt })
    );
    const found = models.find(
      (candidate) =>
        candidate.providerID === model.providerID && candidate.id === model.id
    );
    if (!found) {
      throw new ToolError(
        "NOT_FOUND",
        "Requested model was not found in the backend catalog",
        false
      );
    }
    if (!isModelAvailable(found)) {
      throw new ToolError(
        "VALIDATION",
        "Requested model is disabled or deprecated",
        false
      );
    }
    if (
      model.variant !== undefined &&
      !found.variants.some((variant) => variant.id === model.variant)
    ) {
      throw new ToolError(
        "VALIDATION",
        "Requested model variant is not available",
        false
      );
    }
    return found;
  }

  private async resolveAvailableAgent(
    project: ProjectConfig,
    agentId: string,
    operation: OperationContext
  ): Promise<OpencodeAgentInfo> {
    const agents = await this.backend(operation, (deadlineAt) =>
      this.client.listAgents(project.directory, { deadlineAt })
    );
    const found = agents.find((candidate) => candidate.id === agentId);
    if (!found) {
      throw new ToolError(
        "NOT_FOUND",
        "Requested agent was not found in the backend catalog",
        false
      );
    }
    if (!isAgentSelectable(found)) {
      throw new ToolError(
        "VALIDATION",
        "Requested agent is not selectable for sessions",
        false
      );
    }
    return found;
  }

  private async assertSessionIdle(
    sessionId: string,
    operation: OperationContext
  ): Promise<void> {
    const inbox = await this.backend(operation, (deadlineAt) =>
      this.client.listInbox(sessionId, { deadlineAt })
    );
    if (inbox.length > 0) {
      throw new ToolError("BUSY", "Session has pending inbox work", true);
    }
    const activeIds = await this.backend(operation, (deadlineAt) =>
      this.client.getActiveSessionIds({ deadlineAt })
    );
    if (activeIds.includes(sessionId)) {
      throw new ToolError("BUSY", "Session is currently running", true);
    }
    const permissions = await this.backend(operation, (deadlineAt) =>
      this.client.listPermissions(sessionId, { deadlineAt })
    );
    if (permissions.some((item) => item.sessionID === sessionId)) {
      throw new ToolError("BUSY", "Session has pending permission requests", true);
    }
    const forms = await this.backend(operation, (deadlineAt) =>
      this.client.listForms(sessionId, { deadlineAt })
    );
    if (forms.some((item) => item.sessionID === sessionId)) {
      throw new ToolError("BUSY", "Session has pending input forms", true);
    }
    if (await this.hasUncertainTurn(sessionId, operation)) {
      throw new ToolError("BUSY", "Session has an unfinished or uncertain turn", true);
    }
  }

  private buildPermissionList(
    sessionId: string,
    items: OpencodePermissionItem[]
  ): { permissions: PublicPermission[]; truncated: boolean } {
    const permissions: PublicPermission[] = [];
    let truncated = false;
    let usedBytes = 0;
    for (const item of items) {
      if (item.sessionID !== sessionId) {
        truncated = true;
        continue;
      }
      if (permissions.length >= MAX_OPERATOR_VISIBLE_ITEMS) {
        truncated = true;
        continue;
      }
      const requestId = this.clipDisplayField(item.id, 256);
      const action = this.clipDisplayField(item.action, 256);
      if (requestId.clipped || action.clipped) truncated = true;
      const resources: string[] = [];
      if (item.resources.length > MAX_PERMISSION_RESOURCES) truncated = true;
      for (
        let index = 0;
        index < Math.min(item.resources.length, MAX_PERMISSION_RESOURCES);
        index += 1
      ) {
        const resource = this.clipDisplayField(item.resources[index]!, 512);
        if (resource.clipped) truncated = true;
        resources.push(resource.text);
      }
      let message: string | null = null;
      if (item.message !== null) {
        const clipped = this.clipDisplayField(item.message, MAX_PERMISSION_MESSAGE_BYTES);
        if (clipped.clipped) truncated = true;
        message = clipped.text;
      }
      if (item.detailsOmitted) truncated = true;
      const publicItem: PublicPermission = {
        requestId: requestId.text,
        action: action.text,
        resources,
        message
      };
      const bytes = Buffer.byteLength(JSON.stringify(publicItem), "utf8");
      if (usedBytes + bytes + 1 > MAX_OPERATOR_VISIBLE_BYTES) {
        truncated = true;
        continue;
      }
      usedBytes += bytes + 1;
      permissions.push(publicItem);
    }
    return { permissions, truncated };
  }

  private buildFormList(
    sessionId: string,
    items: OpencodeFormItem[]
  ): { forms: PublicForm[]; truncated: boolean } {
    const forms: PublicForm[] = [];
    let truncated = false;
    let usedBytes = 0;
    for (const item of items) {
      if (item.sessionID !== sessionId) {
        truncated = true;
        continue;
      }
      if (forms.length >= MAX_OPERATOR_VISIBLE_ITEMS) {
        truncated = true;
        continue;
      }
      const formId = this.clipDisplayField(item.id, 256);
      const title = this.clipDisplayField(item.title, 512);
      if (formId.clipped || title.clipped) truncated = true;
      const fields: PublicFormField[] = [];
      if (item.fields.length > MAX_FORM_FIELDS) truncated = true;
      for (
        let index = 0;
        index < Math.min(item.fields.length, MAX_FORM_FIELDS);
        index += 1
      ) {
        const field = item.fields[index]!;
        const key = this.clipDisplayField(field.key, 128);
        const label = this.clipDisplayField(field.label, 512);
        const type = this.clipDisplayField(field.type, 64);
        if (key.clipped || label.clipped || type.clipped) truncated = true;
        fields.push({
          key: key.text,
          label: label.text,
          type: type.text,
          required: field.required
        });
      }
      if (item.detailsOmitted) truncated = true;
      const publicItem: PublicForm = {
        formId: formId.text,
        title: title.text,
        fields
      };
      const bytes = Buffer.byteLength(JSON.stringify(publicItem), "utf8");
      if (usedBytes + bytes + 1 > MAX_OPERATOR_VISIBLE_BYTES) {
        truncated = true;
        continue;
      }
      usedBytes += bytes + 1;
      forms.push(publicItem);
    }
    return { forms, truncated };
  }

  private validateSessionId(sessionId: string): void {
    if (
      typeof sessionId !== "string" ||
      sessionId.length === 0 ||
      sessionId.length > MAX_SESSION_ID_LENGTH ||
      !SESSION_ID_PATTERN.test(sessionId)
    ) {
      throw new ToolError("VALIDATION", "Invalid sessionId", false);
    }
  }

  private validateRequestId(requestId: string): void {
    if (
      typeof requestId !== "string" ||
      requestId.length === 0 ||
      requestId.length > MAX_REQUEST_ID_LENGTH ||
      !REQUEST_ID_PATTERN.test(requestId)
    ) {
      throw new ToolError(
        "VALIDATION",
        "requestId must be 1-128 characters of letters, digits, '.', '_', ':' or '-'",
        false
      );
    }
  }
}
