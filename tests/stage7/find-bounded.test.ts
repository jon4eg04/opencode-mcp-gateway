import type { Dirent } from "node:fs";
import { mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ProjectRegistry, validateProjects } from "../../src/security/projects.js";
import {
  findProjectFiles,
  type FindDirectoryHandle
} from "../../src/workspace/find.js";
import { makeProjectDir, makeTempDir } from "../stage1/helpers.js";

const roots: string[] = [];
afterEach(async () => {
  while (roots.length > 0) {
    await rm(roots.pop()!, { recursive: true, force: true }).catch(() => undefined);
  }
});

function dirent(name: string, kind: "file" | "directory" | "symlink"): Dirent {
  return {
    name,
    isFile: () => kind === "file",
    isDirectory: () => kind === "directory",
    isSymbolicLink: () => kind === "symlink",
    isBlockDevice: () => false,
    isCharacterDevice: () => false,
    isFIFO: () => false,
    isSocket: () => false,
    path: "",
    parentPath: ""
  } as Dirent;
}

describe("stage 7 streaming bounded discovery", () => {
  it("reports mid-stream access errors and closes each open directory handle", async () => {
    const root = await makeTempDir("stage7-find-stream-");
    roots.push(root);
    const projectDir = await makeProjectDir(root, "project");
    await mkdir(join(projectDir, "docs"), { recursive: true });
    await writeFile(join(projectDir, "docs", "Alpha.txt"), "a", "utf8");
    await writeFile(join(projectDir, "docs", "Beta.txt"), "b", "utf8");
    const projects = validateProjects([
      { id: "project", name: "Project", directory: projectDir }
    ]);
    const registry = new ProjectRegistry(projects);
    const project = projects[0]!;
    const closed: string[] = [];
    let opened = 0;

    const outcome = await findProjectFiles(registry, project, {
      query: "txt",
      limit: 20,
      openDirectory: async (path) => {
        opened += 1;
        if (opened === 1) {
          const handle: FindDirectoryHandle = {
            close: async () => {
              closed.push(path);
            },
            async *[Symbol.asyncIterator]() {
              yield dirent("docs", "directory");
              throw new Error("simulated access denied");
            }
          };
          return handle;
        }
        const { opendir } = await import("node:fs/promises");
        const inner = await opendir(path);
        return {
          close: async () => {
            closed.push(path);
            await inner.close();
          },
          [Symbol.asyncIterator]: () => inner[Symbol.asyncIterator]()
        };
      }
    });

    expect(outcome.results).toEqual([
      { path: "docs/Alpha.txt", type: "file" },
      { path: "docs/Beta.txt", type: "file" }
    ]);
    expect(outcome.truncated).toBe(true);
    expect(outcome.limitations).toContain("directory_unreadable");
    expect(closed).toHaveLength(2);
    expect(closed).toContain(projectDir);
  });

  it("never reports an unreadable root as a complete search", async () => {
    const root = await makeTempDir("stage7-find-unreadable-");
    roots.push(root);
    const projectDir = await makeProjectDir(root, "project");
    await writeFile(join(projectDir, "match.txt"), "x", "utf8");
    const projects = validateProjects([
      { id: "project", name: "Project", directory: projectDir }
    ]);
    const outcome = await findProjectFiles(
      new ProjectRegistry(projects),
      projects[0]!,
      {
        query: "match",
        limit: 20,
        openDirectory: async () => {
          throw Object.assign(new Error("EACCES"), { code: "EACCES" });
        }
      }
    );
    expect(outcome.results).toEqual([]);
    expect(outcome.truncated).toBe(true);
    expect(outcome.limitations).toEqual(["directory_unreadable"]);
  });

  it("classifies symlinks to policy-denied canonical directories as omittedSensitive", async () => {
    const root = await makeTempDir("stage7-find-sensitive-link-");
    roots.push(root);
    const projectDir = await makeProjectDir(root, "project");
    await mkdir(join(projectDir, "protected"), { recursive: true });
    await writeFile(join(projectDir, "protected", "key.txt"), "secret", "utf8");
    await writeFile(join(projectDir, "visible-link.txt"), "ok", "utf8");
    await symlink(
      join(projectDir, "protected"),
      join(projectDir, "public-link"),
      process.platform === "win32" ? "junction" : "dir"
    );
    const projects = validateProjects([
      {
        id: "project",
        name: "Project",
        directory: projectDir,
        readDenyPatterns: ["protected/**"]
      }
    ]);
    const outcome = await findProjectFiles(
      new ProjectRegistry(projects),
      projects[0]!,
      { query: "key", limit: 20 }
    );
    expect(outcome.results).toEqual([]);
    expect(outcome.omittedSensitive).toBeGreaterThanOrEqual(1);
    expect(outcome.truncated).toBe(true);
    expect(outcome.limitations).toContain("sensitive_entries_omitted");
    expect(JSON.stringify(outcome.results)).not.toContain("public-link");
    expect(JSON.stringify(outcome.results)).not.toContain("protected");
  });
});
