import { execFile } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";

const execFileAsync = promisify(execFile);
const require = createRequire(import.meta.url);
const tsxCli = require.resolve("tsx/cli");
const repoRoot = fileURLToPath(new URL("..", import.meta.url));

describe("CLI", () => {
  it("prints help", async () => {
    const result = await execFileAsync(process.execPath, [tsxCli, "src/cli.ts", "help"], {
      cwd: repoRoot,
      timeout: 10_000
    });
    expect(result.stdout).toContain("opencode-chatgpt-bridge init");
    expect(result.stdout).toContain("opencode-chatgpt-bridge doctor");
  });
});
