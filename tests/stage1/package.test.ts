import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { repoRoot } from "./helpers.js";

describe("stage 1 package contents", () => {
  it("includes MCP-INSTRUCTIONS.md in the npm package file allowlist", () => {
    const packageJson = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8")) as {
      files?: string[];
    };
    expect(packageJson.files).toContain("MCP-INSTRUCTIONS.md");
    expect(existsSync(join(repoRoot, "MCP-INSTRUCTIONS.md"))).toBe(true);
  });
});
