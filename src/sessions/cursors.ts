import { randomBytes } from "node:crypto";

export type SessionCursorContext = {
  projectId: string;
  limit: number;
  search: string;
};

export type MessageCursorContext = {
  projectId: string;
  sessionId: string;
  limit: number;
  filter: MessageFilter;
  nativeLimit?: number;
};

export type MessageFilter = "all" | "user" | "assistant";

export type StoredSessionCursor = {
  context: SessionCursorContext;
  nativeCursor: string;
};

type CursorEntry = StoredSessionCursor & {
  expiresAt: number;
};

export type SessionCursorStoreOptions = {
  ttlMs?: number;
  maxEntries?: number;
  now?: () => number;
};

const DEFAULT_TTL_MS = 10 * 60_000;
const DEFAULT_MAX_ENTRIES = 512;

export class SessionCursorStore {
  private readonly entries = new Map<string, CursorEntry>();
  private readonly ttlMs: number;
  private readonly maxEntries: number;
  private readonly now: () => number;

  constructor(options: SessionCursorStoreOptions = {}) {
    this.ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
    this.maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES;
    this.now = options.now ?? (() => Date.now());
  }

  issue(context: SessionCursorContext, nativeCursor: string): string {
    this.prune();
    while (this.entries.size >= this.maxEntries) {
      const oldest = this.entries.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
    const handle = randomBytes(18).toString("base64url");
    this.entries.set(handle, {
      context: { ...context },
      nativeCursor,
      expiresAt: this.now() + this.ttlMs
    });
    return handle;
  }

  get(handle: string): StoredSessionCursor | null {
    const entry = this.entries.get(handle);
    if (!entry) return null;
    if (entry.expiresAt <= this.now()) {
      this.entries.delete(handle);
      return null;
    }
    return {
      context: { ...entry.context },
      nativeCursor: entry.nativeCursor
    };
  }

  private prune(): void {
    const now = this.now();
    for (const [handle, entry] of this.entries) {
      if (entry.expiresAt <= now) this.entries.delete(handle);
    }
  }
}

type GenericCursorEntry<T> = {
  context: T;
  nativeCursor: string;
  expiresAt: number;
};

export class BoundedCursorStore<T> {
  private readonly entries = new Map<string, GenericCursorEntry<T>>();
  private readonly ttlMs: number;
  private readonly maxEntries: number;
  private readonly now: () => number;

  constructor(options: SessionCursorStoreOptions = {}) {
    this.ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
    this.maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES;
    this.now = options.now ?? (() => Date.now());
  }

  issue(context: T, nativeCursor: string): string {
    const now = this.now();
    for (const [handle, entry] of this.entries) {
      if (entry.expiresAt <= now) this.entries.delete(handle);
    }
    while (this.entries.size >= this.maxEntries) {
      const oldest = this.entries.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
    const handle = randomBytes(18).toString("base64url");
    this.entries.set(handle, {
      context,
      nativeCursor,
      expiresAt: now + this.ttlMs
    });
    return handle;
  }

  get(handle: string): { context: T; nativeCursor: string } | null {
    const entry = this.entries.get(handle);
    if (!entry) return null;
    if (entry.expiresAt <= this.now()) {
      this.entries.delete(handle);
      return null;
    }
    return { context: entry.context, nativeCursor: entry.nativeCursor };
  }
}

export class MessageCursorStore extends BoundedCursorStore<MessageCursorContext> {}
