import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { validateRepoPath } from "../../src/security/paths.js";

describe("baseline path scope characterization", () => {
  it("preserves realpath scope for nested directories and rejects a sibling prefix", async () => {
    const parent = await mkdtemp(join(tmpdir(), "bridge-scope-"));
    const root = join(parent, "root");
    const nested = join(root, "nested");
    const sibling = join(parent, "root-sibling");
    try {
      await mkdir(nested, { recursive: true });
      await mkdir(sibling, { recursive: true });
      await expect(validateRepoPath(nested, [root])).resolves.toBe(await realpath(nested));
      await expect(validateRepoPath(sibling, [root])).rejects.toThrow(/outside allowed roots/);
    } finally {
      await rm(parent, { recursive: true, force: true });
    }
  });
});
