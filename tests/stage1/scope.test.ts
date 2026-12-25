import { mkdir, mkdtemp, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { describe, expect, it } from "vitest";
import { ProjectRegistry } from "../../src/security/projects.js";
import { validateRepoPath } from "../../src/security/paths.js";

describe("stage 1 scope path characterization", () => {
  it("accepts a legitimate child directory whose name starts with '..'", async () => {
    const root = await mkdtemp(join(tmpdir(), "stage1-scope-"));
    const child = join(root, "..cache");
    try {
      await mkdir(child, { recursive: true });
      await expect(validateRepoPath(child, [root])).resolves.toBe(await realpath(child));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("resolves project-relative paths and rejects absolute, traversal and linked escapes", async () => {
    const root = await mkdtemp(join(tmpdir(), "stage1-registry-"));
    const outside = await mkdtemp(join(tmpdir(), "stage1-registry-out-"));
    const project = await realpath(root);
    const registry = new ProjectRegistry([{ id: "p", name: "P", directory: project }]);
    try {
      await mkdir(join(root, "src"), { recursive: true });
      await mkdir(join(root, "..cache"), { recursive: true });
      const resolved = registry.resolveRelativePath("p", "src/deleted-file.ts");
      expect(resolved).toBe(join(project, "src", "deleted-file.ts"));
      expect(registry.resolveRelativePath("p", "..cache/file.txt")).toBe(
        join(project, "..cache", "file.txt")
      );

      for (const unsafe of [
        "../outside",
        "src/../../outside",
        "/etc/passwd",
        "C:\\Windows\\System32\\drivers\\etc\\hosts",
        "\\\\server\\share\\file",
        "",
        "src//file",
        "src/../file"
      ]) {
        expect(() => registry.resolveRelativePath("p", unsafe), unsafe).toThrow();
      }

      await symlink(outside, join(root, "escape-link"), process.platform === "win32" ? "junction" : "dir");
      expect(() => registry.resolveRelativePath("p", "escape-link/secret.txt")).toThrow(
        /link|escapes/i
      );
    } finally {
      await rm(root, { recursive: true, force: true });
      await rm(outside, { recursive: true, force: true });
    }
  });

  it("rejects a dangling link component instead of treating it as a missing path", async () => {
    const root = await mkdtemp(join(tmpdir(), "stage1-dangling-"));
    const outside = await mkdtemp(join(tmpdir(), "stage1-dangling-out-"));
    const project = await realpath(root);
    const registry = new ProjectRegistry([{ id: "p", name: "P", directory: project }]);
    try {
      await symlink(outside, join(root, "dangling"), process.platform === "win32" ? "junction" : "dir");
      await rm(outside, { recursive: true, force: true });
      expect(() => registry.resolveRelativePath("p", "dangling/file.txt")).toThrow(
        /link|resolve|escape|canonical/i
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("rejects traversal and symlink/junction escape outside the allowed root", async () => {
    const root = await mkdtemp(join(tmpdir(), "stage1-scope-"));
    const outside = await mkdtemp(join(tmpdir(), "stage1-outside-"));
    const link = join(root, "escape-link");
    try {
      await expect(validateRepoPath(join(root, "..", basename(outside)), [root])).rejects.toThrow(
        /outside allowed roots/
      );
      await symlink(outside, link, process.platform === "win32" ? "junction" : "dir");
      await expect(validateRepoPath(link, [root])).rejects.toThrow(/outside allowed roots/);
    } finally {
      await rm(root, { recursive: true, force: true });
      await rm(outside, { recursive: true, force: true });
    }
  });
});
