import { createHash } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import { isAbsolute } from "node:path";
import { ToolError } from "../mcp/results.js";
import {
  OpencodeClient,
  OpencodeClientError,
  type OpencodeSession
} from "../opencode/client.js";
import { UserError } from "../errors.js";
import {
  ProjectRegistry,
  projectPathKey,
  type ProjectConfig
} from "../security/projects.js";
import { SessionCursorStore, type SessionCursorContext } from "./cursors.js";

const DEFAULT_PAGE_SIZE = 20;
const MAX_PAGE_SIZE = 50;
const MAX_TITLE_LENGTH = 200;
const MAX_SEARCH_LENGTH = 200;
const MAX_REQUEST_ID_LENGTH = 128;
const MAX_SESSION_ID_LENGTH = 128;
const MAX_PROVENANCE_PAGES = 10;
const PROVENANCE_PAGE_SIZE = 50;
const DEFAULT_OPERATION_DEADLINE_MS = 15_000;
const DEFAULT_MAX_OPERATION_REQUESTS = 64;

const REQUEST_ID_PATTERN = /^[A-Za-z0-9._:-]+$/;
const SESSION_ID_PATTERN = /^ses[A-Za-z0-9._-]*$/;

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
};

export type SessionAccessorOptions = {
  operationDeadlineMs?: number;
  maxOperationRequests?: number;
  now?: () => number;
};

type OperationContext = {
  deadlineAt: number;
  remainingRequests: number;
};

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

function mapClientError(error: unknown): ToolError {
  if (error instanceof ToolError) return error;
  if (error instanceof OpencodeClientError) {
    if (error.code === "NOT_FOUND") {
      return new ToolError("NOT_FOUND", "OpenCode session was not found", false);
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

  constructor(
    private readonly client: OpencodeClient,
    private readonly registry: ProjectRegistry,
    private readonly cursors: SessionCursorStore = new SessionCursorStore(),
    options: SessionAccessorOptions = {}
  ) {
    this.operationDeadlineMs = options.operationDeadlineMs ?? DEFAULT_OPERATION_DEADLINE_MS;
    this.maxOperationRequests = options.maxOperationRequests ?? DEFAULT_MAX_OPERATION_REQUESTS;
    this.now = options.now ?? (() => Date.now());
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
      const session = await this.backend(operation, (deadlineAt) =>
        this.client.getSession(input.sessionId, { deadlineAt })
      );
      if (session.id !== input.sessionId) {
        throw new ToolError(
          "PROTOCOL",
          "OpenCode backend returned a mismatched session ID",
          false
        );
      }
      const guarded = await this.guardedSession(project, session, operation);
      return { projectId: project.id, session: guarded };
    } catch (error) {
      throw mapClientError(error);
    }
  }

  async createSession(input: CreateSessionInput): Promise<CreateSessionResult> {
    try {
      const project = this.verifiedProject(input.projectId);
      if (
        typeof input.requestId !== "string" ||
        input.requestId.length === 0 ||
        input.requestId.length > MAX_REQUEST_ID_LENGTH ||
        !REQUEST_ID_PATTERN.test(input.requestId)
      ) {
        throw new ToolError(
          "VALIDATION",
          "requestId must be 1-128 characters of letters, digits, '.', '_', ':' or '-'",
          false
        );
      }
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

      const operation = this.startOperation();
      await this.ensureCompatible(operation);
      const nativeId = nativeSessionId(project.id, input.requestId);
      let created: OpencodeSession;
      try {
        created = await this.backend(operation, (deadlineAt) =>
          this.client.createSession(
            {
              id: nativeId,
              title,
              location: { directory: project.directory }
            },
            { deadlineAt }
          )
        );
      } catch (error) {
        if (
          error instanceof ToolError &&
          (error.code === "TIMEOUT_OR_UNKNOWN" || error.code === "UPSTREAM_UNAVAILABLE")
        ) {
          const reconciled = await this.reconcileCreate(project, nativeId, title, operation);
          if (reconciled) {
            return { projectId: project.id, requestId: input.requestId, session: reconciled };
          }
        }
        throw error;
      }
      const session = await this.validateCreateResult(project, created, nativeId, title, operation);
      return { projectId: project.id, requestId: input.requestId, session };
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

  private async reconcileCreate(
    project: ProjectConfig,
    nativeId: string,
    title: string,
    operation: OperationContext
  ): Promise<PublicSession | null> {
    let existing: OpencodeSession;
    try {
      existing = await this.backend(operation, (deadlineAt) =>
        this.client.getSession(nativeId, { deadlineAt })
      );
    } catch (error) {
      if (error instanceof ToolError && error.code === "NOT_FOUND") return null;
      return null;
    }
    return await this.validateCreateResult(project, existing, nativeId, title, operation);
  }

  private async validateCreateResult(
    project: ProjectConfig,
    session: OpencodeSession,
    nativeId: string,
    title: string,
    operation: OperationContext
  ): Promise<PublicSession> {
    if (session.id !== nativeId) {
      throw new ToolError(
        "PROTOCOL",
        "OpenCode backend returned a mismatched session ID",
        false
      );
    }
    if (session.title !== title) {
      throw new ToolError(
        "VALIDATION",
        "requestId was already used with an incompatible payload",
        false
      );
    }
    return await this.guardedSession(project, session, operation);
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
    if (!isInsideProject(project, session.location.directory)) {
      throw new ToolError("SCOPE", "Session is outside the selected project", false);
    }
    if (session.parentID !== undefined || session.fork !== undefined) {
      throw new ToolError(
        "SCOPE",
        "Inherited session history provenance cannot be verified",
        false
      );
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
}
