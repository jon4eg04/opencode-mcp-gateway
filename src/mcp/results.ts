import type { JsonValue, ToolResult } from "../types.js";

export type ToolErrorCode =
  | "VALIDATION"
  | "AUTH"
  | "SCOPE"
  | "NOT_FOUND"
  | "BUSY"
  | "UPSTREAM_UNAVAILABLE"
  | "TIMEOUT_OR_UNKNOWN"
  | "PROTOCOL"
  | "UNSUPPORTED"
  | "UNKNOWN";

export class ToolError extends Error {
  readonly code: ToolErrorCode;
  readonly retryable: boolean;

  constructor(code: ToolErrorCode, message: string, retryable = false) {
    super(message);
    this.name = "ToolError";
    this.code = code;
    this.retryable = retryable;
  }
}

// Bound the actual serialized MCP tool result, not only structuredContent.
// structuredContent plus the compact JSON text fallback are both carried in
// the result, so the limit accounts for the whole envelope.
export const MAX_SERIALIZED_TOOL_RESULT_BYTES = 256 * 1024;

function buildResult<T extends JsonValue>(
  structuredContent: T,
  isError: boolean
): ToolResult<T> {
  const result: ToolResult<T> = {
    ...(isError ? { isError: true } : {}),
    structuredContent,
    content: [{ type: "text", text: JSON.stringify(structuredContent) }]
  };
  if (
    Buffer.byteLength(JSON.stringify(result), "utf8") >
    MAX_SERIALIZED_TOOL_RESULT_BYTES
  ) {
    throw new ToolError(
      "PROTOCOL",
      "Tool result exceeds the serialized size limit",
      false
    );
  }
  return result;
}

export function toolResult<T extends JsonValue>(structuredContent: T): ToolResult<T> {
  return buildResult(structuredContent, false);
}

export function errorResult(
  code: ToolErrorCode,
  message: string,
  retryable = false
): ToolResult<{ ok: false; error: { code: ToolErrorCode; message: string; retryable: boolean } }> {
  const structuredContent = {
    ok: false as const,
    error: { code, message, retryable }
  };
  return buildResult(structuredContent, true);
}

export async function safeTool<T extends JsonValue>(
  fn: () => Promise<T>
): Promise<ToolResult<T | { ok: false; error: { code: ToolErrorCode; message: string; retryable: boolean } }>> {
  try {
    return toolResult(await fn());
  } catch (error) {
    if (error instanceof ToolError) {
      return errorResult(error.code, error.message, error.retryable);
    }
    return errorResult("UNKNOWN", "Unexpected tool failure", false);
  }
}

export function extractTextParts(messages: unknown[], maxChars = 6000): string {
  const raw = JSON.stringify(messages, null, 2);
  if (raw.length <= maxChars) return raw;
  return `${raw.slice(0, maxChars)}\n... truncated ${raw.length - maxChars} chars`;
}
