import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { loadFixture } from "./opencode-v2-mock.js";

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
  time: { created: number; updated: number; archived?: number };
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

export type RecordedBackendRequest = {
  method: string;
  pathname: string;
  query: Record<string, string>;
  authorization: string | undefined;
  body: unknown;
};

type NativeCursorState = {
  filterKey: string;
  offset: number;
  limit: number;
};

type Behavior = {
  failBeforeCreateStatus?: number;
  commitThenFailStatus?: number;
  injectForeignSessionOnList?: boolean;
  failListStatus?: number;
  returnHtmlOnList?: boolean;
  corruptSessionEnvelope?: boolean;
  infoVersion?: string;
  failInfoStatus?: number;
  messageDelayMs?: number;
};

export type SessionBackendOptions = {
  password?: string;
  behavior?: Behavior;
};

export type SessionBackend = {
  url: string;
  sessions: BackendSession[];
  locationSwitches: Map<string, LocationSwitchEvent[]>;
  requests: RecordedBackendRequest[];
  behavior: Behavior;
  seedSession: (session: Partial<BackendSession> & { id: string; directory: string }) => BackendSession;
  seedLocationSwitches: (sessionId: string, events: LocationSwitchEvent[]) => void;
  close: () => Promise<void>;
};

const BASE_SESSION = loadFixture<{ data: BackendSession }>("responses/session.json").data;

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
  const locationSwitches = new Map<string, LocationSwitchEvent[]>();
  const nativeCursors = new Map<string, NativeCursorState>();
  const behavior: Behavior = { ...(options.behavior ?? {}) };
  let clock = 1_700_000_000_000;
  let switchCounter = 0;
  let cursorCounter = 0;

  const seedSession = (
    input: Partial<BackendSession> & { id: string; directory: string }
  ): BackendSession => {
    const session = makeSession(input);
    const existingIndex = sessions.findIndex((item) => item.id === session.id);
    if (existingIndex >= 0) sessions[existingIndex] = session;
    else sessions.push(session);
    return session;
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
    requests.push({ method, pathname, query, authorization, body });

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
      sendJson(res, 200, { ...info, ...(behavior.infoVersion ? { version: behavior.infoVersion } : {}) });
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

    sendJson(res, 404, { error: "not_found" });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;

  return {
    url: `http://127.0.0.1:${port}`,
    sessions,
    locationSwitches,
    requests,
    behavior,
    seedSession,
    seedLocationSwitches: (sessionId, events) => {
      locationSwitches.set(
        sessionId,
        events.map((event) => ({ ...event, id: event.id || `msg_switch_${(switchCounter += 1)}` }))
      );
    },
    close: async () => {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  };
}
