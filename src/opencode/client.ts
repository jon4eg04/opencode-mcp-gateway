import { z } from "zod/v4";
import {
  FetchSizeLimitError,
  FetchTimeoutError,
  fetchWithTimeout
} from "../server/fetch.js";

export const SUPPORTED_OPENCODE_VERSION = "2.6.7";

const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_RESPONSE_BYTES = 128 * 1024;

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
  method?: "GET" | "POST" | "DELETE";
  path: string;
  query?: Record<string, OpencodeQueryValue>;
  location?: string;
  body?: unknown;
  expectStatus?: number | number[];
  decode?: (value: unknown) => T;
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
    if (!["GET", "POST", "DELETE"].includes(method)) {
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
        this.timeoutMs,
        this.maxResponseBytes,
        this.fetchImpl
      );
    } catch (error) {
      if (error instanceof FetchTimeoutError) {
        throw clientError("TIMEOUT_OR_UNKNOWN", "OpenCode backend request timed out", {
          retryable: true
        });
      }
      if (error instanceof FetchSizeLimitError) {
        throw clientError("PROTOCOL", "OpenCode backend response exceeded the size limit");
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

  async getInfo(): Promise<OpencodeServerInfo> {
    const info = await this.request({
      method: "GET",
      path: "/api/info",
      expectStatus: 200,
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
}
