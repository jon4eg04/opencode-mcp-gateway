import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { readFile } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { loadFixture } from "./opencode-v2-mock.js";
import { listenOnFreeTestPort } from "./test-port.js";

export type BackendSession = {
  id: string;
  projectID: string;
  cost: number;
  tokens: {
    input: number;
    output: number;
    reasoning: number;
    cache: { read: number; write: number };
  };
  time: { created: number; updated: number; archived?: number; idle?: number };
  title?: string;
  agent?: string;
  model?: { id: string; providerID: string; variant?: string };
  permissions?: Array<{ action: string; resource: string; effect: string }>;
  location: { directory: string };
  metadata?: Record<string, unknown>;
  [key: string]: unknown;
};

export type LocationSwitchEvent = {
  id: string;
  type: "location-switched";
  time: { created: number };
  location: { directory: string };
  previous: { location: { directory: string } } | null;
  metadata?: Record<string, unknown>;
};

export type BackendInboxUserItem = {
  id: string;
  sessionID: string;
  time: { created: number };
  type: "user";
  payload: { text: string };
  delivery: "steer" | "queue";
};

export type BackendMessage = Record<string, any> & {
  id: string;
  type: string;
  time: { created: number } & Record<string, unknown>;
};

export type BackendUserRecord = {
  id: string;
  sessionId: string;
  text: string;
  delivery: "steer" | "queue";
  createdAt: number;
};

export type RecordedBackendRequest = {
  method: string;
  pathname: string;
  query: Record<string, string>;
  authorization: string | undefined;
  body: unknown;
  range?: string | null;
};

type NativeCursorState = {
  filterKey: string;
  offset: number;
  limit: number;
};

type MessageCursorState = {
  sessionId: string;
  type: string | undefined;
  order: "asc" | "desc";
  limit: number;
  offset: number;
};

type Behavior = {
  failBeforeCreateStatus?: number;
  commitThenFailStatus?: number;
  ignoreCreateModel?: boolean;
  ignoreCreateAgent?: boolean;
  injectForeignSessionOnList?: boolean;
  failListStatus?: number;
  returnHtmlOnList?: boolean;
  corruptSessionEnvelope?: boolean;
  infoVersion?: string;
  failInfoStatus?: number;
  messageDelayMs?: number;
  failPromptStatus?: number;
  commitThenFailPromptStatus?: number;
  promptDelayMs?: number;
  promptResponseSessionMismatch?: boolean;
  promptResponseIdMismatch?: boolean;
  persistentMessageCursor?: boolean;
  switchModelDelayMs?: number;
  ignoreSwitchModel?: boolean;
  failSwitchModelStatus?: number;
  commitThenFailSwitchModelStatus?: number;
  ignorePatchPermissions?: boolean;
  failPatchPermissionsStatus?: number;
  commitThenFailPatchPermissionsStatus?: number;
  switchAgentDelayMs?: number;
  ignoreSwitchAgent?: boolean;
  failSwitchAgentStatus?: number;
  commitThenFailSwitchAgentStatus?: number;
  onRequest?: (
    method: string,
    pathname: string,
    query: Record<string, string>
  ) => void;
  failInterruptStatus?: number;
  failDiffStatus?: number;
  failFsReadStatus?: number;
  forceFsRead416?: boolean;
  fsReadWrongContentRange?: boolean;
  failVcsInfoStatus?: number;
  failVcsStatusStatus?: number;
  ignoreFsRange?: boolean;
  fsReadCorruptBytes?: boolean;
  vcsLocationOverride?: string;
  onFsRead?: (
    relativePath: string,
    absolutePath: string,
    location: string
  ) => void | Promise<void>;
  messageOrder?: "timestamp" | "insertion";
};

export type SessionBackendOptions = {
  password?: string;
  behavior?: Behavior;
};

export type CompleteTurnOptions = {
  assistantText?: string;
  assistantParts?: unknown[];
  assistantId?: string;
  idleId?: string;
  outcome?: "succeeded" | "failed" | "interrupted";
  keepActive?: boolean;
};

export type SessionBackend = {
  url: string;
  sessions: BackendSession[];
  models: Array<Record<string, any>>;
  agents: Array<Record<string, any>>;
  locationSwitches: Map<string, LocationSwitchEvent[]>;
  historyMessages: Map<string, BackendMessage[]>;
  inboxItems: Map<string, BackendInboxUserItem[]>;
  activeSessions: Set<string>;
  permissions: Map<string, unknown[]>;
  forms: Map<string, unknown[]>;
  diffBySession: Map<string, Array<Record<string, unknown>>>;
  vcsInfo: Map<string, Record<string, unknown>>;
  vcsFiles: Map<string, Array<Record<string, unknown>>>;
  requests: RecordedBackendRequest[];
  behavior: Behavior;
  seedSession: (session: Partial<BackendSession> & { id: string; directory: string }) => BackendSession;
  seedModel: (model: Record<string, any>) => void;
  seedAgent: (agent: Record<string, any>) => void;
  seedDiff: (sessionId: string, files: Array<Record<string, unknown>>) => void;
  seedVcsInfo: (directory: string, info: Record<string, unknown>) => void;
  seedVcsStatus: (directory: string, files: Array<Record<string, unknown>>) => void;
  seedLocationSwitches: (sessionId: string, events: LocationSwitchEvent[]) => void;
  seedHistoryMessage: (sessionId: string, message: BackendMessage) => void;
  seedInboxItem: (sessionId: string, item: BackendInboxUserItem) => void;
  seedPermission: (sessionId: string, item?: Record<string, unknown>) => void;
  seedForm: (sessionId: string, item?: Record<string, unknown>) => void;
  deliverUserMessage: (sessionId: string, messageId: string) => BackendMessage | null;
  completeTurn: (
    sessionId: string,
    options?: CompleteTurnOptions
  ) => { assistantMessageId: string | null; idleMessageId: string | null };
  close: () => Promise<void>;
};

const BASE_SESSION = loadFixture<{ data: BackendSession }>("responses/session.json").data;
const PERMISSION_FIXTURE = loadFixture<{ data: Array<Record<string, unknown>> }>(
  "responses/permission-list.json"
).data[0]!;
const FORM_FIXTURE = loadFixture<{ data: Array<Record<string, unknown>> }>(
  "responses/form-list.json"
).data[0]!;
const ASSISTANT_FIXTURE = loadFixture<{ data: Array<Record<string, any>> }>(
  "responses/message-list.json"
).data.find((message) => message.type === "assistant")!;

export function makeSession(
  options: Partial<BackendSession> & { id: string; directory: string }
): BackendSession {
  const { directory, ...rest } = options;
  return {
    ...structuredClone(BASE_SESSION),
    ...rest,
    id: options.id,
    title: options.title ?? "Fixture session",
    location: { directory },
    metadata: options.metadata ?? {}
  };
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  const text = Buffer.concat(chunks).toString("utf8");
  if (!text) return undefined;
  return JSON.parse(text) as unknown;
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

export async function startSessionBackend(
  options: SessionBackendOptions = {}
): Promise<SessionBackend> {
  const password = options.password ?? "fixture-backend-password";
  const expectedAuth = `Basic ${Buffer.from(`opencode:${password}`, "utf8").toString("base64")}`;
  const requests: RecordedBackendRequest[] = [];
  const sessions: BackendSession[] = [];
  const models: Array<Record<string, any>> = [
    {
      id: "fixture-model",
      modelID: "fixture-model",
      providerID: "fixture-provider",
      type: "chat",
      family: "fixture",
      name: "Fixture Model",
      package: "fixture-provider-package-secret",
      settings: { apiKey: "MODEL_SETTINGS_SENTINEL" },
      headers: { Authorization: "Bearer MODEL_HEADER_SENTINEL" },
      capabilities: { tools: true, input: ["text"], output: ["text"], temperature: false },
      variants: [{ id: "low" }, { id: "high" }],
      experimental: {},
      time: { released: 1700000000000 },
      cost: [],
      status: "active",
      enabled: true,
      limit: { context: 100000, output: 10000 }
    },
    {
      id: "fixture-alt-model",
      modelID: "fixture-alt-model",
      providerID: "fixture-provider",
      type: "chat",
      family: "fixture",
      name: "Alternate Fixture Model",
      package: "fixture-provider-package-secret",
      capabilities: { tools: true, input: ["text"], output: ["text"] },
      variants: [{ id: "fast" }],
      time: { released: 1700000001000 },
      cost: [],
      status: "active",
      enabled: true,
      limit: { context: 200000, output: 20000 }
    },
    {
      id: "fixture-disabled-model",
      modelID: "fixture-disabled-model",
      providerID: "fixture-provider",
      type: "chat",
      family: "fixture",
      name: "Disabled Fixture Model",
      capabilities: { tools: true, input: ["text"], output: ["text"] },
      variants: [],
      time: { released: 1700000002000 },
      cost: [],
      status: "active",
      enabled: false,
      limit: { context: 100000, output: 10000 }
    },
    {
      id: "fixture-deprecated-model",
      modelID: "fixture-deprecated-model",
      providerID: "fixture-provider",
      type: "chat",
      family: "fixture",
      name: "Deprecated Fixture Model",
      capabilities: { tools: true, input: ["text"], output: ["text"] },
      variants: [],
      time: { released: 1700000003000 },
      cost: [],
      status: "deprecated",
      enabled: true,
      limit: { context: 100000, output: 10000 }
    }
  ];
  const agents: Array<Record<string, any>> = [
    {
      id: "build",
      name: "Build",
      description: "Fixture build agent",
      request: { apiKey: "AGENT_REQUEST_SENTINEL" },
      system: "AGENT_SYSTEM_SENTINEL",
      instructions: {
        selected: "AGENT_SELECTED_SENTINEL",
        unselected: "AGENT_UNSELECTED_SENTINEL"
      },
      mode: "primary",
      hidden: false,
      permissions: [{ action: "*", resource: "*", effect: "allow" }]
    },
    {
      id: "plan",
      name: "Plan",
      description: "Fixture plan agent",
      request: {},
      mode: "primary",
      hidden: false,
      permissions: [
        { action: "*", resource: "*", effect: "allow" },
        { action: "edit", resource: "PLAN_PERMISSION_SENTINEL", effect: "deny" }
      ]
    },
    {
      id: "explore",
      name: "Explore",
      description: "Fixture explore subagent",
      request: {},
      mode: "subagent",
      hidden: false,
      permissions: [{ action: "*", resource: "*", effect: "allow" }]
    },
    {
      id: "title",
      name: "Title",
      description: "Fixture hidden agent",
      request: {},
      mode: "primary",
      hidden: true,
      permissions: [{ action: "*", resource: "*", effect: "allow" }]
    }
  ];
  const locationSwitches = new Map<string, LocationSwitchEvent[]>();
  const historyMessages = new Map<string, BackendMessage[]>();
  const inboxItems = new Map<string, BackendInboxUserItem[]>();
  const activeSessions = new Set<string>();
  const permissions = new Map<string, unknown[]>();
  const forms = new Map<string, unknown[]>();
  const diffBySession = new Map<string, Array<Record<string, unknown>>>();
  const vcsInfo = new Map<string, Record<string, unknown>>();
  const vcsFiles = new Map<string, Array<Record<string, unknown>>>();
  const userRecords = new Map<string, BackendUserRecord>();
  const nativeCursors = new Map<string, NativeCursorState>();
  const messageCursors = new Map<string, MessageCursorState>();
  const behavior: Behavior = { ...(options.behavior ?? {}) };
  let clock = 1_700_000_000_000;
  let switchCounter = 0;
  let cursorCounter = 0;
  let messageCounter = 0;

  const nextClock = (): number => {
    clock += 1000;
    return clock;
  };

  const seedSession = (
    input: Partial<BackendSession> & { id: string; directory: string }
  ): BackendSession => {
    const session = makeSession(input);
    const existingIndex = sessions.findIndex((item) => item.id === session.id);
    if (existingIndex >= 0) sessions[existingIndex] = session;
    else sessions.push(session);
    return session;
  };

  const projectDirectoryFallback = (): string => {
    const directory = sessions[0]?.location.directory;
    return directory ?? "/workspace/example-project";
  };

  const filterKey = (directory: string, search: string, limit: number): string =>
    JSON.stringify({ directory, search, limit });

  const filtered = (directory: string, search: string): BackendSession[] => {
    const lower = search.toLowerCase();
    return [...sessions]
      .filter((session) => session.location.directory === directory)
      .filter((session) => !search || (session.title ?? "").toLowerCase().includes(lower))
      .sort((a, b) => b.time.created - a.time.created);
  };

  const deliverUserMessage = (sessionId: string, messageId: string): BackendMessage | null => {
    const inbox = inboxItems.get(sessionId) ?? [];
    const index = inbox.findIndex((item) => item.id === messageId);
    const item = index >= 0 ? inbox[index] : undefined;
    const record = userRecords.get(messageId);
    if (index >= 0) inbox.splice(index, 1);
    const existing = (historyMessages.get(sessionId) ?? []).find(
      (message) => message.id === messageId
    );
    if (existing) return existing;
    const text = record?.text ?? item?.payload.text;
    if (typeof text !== "string") return null;
    const history = historyMessages.get(sessionId) ?? [];
    const message: BackendMessage = {
      id: messageId,
      time: { created: record?.createdAt ?? item?.time.created ?? nextClock() },
      text,
      type: "user"
    };
    history.push(message);
    historyMessages.set(sessionId, history);
    return message;
  };

  const completeTurn = (
    sessionId: string,
    completeOptions: CompleteTurnOptions = {}
  ): { assistantMessageId: string | null; idleMessageId: string | null } => {
    let assistantMessageId: string | null = null;
    let idleMessageId: string | null = null;
    const history = historyMessages.get(sessionId) ?? [];
    if (
      completeOptions.assistantText !== undefined ||
      completeOptions.assistantParts !== undefined
    ) {
      assistantMessageId =
        completeOptions.assistantId ?? `msg_assistant_fixture_${(messageCounter += 1)}`;
      const assistant: BackendMessage = structuredClone(
        ASSISTANT_FIXTURE
      ) as BackendMessage;
      assistant.id = assistantMessageId;
      assistant.time = { created: nextClock(), completed: clock + 10 };
      assistant.content = completeOptions.assistantParts ?? [
        { type: "text", text: completeOptions.assistantText ?? "" }
      ];
      history.push(assistant);
    }
    if (completeOptions.outcome !== undefined) {
      idleMessageId = completeOptions.idleId ?? `msg_idle_fixture_${(messageCounter += 1)}`;
      history.push({
        id: idleMessageId,
        time: { created: nextClock() },
        type: "idle",
        outcome: completeOptions.outcome
      });
    }
    historyMessages.set(sessionId, history);
    const session = sessions.find((item) => item.id === sessionId);
    if (session) {
      session.time = {
        ...session.time,
        updated: clock,
        idle: completeOptions.outcome ? clock : session.time.idle
      };
      if (completeOptions.outcome) session.outcome = completeOptions.outcome;
    }
    if (!completeOptions.keepActive) activeSessions.delete(sessionId);
    return { assistantMessageId, idleMessageId };
  };

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const method = (req.method ?? "GET").toUpperCase();
    const pathname = url.pathname;
    const query = Object.fromEntries(url.searchParams);
    const authorization = req.headers.authorization;
    let body: unknown;
    if (method === "POST" || method === "PUT" || method === "PATCH") {
      try {
        body = await readJsonBody(req);
      } catch {
        sendJson(res, 400, { error: "invalid_json" });
        return;
      }
    }
    requests.push({
      method,
      pathname,
      query,
      authorization,
      body,
      range: typeof req.headers.range === "string" ? req.headers.range : null
    });
    behavior.onRequest?.(method, pathname, query);

    if (authorization !== expectedAuth) {
      sendJson(res, 401, { error: "unauthorized" });
      return;
    }

    if (method === "GET" && pathname === "/api/info") {
      if (behavior.failInfoStatus) {
        sendJson(res, behavior.failInfoStatus, { error: "info_unavailable" });
        return;
      }
      const info = loadFixture<Record<string, unknown>>("responses/server-info.json");
      sendJson(res, 200, {
        ...info,
        ...(behavior.infoVersion ? { version: behavior.infoVersion } : {})
      });
      return;
    }

    if (method === "POST" && pathname === "/api/session") {
      if (behavior.failBeforeCreateStatus) {
        sendJson(res, behavior.failBeforeCreateStatus, { error: "upstream_failure" });
        return;
      }
      const payload = (body ?? {}) as {
        id?: unknown;
        title?: unknown;
        location?: { directory?: unknown };
        metadata?: unknown;
        permissions?: unknown;
        agent?: unknown;
        model?: unknown;
      };
      const id = typeof payload.id === "string" ? payload.id : `ses_${randomBytes(8).toString("hex")}`;
      let session = sessions.find((item) => item.id === id);
      if (!session) {
        clock += 1000;
        session = makeSession({
          id,
          directory:
            typeof payload.location?.directory === "string"
              ? payload.location.directory
              : "/workspace/default",
          title: typeof payload.title === "string" ? payload.title : "Untitled session",
          metadata:
            payload.metadata && typeof payload.metadata === "object"
              ? (payload.metadata as Record<string, unknown>)
              : {},
          ...(Array.isArray(payload.permissions)
            ? {
                permissions: payload.permissions as Array<{
                  action: string;
                  resource: string;
                  effect: string;
                }>
              }
            : {}),
          ...(typeof payload.agent === "string" && !behavior.ignoreCreateAgent
            ? { agent: payload.agent }
            : {}),
          ...(!behavior.ignoreCreateModel &&
          payload.model &&
          typeof payload.model === "object" &&
          typeof (payload.model as { providerID?: unknown }).providerID === "string" &&
          typeof (payload.model as { id?: unknown }).id === "string"
            ? {
                model: {
                  providerID: (payload.model as { providerID: string }).providerID,
                  id: (payload.model as { id: string }).id,
                  ...(typeof (payload.model as { variant?: unknown }).variant === "string"
                    ? { variant: (payload.model as { variant: string }).variant }
                    : {})
                }
              }
            : {}),
          time: { created: clock, updated: clock + 100 }
        });
        sessions.push(session);
      }
      if (behavior.commitThenFailStatus) {
        sendJson(res, behavior.commitThenFailStatus, { error: "upstream_uncertain" });
        return;
      }
      sendJson(res, 200, { data: session });
      return;
    }

    if (method === "GET" && pathname === "/api/session") {
      if (behavior.failListStatus) {
        sendJson(res, behavior.failListStatus, { error: "list_failed" });
        return;
      }
      if (behavior.returnHtmlOnList) {
        res.writeHead(200, { "content-type": "text/html" });
        res.end("<html>fixture-list-html-secret</html>");
        return;
      }
      const directory = query.directory ?? "/workspace/example-project";
      const search = query.search ?? "";
      const requestedLimit = Math.max(1, Math.min(50, Number(query.limit ?? "50") || 50));
      let state: NativeCursorState;
      if (query.cursor) {
        const found = nativeCursors.get(query.cursor);
        if (!found) {
          sendJson(res, 400, { error: "invalid_cursor" });
          return;
        }
        state = found;
      } else {
        state = {
          filterKey: filterKey(directory, search, requestedLimit),
          offset: 0,
          limit: requestedLimit
        };
      }
      const rows = filtered(directory, search);
      const page = rows.slice(state.offset, state.offset + state.limit);
      const nextOffset = state.offset + state.limit;
      let next: string | null = null;
      if (nextOffset < rows.length) {
        cursorCounter += 1;
        next = `native_cursor_${cursorCounter}`;
        nativeCursors.set(next, { ...state, offset: nextOffset });
      }
      const data = page.map((session) => structuredClone(session));
      if (behavior.injectForeignSessionOnList) {
        data.push(
          makeSession({
            id: "ses_foreign_injected",
            directory: "/workspace/forbidden-project",
            title: "Foreign injected session",
            metadata: { sentinel: "FOREIGN_RAW_PAYLOAD_SENTINEL" }
          })
        );
      }
      if (behavior.corruptSessionEnvelope) {
        sendJson(res, 200, { data, cursor: { previous: null, next: null }, unexpected: true });
        return;
      }
      sendJson(res, 200, { data, cursor: { previous: null, next } });
      return;
    }

    if (method === "GET" && pathname === "/api/model") {
      const directory = query["location[directory]"] ?? projectDirectoryFallback();
      sendJson(res, 200, { location: { directory }, data: structuredClone(models) });
      return;
    }

    if (method === "GET" && pathname === "/api/agent") {
      const directory = query["location[directory]"] ?? projectDirectoryFallback();
      sendJson(res, 200, { location: { directory }, data: structuredClone(agents) });
      return;
    }

    if (method === "GET" && pathname === "/api/session/active") {
      sendJson(res, 200, {
        data: Object.fromEntries(
          [...activeSessions].map((sessionId) => [sessionId, { type: "running" }])
        )
      });
      return;
    }

    const sessionGet = pathname.match(/^\/api\/session\/([^/]+)$/);
    if (method === "GET" && sessionGet) {
      const sessionId = decodeURIComponent(sessionGet[1] ?? "");
      const session = sessions.find((item) => item.id === sessionId);
      if (!session) {
        sendJson(res, 404, { error: "session_not_found" });
        return;
      }
      sendJson(res, 200, { data: structuredClone(session) });
      return;
    }

    const sessionPatch = pathname.match(/^\/api\/session\/([^/]+)$/);
    if (method === "PATCH" && sessionPatch) {
      if (behavior.failPatchPermissionsStatus) {
        sendJson(res, behavior.failPatchPermissionsStatus, { error: "patch_permissions_failed" });
        return;
      }
      const sessionId = decodeURIComponent(sessionPatch[1] ?? "");
      const session = sessions.find((item) => item.id === sessionId);
      if (!session) {
        sendJson(res, 404, { error: "session_not_found" });
        return;
      }
      const payload = (body ?? {}) as { permissions?: unknown };
      if (!Array.isArray(payload.permissions)) {
        sendJson(res, 400, { error: "invalid_permissions" });
        return;
      }
      if (!behavior.ignorePatchPermissions) {
        session.permissions = structuredClone(payload.permissions) as BackendSession["permissions"];
      }
      if (behavior.commitThenFailPatchPermissionsStatus) {
        sendJson(res, behavior.commitThenFailPatchPermissionsStatus, { error: "patch_uncertain" });
        return;
      }
      res.writeHead(204);
      res.end();
      return;
    }

    const promptRoute = pathname.match(/^\/api\/session\/([^/]+)\/prompt$/);
    if (method === "POST" && promptRoute) {
      if (behavior.promptDelayMs && behavior.promptDelayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, behavior.promptDelayMs));
      }
      if (behavior.failPromptStatus) {
        sendJson(res, behavior.failPromptStatus, { error: "prompt_failed" });
        return;
      }
      const sessionId = decodeURIComponent(promptRoute[1] ?? "");
      if (!sessions.some((item) => item.id === sessionId)) {
        sendJson(res, 404, { error: "session_not_found" });
        return;
      }
      const payload = (body ?? {}) as {
        id?: unknown;
        text?: unknown;
        delivery?: unknown;
      };
      const id =
        typeof payload.id === "string" ? payload.id : `msg_${randomBytes(6).toString("hex")}`;
      const delivery = payload.delivery === "steer" ? "steer" : payload.delivery === "queue" ? "queue" : "steer";
      const text = typeof payload.text === "string" ? payload.text : "";
      const existing = userRecords.get(id);
      if (existing) {
        if (existing.sessionId !== sessionId) {
          sendJson(res, 409, { error: "conflict" });
          return;
        }
        sendJson(res, 200, {
          data: {
            id,
            sessionID: sessionId,
            time: { created: existing.createdAt },
            type: "user",
            payload: { text: existing.text },
            delivery: existing.delivery
          }
        });
        return;
      }
      const createdAt = nextClock();
      const record: BackendUserRecord = {
        id,
        sessionId,
        text,
        delivery,
        createdAt
      };
      userRecords.set(id, record);
      const item: BackendInboxUserItem = {
        id,
        sessionID: sessionId,
        time: { created: createdAt },
        type: "user",
        payload: { text },
        delivery
      };
      const inbox = inboxItems.get(sessionId) ?? [];
      inbox.push(item);
      inboxItems.set(sessionId, inbox);
      if (behavior.commitThenFailPromptStatus) {
        sendJson(res, behavior.commitThenFailPromptStatus, { error: "prompt_uncertain" });
        return;
      }
      sendJson(res, 200, {
        data: {
          ...structuredClone(item),
          ...(behavior.promptResponseIdMismatch
            ? { id: "msg_mismatched_response_fixture" }
            : {}),
          ...(behavior.promptResponseSessionMismatch
            ? { sessionID: "ses_mismatched_response_fixture" }
            : {})
        }
      });
      return;
    }

    const switchModelRoute = pathname.match(/^\/api\/session\/([^/]+)\/model$/);
    if (method === "POST" && switchModelRoute) {
      if (behavior.switchModelDelayMs && behavior.switchModelDelayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, behavior.switchModelDelayMs));
      }
      if (behavior.failSwitchModelStatus) {
        sendJson(res, behavior.failSwitchModelStatus, { error: "switch_model_failed" });
        return;
      }
      const sessionId = decodeURIComponent(switchModelRoute[1] ?? "");
      const session = sessions.find((item) => item.id === sessionId);
      if (!session) {
        sendJson(res, 404, { error: "session_not_found" });
        return;
      }
      const payload = (body ?? {}) as { model?: { providerID?: unknown; id?: unknown; variant?: unknown } };
      const modelRef = payload.model;
      if (
        !modelRef ||
        typeof modelRef.providerID !== "string" ||
        typeof modelRef.id !== "string"
      ) {
        sendJson(res, 400, { error: "invalid_model" });
        return;
      }
      if (!behavior.ignoreSwitchModel) {
        session.model = {
          providerID: modelRef.providerID,
          id: modelRef.id,
          ...(typeof modelRef.variant === "string" ? { variant: modelRef.variant } : {})
        };
      }
      if (behavior.commitThenFailSwitchModelStatus) {
        sendJson(res, behavior.commitThenFailSwitchModelStatus, { error: "switch_model_uncertain" });
        return;
      }
      res.writeHead(204);
      res.end();
      return;
    }

    const switchAgentRoute = pathname.match(/^\/api\/session\/([^/]+)\/agent$/);
    if (method === "POST" && switchAgentRoute) {
      if (behavior.switchAgentDelayMs && behavior.switchAgentDelayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, behavior.switchAgentDelayMs));
      }
      if (behavior.failSwitchAgentStatus) {
        sendJson(res, behavior.failSwitchAgentStatus, { error: "switch_agent_failed" });
        return;
      }
      const sessionId = decodeURIComponent(switchAgentRoute[1] ?? "");
      const session = sessions.find((item) => item.id === sessionId);
      if (!session) {
        sendJson(res, 404, { error: "session_not_found" });
        return;
      }
      const payload = (body ?? {}) as { agent?: unknown };
      if (typeof payload.agent !== "string") {
        sendJson(res, 400, { error: "invalid_agent" });
        return;
      }
      if (!behavior.ignoreSwitchAgent) {
        session.agent = payload.agent;
      }
      if (behavior.commitThenFailSwitchAgentStatus) {
        sendJson(res, behavior.commitThenFailSwitchAgentStatus, { error: "switch_agent_uncertain" });
        return;
      }
      res.writeHead(204);
      res.end();
      return;
    }

    const interruptRoute = pathname.match(/^\/api\/session\/([^/]+)\/interrupt$/);
    if (method === "POST" && interruptRoute) {
      if (behavior.failInterruptStatus) {
        sendJson(res, behavior.failInterruptStatus, { error: "interrupt_failed" });
        return;
      }
      const sessionId = decodeURIComponent(interruptRoute[1] ?? "");
      if (!sessions.some((item) => item.id === sessionId)) {
        sendJson(res, 404, { error: "session_not_found" });
        return;
      }
      const wasActive = activeSessions.delete(sessionId);
      sendJson(res, 200, { interrupted: wasActive });
      return;
    }

    const inboxRoute = pathname.match(/^\/api\/session\/([^/]+)\/inbox$/);
    if (method === "GET" && inboxRoute) {
      const sessionId = decodeURIComponent(inboxRoute[1] ?? "");
      if (!sessions.some((item) => item.id === sessionId)) {
        sendJson(res, 404, { error: "session_not_found" });
        return;
      }
      sendJson(res, 200, { data: structuredClone(inboxItems.get(sessionId) ?? []) });
      return;
    }

    const permissionRoute = pathname.match(/^\/api\/session\/([^/]+)\/permission$/);
    if (method === "GET" && permissionRoute) {
      const sessionId = decodeURIComponent(permissionRoute[1] ?? "");
      if (!sessions.some((item) => item.id === sessionId)) {
        sendJson(res, 404, { error: "session_not_found" });
        return;
      }
      sendJson(res, 200, { data: structuredClone(permissions.get(sessionId) ?? []) });
      return;
    }

    const formRoute = pathname.match(/^\/api\/session\/([^/]+)\/form$/);
    if (method === "GET" && formRoute) {
      const sessionId = decodeURIComponent(formRoute[1] ?? "");
      if (!sessions.some((item) => item.id === sessionId)) {
        sendJson(res, 404, { error: "session_not_found" });
        return;
      }
      sendJson(res, 200, { data: structuredClone(forms.get(sessionId) ?? []) });
      return;
    }

    const messages = pathname.match(/^\/api\/session\/([^/]+)\/message$/);
    if (method === "GET" && messages) {
      if (behavior.messageDelayMs && behavior.messageDelayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, behavior.messageDelayMs));
      }
      const sessionId = decodeURIComponent(messages[1] ?? "");
      if (!sessions.some((item) => item.id === sessionId)) {
        sendJson(res, 404, { error: "session_not_found" });
        return;
      }
      if (query.type === "location-switched") {
        const events = locationSwitches.get(sessionId) ?? [];
        const limit = Math.max(1, Math.min(50, Number(query.limit ?? "50") || 50));
        const offset = query.cursor ? Number(query.cursor.replace(/^native_cursor_/, "")) || 0 : 0;
        const page = structuredClone(events.slice(offset, offset + limit));
        let next: string | null = null;
        if (offset + limit < events.length) {
          cursorCounter += 1;
          next = `native_cursor_${offset + limit}`;
        }
        sendJson(res, 200, { data: page, cursor: { previous: null, next } });
        return;
      }
      let state: MessageCursorState;
      if (query.cursor) {
        const found = messageCursors.get(query.cursor);
        if (!found || found.sessionId !== sessionId) {
          sendJson(res, 400, { error: "invalid_cursor" });
          return;
        }
        state = found;
      } else {
        state = {
          sessionId,
          type: query.type,
          order: query.order === "asc" ? "asc" : "desc",
          limit: Math.max(1, Math.min(50, Number(query.limit ?? "50") || 50)),
          offset: 0
        };
      }
      const indexed = [...(historyMessages.get(sessionId) ?? [])]
        .map((message, index) => ({ message, index }))
        .filter((entry) => !state.type || entry.message.type === state.type);
      indexed.sort((a, b) => {
        if (behavior.messageOrder === "insertion") {
          return state.order === "asc" ? a.index - b.index : b.index - a.index;
        }
        const createdDiff =
          state.order === "asc"
            ? a.message.time.created - b.message.time.created
            : b.message.time.created - a.message.time.created;
        if (createdDiff !== 0) return createdDiff;
        return state.order === "asc" ? a.index - b.index : b.index - a.index;
      });
      const rows = indexed.map((entry) => entry.message);
      const page = structuredClone(rows.slice(state.offset, state.offset + state.limit));
      const nextOffset = state.offset + state.limit;
      let next: string | null = null;
      const hasMore = nextOffset < rows.length;
      const boundaryOnly =
        behavior.persistentMessageCursor === true && page.length > 0 && !hasMore;
      if (hasMore || boundaryOnly) {
        cursorCounter += 1;
        next = `native_cursor_msg_${cursorCounter}`;
        messageCursors.set(next, { ...state, offset: nextOffset });
      }
      sendJson(res, 200, { data: page, cursor: { previous: null, next } });
      return;
    }

    const messageGet = pathname.match(/^\/api\/session\/([^/]+)\/message\/([^/]+)$/);
    if (method === "GET" && messageGet) {
      const sessionId = decodeURIComponent(messageGet[1] ?? "");
      const messageId = decodeURIComponent(messageGet[2] ?? "");
      const found = (historyMessages.get(sessionId) ?? []).find(
        (message) => message.id === messageId
      );
      if (!found) {
        sendJson(res, 404, { error: "message_not_found" });
        return;
      }
      sendJson(res, 200, { data: structuredClone(found) });
      return;
    }

    const diffRoute = pathname.match(/^\/api\/session\/([^/]+)\/diff$/);
    if (method === "GET" && diffRoute) {
      if (behavior.failDiffStatus) {
        sendJson(res, behavior.failDiffStatus, { error: "diff_failed" });
        return;
      }
      const sessionId = decodeURIComponent(diffRoute[1] ?? "");
      if (!sessions.some((item) => item.id === sessionId)) {
        sendJson(res, 404, { error: "session_not_found" });
        return;
      }
      const history = historyMessages.get(sessionId) ?? [];
      for (const field of ["from", "to"] as const) {
        const messageId = query[field];
        if (
          messageId &&
          !history.some((message) => message.id === messageId && message.type === "user")
        ) {
          sendJson(res, 404, { error: "message_not_found" });
          return;
        }
      }
      sendJson(res, 200, {
        data: structuredClone(diffBySession.get(sessionId) ?? [])
      });
      return;
    }

    if (method === "GET" && pathname === "/api/vcs") {
      if (behavior.failVcsInfoStatus) {
        sendJson(res, behavior.failVcsInfoStatus, { error: "vcs_info_failed" });
        return;
      }
      const directory =
        behavior.vcsLocationOverride ??
        query["location[directory]"] ??
        projectDirectoryFallback();
      sendJson(res, 200, {
        location: { directory },
        data: structuredClone(
          vcsInfo.get(query["location[directory]"] ?? directory) ?? {
            provider: "git",
            branch: { current: "main", default: "main" }
          }
        )
      });
      return;
    }

    if (method === "GET" && pathname === "/api/vcs/status") {
      if (behavior.failVcsStatusStatus) {
        sendJson(res, behavior.failVcsStatusStatus, { error: "vcs_status_failed" });
        return;
      }
      const directory =
        behavior.vcsLocationOverride ??
        query["location[directory]"] ??
        projectDirectoryFallback();
      sendJson(res, 200, {
        location: { directory },
        data: structuredClone(vcsFiles.get(query["location[directory]"] ?? directory) ?? [])
      });
      return;
    }

    if (method === "GET" && pathname.startsWith("/api/fs/read/")) {
      if (behavior.failFsReadStatus) {
        sendJson(res, behavior.failFsReadStatus, { error: "fs_read_failed" });
        return;
      }
      const rawPath = pathname.slice("/api/fs/read/".length);
      let relativePath: string;
      try {
        relativePath = decodeURIComponent(rawPath);
      } catch {
        sendJson(res, 400, { error: "invalid_path" });
        return;
      }
      const location =
        query["location[directory]"] ?? projectDirectoryFallback();
      const absolute = resolve(location, relativePath);
      const relCheck = relative(location, absolute);
      if (
        !relativePath ||
        relCheck === "" ||
        relCheck === ".." ||
        relCheck.startsWith(`..${sep}`) ||
        isAbsolute(relCheck)
      ) {
        sendJson(res, 404, { error: "file_not_found" });
        return;
      }
      let content: Buffer;
      try {
        content = await readFile(absolute);
      } catch {
        sendJson(res, 404, { error: "file_not_found" });
        return;
      }
      await behavior.onFsRead?.(relativePath, absolute, location);
      if (behavior.forceFsRead416) {
        res.writeHead(416, {
          "content-type": "application/json",
          "content-range": `bytes */${content.length}`
        });
        res.end(JSON.stringify({ error: "range_not_satisfiable" }));
        return;
      }
      const rangeHeader = typeof req.headers.range === "string" ? req.headers.range : null;
      const match =
        rangeHeader && !behavior.ignoreFsRange
          ? /^bytes=(\d+)-(\d*)$/.exec(rangeHeader.trim())
          : null;
      if (rangeHeader && !behavior.ignoreFsRange && !match) {
        sendJson(res, 416, { error: "invalid_range" });
        return;
      }
      if (match) {
        const start = Number(match[1]);
        const requestedEnd = match[2] === "" ? content.length - 1 : Number(match[2]);
        if (start >= content.length) {
          res.writeHead(416, {
            "content-type": "application/json",
            "content-range": `bytes */${content.length}`
          });
          res.end(JSON.stringify({ error: "range_not_satisfiable" }));
          return;
        }
        const end = Math.min(requestedEnd, content.length - 1);
        const sliced = Buffer.from(content.subarray(start, end + 1));
        if (behavior.fsReadCorruptBytes && sliced.length > 0) {
          sliced[0] = sliced[0] === 0x41 ? 0x42 : 0x41;
        }
        res.writeHead(206, {
          "content-type": "application/octet-stream",
          "content-length": String(sliced.length),
          "content-range": behavior.fsReadWrongContentRange
            ? `bytes ${start + 1}-${end}/${content.length}`
            : `bytes ${start}-${end}/${content.length}`
        });
        res.end(sliced);
        return;
      }
      res.writeHead(200, {
        "content-type": "application/octet-stream",
        "content-length": String(content.length)
      });
      res.end(content);
      return;
    }

    sendJson(res, 404, { error: "not_found" });
  });

  const port = await listenOnFreeTestPort(server);

  return {
    url: `http://127.0.0.1:${port}`,
    sessions,
    models,
    agents,
    locationSwitches,
    historyMessages,
    inboxItems,
    activeSessions,
    permissions,
    forms,
    diffBySession,
    vcsInfo,
    vcsFiles,
    requests,
    behavior,
    seedSession,
    seedModel: (model) => {
      const existing = models.findIndex(
        (item) =>
          item.id === model.id && item.providerID === model.providerID
      );
      if (existing >= 0) models[existing] = structuredClone(model);
      else models.push(structuredClone(model));
    },
    seedAgent: (agent) => {
      const existing = agents.findIndex((item) => item.id === agent.id);
      if (existing >= 0) agents[existing] = structuredClone(agent);
      else agents.push(structuredClone(agent));
    },
    seedDiff: (sessionId, files) => {
      diffBySession.set(sessionId, structuredClone(files));
    },
    seedVcsInfo: (directory, info) => {
      vcsInfo.set(directory, structuredClone(info));
    },
    seedVcsStatus: (directory, files) => {
      vcsFiles.set(directory, structuredClone(files));
    },
    seedLocationSwitches: (sessionId, events) => {
      locationSwitches.set(
        sessionId,
        events.map((event) => ({ ...event, id: event.id || `msg_switch_${(switchCounter += 1)}` }))
      );
    },
    seedHistoryMessage: (sessionId, message) => {
      const history = historyMessages.get(sessionId) ?? [];
      history.push(structuredClone(message));
      historyMessages.set(sessionId, history);
    },
    seedInboxItem: (sessionId, item) => {
      const inbox = inboxItems.get(sessionId) ?? [];
      inbox.push(structuredClone(item));
      inboxItems.set(sessionId, inbox);
      userRecords.set(item.id, {
        id: item.id,
        sessionId,
        text: item.payload.text,
        delivery: item.delivery,
        createdAt: item.time.created
      });
    },
    seedPermission: (sessionId, item = {}) => {
      const list = permissions.get(sessionId) ?? [];
      list.push({ ...structuredClone(PERMISSION_FIXTURE), sessionID: sessionId, ...item });
      permissions.set(sessionId, list);
    },
    seedForm: (sessionId, item = {}) => {
      const list = forms.get(sessionId) ?? [];
      list.push({ ...structuredClone(FORM_FIXTURE), sessionID: sessionId, ...item });
      forms.set(sessionId, list);
    },
    deliverUserMessage,
    completeTurn,
    close: async () => {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  };
}
