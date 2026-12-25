import { describe, expect, it } from "vitest";
import { ToolError, safeTool } from "../../src/mcp/results.js";

describe("stage 1 typed tool errors", () => {
  it("returns MCP isError with a stable structured error envelope", async () => {
    const result = (await safeTool(async () => {
      throw new Error("fixture failure");
    })) as unknown as {
      isError?: boolean;
      structuredContent?: {
        ok?: boolean;
        error?: { code?: string; message?: string; retryable?: boolean };
      };
    };

    expect(result.isError).toBe(true);
    expect(result.structuredContent?.ok).toBe(false);
    expect(result.structuredContent?.error).toMatchObject({
      code: "UNKNOWN",
      message: expect.any(String),
      retryable: false
    });
    expect(result.structuredContent?.error?.message).not.toContain("fixture failure");
  });

  it("redacts arbitrary exception messages containing synthetic secrets", async () => {
    const secret = "SYNTHETIC_SECRET_SENTINEL_42";
    const result = (await safeTool(async () => {
      throw new Error(`unexpected failure with ${secret}`);
    })) as unknown as {
      structuredContent?: { ok?: boolean; error?: { code?: string; message?: string } };
      content?: Array<{ text?: string }>;
    };

    expect(JSON.stringify(result)).not.toContain(secret);
    expect(result.structuredContent?.error?.code).toBe("UNKNOWN");
    expect(result.structuredContent?.error?.message).toBeTruthy();
  });

  it("preserves safe typed ToolError messages", async () => {
    const result = (await safeTool(async () => {
      throw new ToolError("VALIDATION", "Project id is invalid");
    })) as unknown as {
      structuredContent?: { ok?: boolean; error?: { code?: string; message?: string } };
    };

    expect(result.structuredContent).toMatchObject({
      ok: false,
      error: { code: "VALIDATION", message: "Project id is invalid" }
    });
  });
});
