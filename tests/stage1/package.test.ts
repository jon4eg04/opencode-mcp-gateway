import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { repoRoot } from "./helpers.js";

describe("stage 1 package contents", () => {
  it("includes standalone and Hub instructions/examples/scripts in the package allowlist", () => {
    const packageJson = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8")) as {
      files?: string[];
    };
    for (const file of [
      "MCP-INSTRUCTIONS.md",
      "MCP-HUB-INSTRUCTIONS.md",
      "gateway.config.example.json",
      "hub.config.example.json",
      "scripts/hub-node-enroll.mjs"
    ]) {
      expect(packageJson.files).toContain(file);
      expect(existsSync(join(repoRoot, file)), file).toBe(true);
    }
  });
});
