import { describe, expect, it } from "vitest";
import { maskToken } from "../src/config/env.js";

describe("token masking", () => {
  it("masks tokens without exposing their full value", () => {
    expect(maskToken("abcdefghijk")).toBe("abcd…hijk");
    expect(maskToken("short")).toBe("********");
    expect(maskToken(undefined)).toBeUndefined();
  });
});
