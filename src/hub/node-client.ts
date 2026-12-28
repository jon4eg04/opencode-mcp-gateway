import {
  LOCAL_TOOL_NAMES,
  getLocalToolContract,
  type ToolName
} from "../mcp/catalog.js";
import type { HubNodeConfig } from "./config.js";
import { toolErrorResultSchema } from "./result-schemas.js";

export const NODE_PROTOCOL_VERSION = "2025-11-25";
export const EXPECTED_NODE_SERVER_NAME = "opencode-chatgpt-bridge";
export const EXPECTED_NODE_SERVER_VERSION = "0.1.0";

export const HUB_DEFAULT_HANDSHAKE_TIMEOUT_MS = 4_000;
export const HUB_DEFAULT_CONTRACT_CACHE_TTL_MS = 30_000;
export const HUB_MAX_NODE_RESPONSE_BYTES = 384 * 1024;
export const HUB_MAX_NODE_REQUEST_BYTES = 320 * 1024;
export const HUB_MAX_NODE_TOOL_TEXT_CHARS = 256 * 1024 + 2048;

export type NodeFailureCategory =
  | "unreachable"
  | "timeout"
  | "aborted"
  | "auth"
  | "busy"
  | "unavailable"
  | "protocol"
  | "incompatible";

export type NodeRequestPhase = "preflight" | "dispatch";

export type NodeRequestStage =
  | "connect"
  | "initialize"
  | "tools_list"
  | "tool_call";

export type NodeErrorFlags = {
  reachable: boolean;
  authenticated: boolean;
};

export class HubNodeClientError extends Error {
  readonly category: NodeFailureCategory;
  readonly phase: NodeRequestPhase;
  readonly stage: NodeRequestStage;
  readonly reachable: boolean;
  readonly authenticated: boolean;

  constructor(
    category: NodeFailureCategory,
    phase: NodeRequestPhase,
    stage: NodeRequestStage,
    flags: NodeErrorFlags,
    message?: string
  ) {
    super(message ?? fixedMessage(category));
    this.name = "HubNodeClientError";
    this.category = category;
    this.phase = phase;
    this.stage = stage;
    this.reachable = flags.reachable;
    this.authenticated = flags.authenticated;
  }
}

function fixedMessage(category: NodeFailureCategory): string {
  switch (category) {
    case "unreachable":
      return "Configured node is unreachable";
    case "timeout":
      return "Configured node request timed out";
    case "aborted":
      return "Configured node request was cancelled";
    case "auth":
      return "Configured node authentication failed";
    case "busy":
      return "Configured node is busy";
    case "unavailable":
      return "Configured node is unavailable";
    case "protocol":
      return "Configured node returned an invalid response";
    case "incompatible":
      return "Configured node is incompatible";
  }
}

export type NodeRawToolOutcome =
  | {
      kind: "success";
      structuredContent: Record<string, unknown>;
    }
  | {
      kind: "tool_error";
      error: { code: string; message: string; retryable: boolean };
    };

export type HubNodeClientOptions = {
  fetchImpl?: typeof fetch;
  maxResponseBytes?: number;
  handshakeTimeoutMs?: number;
  contractCacheTtlMs?: number;
};

type PostContext = {
  phase: NodeRequestPhase;
  stage: NodeRequestStage;
  flags: NodeErrorFlags;
  signal?: AbortSignal;
};

type JsonRecord = Record<string, unknown>;

function isPlainRecord(value: unknown): value is JsonRecord {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    Object.getPrototypeOf(value) === Object.prototype
  );
}

function hasOnlyKeys(value: JsonRecord, allowed: readonly string[]): boolean {
  const keys = Object.keys(value);
  const allowedSet = new Set(allowed);
  return keys.every((key) => allowedSet.has(key));
}

function requireRecord(value: unknown, onInvalid: () => never): JsonRecord {
  if (!isPlainRecord(value)) return onInvalid();
  return value;
}

function requireArray(value: unknown, onInvalid: () => never): unknown[] {
  if (!Array.isArray(value)) return onInvalid();
  return value;
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value === "boolean" || typeof value === "string") {
    return JSON.stringify(value);
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error("Invalid JSON number");
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((entry) => canonicalJson(entry)).join(",")}]`;
  }
  if (isPlainRecord(value)) {
    const keys = Object.keys(value).sort();
    return `{${keys
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`)
      .join(",")}}`;
  }
  throw new Error("Invalid JSON value");
}

export class HubNodeClient {
  private readonly node: HubNodeConfig;
  private readonly fetchImpl: typeof fetch;
  private readonly maxResponseBytes: number;
  private readonly handshakeTimeoutMs: number;
  private readonly contractCacheTtlMs: number;
  private contractCache: { gatewayVersion: string; expiresAt: number } | null = null;

  constructor(node: HubNodeConfig, options: HubNodeClientOptions = {}) {
    this.node = node;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.maxResponseBytes = options.maxResponseBytes ?? HUB_MAX_NODE_RESPONSE_BYTES;
    this.handshakeTimeoutMs =
      options.handshakeTimeoutMs ?? HUB_DEFAULT_HANDSHAKE_TIMEOUT_MS;
    this.contractCacheTtlMs =
      options.contractCacheTtlMs ?? HUB_DEFAULT_CONTRACT_CACHE_TTL_MS;
  }

  invalidateContract(): void {
    this.contractCache = null;
  }

  async verifyContract(
    deadlineAt: number,
    signal?: AbortSignal,
    forceRefresh = false
  ): Promise<{ gatewayVersion: string }> {
    if (
      !forceRefresh &&
      this.contractCache &&
      this.contractCache.expiresAt > Date.now()
    ) {
      return { gatewayVersion: this.contractCache.gatewayVersion };
    }
    this.contractCache = null;
    const flags: NodeErrorFlags = { reachable: false, authenticated: false };
    const initDeadline = Math.min(deadlineAt, Date.now() + this.handshakeTimeoutMs);
    const initResult = await this.rpc(
      "initialize",
      {
        protocolVersion: NODE_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: "opencode-mcp-hub", version: "0.1.0" }
      },
      1,
      initDeadline,
      { phase: "preflight", stage: "initialize", flags, signal }
    );
    flags.authenticated = true;
    const gatewayVersion = this.validateInitializeResult(
      initResult,
      flags
    );

    const listDeadline = Math.min(deadlineAt, Date.now() + this.handshakeTimeoutMs);
    const listResult = await this.rpc(
      "tools/list",
      {},
      2,
      listDeadline,
      { phase: "preflight", stage: "tools_list", flags, signal }
    );
    this.validateToolsListResult(listResult, flags);
    if (this.contractCacheTtlMs > 0) {
      this.contractCache = {
        gatewayVersion,
        expiresAt: Date.now() + this.contractCacheTtlMs
      };
    }
    return { gatewayVersion };
  }

  async callTool(
    toolName: ToolName,
    args: Record<string, unknown>,
    options: { deadlineAt: number; signal?: AbortSignal }
  ): Promise<NodeRawToolOutcome> {
    await this.verifyContract(options.deadlineAt, options.signal, false);
    try {
      return await this.callVerifiedTool(toolName, args, options);
    } catch (error) {
      if (error instanceof HubNodeClientError) {
        this.invalidateContract();
      }
      throw error;
    }
  }

  async callVerifiedTool(
    toolName: ToolName,
    args: Record<string, unknown>,
    options: { deadlineAt: number; signal?: AbortSignal }
  ): Promise<NodeRawToolOutcome> {
    const flags: NodeErrorFlags = { reachable: true, authenticated: true };
    const result = await this.rpc(
      "tools/call",
      { name: toolName, arguments: args },
      3,
      options.deadlineAt,
      { phase: "dispatch", stage: "tool_call", flags, signal: options.signal }
    );
    return this.validateToolCallResult(result, flags);
  }

  private validateInitializeResult(
    result: unknown,
    flags: NodeErrorFlags
  ): string {
    const fail = (): never => {
      throw new HubNodeClientError("incompatible", "preflight", "initialize", flags);
    };
    const record = requireRecord(result, fail);
    if (
      !hasOnlyKeys(record, [
        "protocolVersion",
        "capabilities",
        "serverInfo",
        "instructions"
      ])
    ) {
      return fail();
    }
    if (record.protocolVersion !== NODE_PROTOCOL_VERSION) return fail();
    const serverInfo = requireRecord(record.serverInfo, fail);
    if (
      !hasOnlyKeys(serverInfo, ["name", "version"]) ||
      serverInfo.name !== EXPECTED_NODE_SERVER_NAME ||
      serverInfo.version !== EXPECTED_NODE_SERVER_VERSION
    ) {
      return fail();
    }
    const capabilities = requireRecord(record.capabilities, fail);
    if (!hasOnlyKeys(capabilities, ["tools"])) return fail();
    const toolsCapability = requireRecord(capabilities.tools, fail);
    if (
      !hasOnlyKeys(toolsCapability, ["listChanged"]) ||
      toolsCapability.listChanged !== true
    ) {
      return fail();
    }
    if (
      record.instructions !== undefined &&
      (typeof record.instructions !== "string" ||
        Buffer.byteLength(record.instructions, "utf8") > 16 * 1024)
    ) {
      return fail();
    }
    return serverInfo.version as string;
  }

  private validateToolsListResult(result: unknown, flags: NodeErrorFlags): void {
    const fail = (): never => {
      throw new HubNodeClientError("incompatible", "preflight", "tools_list", flags);
    };
    const resultRecord = requireRecord(result, fail);
    if (!hasOnlyKeys(resultRecord, ["tools"])) return fail();
    const tools = requireArray(resultRecord.tools, fail);
    if (tools.length !== LOCAL_TOOL_NAMES.length) return fail();
    const expected = new Map(
      getLocalToolContract().map((entry) => [entry.name, entry] as const)
    );
    const seen = new Set<string>();
    for (const tool of tools) {
      const entry = requireRecord(tool, fail);
      if (
        !hasOnlyKeys(entry, [
          "name",
          "title",
          "description",
          "inputSchema",
          "annotations"
        ])
      ) {
        return fail();
      }
      if (typeof entry.name !== "string" || seen.has(entry.name)) return fail();
      const expectedTool = expected.get(entry.name as ToolName);
      if (!expectedTool) return fail();
      seen.add(entry.name);
      if (
        entry.title !== undefined &&
        (typeof entry.title !== "string" || entry.title.length > 512)
      ) {
        return fail();
      }
      if (
        entry.description !== undefined &&
        (typeof entry.description !== "string" || entry.description.length > 8192)
      ) {
        return fail();
      }
      const inputSchema = requireRecord(entry.inputSchema, fail);
      const annotations = requireRecord(entry.annotations, fail);
      let actualSchema: string;
      let expectedSchema: string;
      let actualAnnotations: string;
      let expectedAnnotations: string;
      try {
        actualSchema = canonicalJson(inputSchema);
        expectedSchema = canonicalJson(expectedTool.inputSchema);
        actualAnnotations = canonicalJson(annotations);
        expectedAnnotations = canonicalJson(expectedTool.annotations);
      } catch {
        return fail();
      }
      if (
        actualSchema !== expectedSchema ||
        actualAnnotations !== expectedAnnotations
      ) {
        return fail();
      }
    }
    if (seen.size !== LOCAL_TOOL_NAMES.length) return fail();
  }

  private validateToolCallResult(
    result: unknown,
    flags: NodeErrorFlags
  ): NodeRawToolOutcome {
    const fail = (): never => {
      throw new HubNodeClientError("protocol", "dispatch", "tool_call", flags);
    };
    const record = requireRecord(result, fail);
    if (!hasOnlyKeys(record, ["isError", "structuredContent", "content"])) return fail();
    if (
      record.isError !== undefined &&
      typeof record.isError !== "boolean"
    ) {
      return fail();
    }
    const structured = requireRecord(record.structuredContent, fail);
    const content = requireArray(record.content, fail);
    if (content.length !== 1) return fail();
    const block = requireRecord(content[0], fail);
    if (
      !hasOnlyKeys(block, ["type", "text"]) ||
      block.type !== "text" ||
      typeof block.text !== "string" ||
      block.text.length > HUB_MAX_NODE_TOOL_TEXT_CHARS
    ) {
      return fail();
    }
    let expectedText: string;
    try {
      expectedText = JSON.stringify(structured);
    } catch {
      return fail();
    }
    if (block.text !== expectedText) return fail();

    if (record.isError === true) {
      const parsed = toolErrorResultSchema.safeParse(structured);
      if (!parsed.success) return fail();
      return { kind: "tool_error", error: parsed.data.error };
    }
    return {
      kind: "success",
      structuredContent: structured
    };
  }

  private async rpc(
    method: "initialize" | "tools/list" | "tools/call",
    params: Record<string, unknown>,
    expectedId: number,
    deadlineAt: number,
    context: PostContext
  ): Promise<unknown> {
    const body = JSON.stringify({
      jsonrpc: "2.0",
      id: expectedId,
      method,
      params
    });
    if (Buffer.byteLength(body, "utf8") > HUB_MAX_NODE_REQUEST_BYTES) {
      throw new HubNodeClientError(
        "protocol",
        context.phase,
        context.stage,
        context.flags
      );
    }
    const parsed = await this.postJson(body, deadlineAt, context);
    return this.validateJsonRpcResponse(parsed, expectedId, context);
  }

  private validateJsonRpcResponse(
    parsed: unknown,
    expectedId: number,
    context: PostContext
  ): unknown {
    if (!isPlainRecord(parsed)) {
      throw new HubNodeClientError(
        "protocol",
        context.phase,
        context.stage,
        context.flags
      );
    }
    const record = parsed as JsonRecord;
    if (Object.prototype.hasOwnProperty.call(record, "error")) {
      throw new HubNodeClientError(
        context.phase === "dispatch" ? "protocol" : "incompatible",
        context.phase,
        context.stage,
        context.flags
      );
    }
    if (
      !hasOnlyKeys(record, ["jsonrpc", "id", "result"]) ||
      record.jsonrpc !== "2.0" ||
      record.id !== expectedId ||
      !isPlainRecord(record.result)
    ) {
      throw new HubNodeClientError(
        context.phase === "dispatch" ? "protocol" : "incompatible",
        context.phase,
        context.stage,
        context.flags
      );
    }
    return record.result;
  }

  private async postJson(
    body: string,
    deadlineAt: number,
    context: PostContext
  ): Promise<unknown> {
    const remaining = deadlineAt - Date.now();
    if (remaining <= 0) {
      throw new HubNodeClientError(
        "timeout",
        context.phase,
        context.stage,
        context.flags
      );
    }
    if (context.signal?.aborted) {
      throw new HubNodeClientError(
        "aborted",
        context.phase,
        context.stage,
        context.flags
      );
    }

    const controller = new AbortController();
    let timedOut = false;
    let abortedByCaller = false;
    const onAbort = (): void => {
      abortedByCaller = true;
      controller.abort();
    };
    context.signal?.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, remaining);
    timer.unref?.();

    let response: Response | undefined;
    try {
      try {
        response = await this.fetchImpl(this.node.endpoint, {
          method: "POST",
          headers: {
            Accept: "application/json, text/event-stream",
            "Content-Type": "application/json",
            "Accept-Encoding": "identity",
            Authorization: `Bearer ${this.node.token}`
          },
          body,
          redirect: "manual",
          signal: controller.signal
        });
      } catch {
        throw this.transportError(timedOut, abortedByCaller, context);
      }
      context.flags.reachable = true;

      if (response.status >= 300 && response.status < 400) {
        await this.cancelBody(response);
        throw new HubNodeClientError(
          "protocol",
          context.phase,
          context.stage,
          context.flags
        );
      }
      if (response.status === 401 || response.status === 403) {
        await this.cancelBody(response);
        throw new HubNodeClientError(
          "auth",
          context.phase,
          context.stage,
          context.flags
        );
      }
      if (response.status === 429) {
        await this.cancelBody(response);
        throw new HubNodeClientError(
          "busy",
          context.phase,
          context.stage,
          context.flags
        );
      }
      if (response.status === 503) {
        await this.cancelBody(response);
        throw new HubNodeClientError(
          "unavailable",
          context.phase,
          context.stage,
          context.flags
        );
      }
      if (response.status >= 500) {
        await this.cancelBody(response);
        throw new HubNodeClientError(
          "unavailable",
          context.phase,
          context.stage,
          context.flags
        );
      }
      if (response.status !== 200) {
        await this.cancelBody(response);
        throw new HubNodeClientError(
          "protocol",
          context.phase,
          context.stage,
          context.flags
        );
      }

      const contentType = response.headers.get("content-type") ?? "";
      const mediaType = contentType.split(";")[0]?.trim().toLowerCase() ?? "";
      if (mediaType !== "application/json") {
        await this.cancelBody(response);
        throw new HubNodeClientError(
          "protocol",
          context.phase,
          context.stage,
          context.flags
        );
      }
      const contentEncoding = response.headers.get("content-encoding");
      if (
        contentEncoding !== null &&
        contentEncoding.trim() !== "" &&
        contentEncoding.trim().toLowerCase() !== "identity"
      ) {
        await this.cancelBody(response);
        throw new HubNodeClientError(
          "protocol",
          context.phase,
          context.stage,
          context.flags
        );
      }
      if (!response.body) {
        throw new HubNodeClientError(
          "protocol",
          context.phase,
          context.stage,
          context.flags
        );
      }

      const chunks: Uint8Array[] = [];
      let total = 0;
      const reader = response.body.getReader();
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value) continue;
          total += value.byteLength;
          if (total > this.maxResponseBytes) {
            await reader.cancel().catch(() => undefined);
            throw new HubNodeClientError(
              "protocol",
              context.phase,
              context.stage,
              context.flags
            );
          }
          chunks.push(value);
        }
      } catch (error) {
        if (error instanceof HubNodeClientError) throw error;
        await reader.cancel().catch(() => undefined);
        throw this.transportError(timedOut, abortedByCaller, context);
      }
      if (abortedByCaller) {
        throw new HubNodeClientError(
          "aborted",
          context.phase,
          context.stage,
          context.flags
        );
      }
      if (timedOut) {
        throw new HubNodeClientError(
          "timeout",
          context.phase,
          context.stage,
          context.flags
        );
      }

      const bytes = new Uint8Array(total);
      let offset = 0;
      for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.byteLength;
      }
      let text: string;
      try {
        text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      } catch {
        throw new HubNodeClientError(
          "protocol",
          context.phase,
          context.stage,
          context.flags
        );
      }
      if (text.length === 0) {
        throw new HubNodeClientError(
          "protocol",
          context.phase,
          context.stage,
          context.flags
        );
      }
      try {
        return JSON.parse(text) as unknown;
      } catch {
        throw new HubNodeClientError(
          "protocol",
          context.phase,
          context.stage,
          context.flags
        );
      }
    } finally {
      clearTimeout(timer);
      context.signal?.removeEventListener("abort", onAbort);
    }
  }

  private transportError(
    timedOut: boolean,
    abortedByCaller: boolean,
    context: PostContext
  ): HubNodeClientError {
    const category: NodeFailureCategory = abortedByCaller
      ? "aborted"
      : timedOut
        ? "timeout"
        : "unreachable";
    return new HubNodeClientError(
      category,
      context.phase,
      context.stage,
      context.flags
    );
  }

  private async cancelBody(response: Response): Promise<void> {
    try {
      await response.body?.cancel();
    } catch {
      // Body cancellation is best effort; the request is already rejected.
    }
  }
}
