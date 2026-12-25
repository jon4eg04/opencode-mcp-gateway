import { describe, expect, it } from "vitest";
import { UserError, formatUserError } from "../../src/errors.js";

describe("stage 1 safe user-facing errors", () => {
  it("preserves deliberate UserError messages", () => {
    expect(formatUserError(new UserError("Configuration is invalid"))).toBe(
      "Configuration is invalid"
    );
  });

  it("never exposes arbitrary unknown exception messages with synthetic secrets", () => {
    const secret = "CLI_SECRET_SENTINEL_99";
    const formatted = formatUserError(new Error(`unexpected failure with ${secret}`));
    expect(formatted).not.toContain(secret);
    expect(formatted).toMatch(/unexpected/i);
  });
});
