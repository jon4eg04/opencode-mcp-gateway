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

export function toolResult<T extends JsonValue>(structuredContent: T): ToolResult<T> {
  return {
    structuredContent,
    content: [{ type: "text", text: JSON.stringify(structuredContent, null, 2) }]
  };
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
  return {
    isError: true,
    structuredContent,
    content: [{ type: "text", text: JSON.stringify(structuredContent, null, 2) }]
  };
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
    const message = error instanceof Error ? error.message : String(error);
    return errorResult("UNKNOWN", message, false);
  }
}

export function extractTextParts(messages: unknown[], maxChars = 6000): string {
  const raw = JSON.stringify(messages, null, 2);
  if (raw.length <= maxChars) return raw;
  return `${raw.slice(0, maxChars)}\n... truncated ${raw.length - maxChars} chars`;
}
