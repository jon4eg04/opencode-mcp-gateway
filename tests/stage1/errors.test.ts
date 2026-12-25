import { describe, expect, it } from "vitest";
import { safeTool } from "../../src/mcp/results.js";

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
      code: expect.stringMatching(/^[A-Z_]+$/),
      message: "fixture failure",
      retryable: expect.any(Boolean)
    });
  });
});
