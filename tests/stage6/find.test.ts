import { mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ProjectRegistry, validateProjects } from "../../src/security/projects.js";
import { findProjectFiles } from "../../src/workspace/find.js";
import { makeProjectDir, makeTempDir } from "../stage1/helpers.js";

const roots: string[] = [];
afterEach(async () => {
  while (roots.length > 0) {
    await rm(roots.pop()!, { recursive: true, force: true }).catch(() => undefined);
  }
});

async function setup() {
  const root = await makeTempDir("stage6-find-");
  roots.push(root);
  const projectDir = await makeProjectDir(root, "project");
  const nestedDir = await makeProjectDir(root, "project/nested");
  const outsideDir = await makeProjectDir(root, "outside");
  await mkdir(join(projectDir, "docs"), { recursive: true });
  await mkdir(join(projectDir, "src", "deep"), { recursive: true });
  await mkdir(join(projectDir, "secrets"), { recursive: true });
  await mkdir(join(projectDir, "..cache"), { recursive: true });
  await writeFile(join(projectDir, "docs", "Readme.md"), "readme", "utf8");
  await writeFile(join(projectDir, "docs", "Note.txt"), "note", "utf8");
  await writeFile(join(projectDir, "src", "App.ts"), "app", "utf8");
  await writeFile(join(projectDir, "src", "deep", "Nested.ts"), "nested", "utf8");
  await writeFile(join(projectDir, "..cache", "cache.txt"), "cache", "utf8");
  await writeFile(join(projectDir, ".env"), "SECRET=1\n", "utf8");
  await writeFile(join(projectDir, ".env.example"), "SECRET=example\n", "utf8");
  await writeFile(join(projectDir, "secrets", "key.secret"), "secret", "utf8");
  await writeFile(join(projectDir, "visible.secret"), "secret", "utf8");
  await writeFile(join(projectDir, "ignored.txt"), "ignored", "utf8");
  await writeFile(join(nestedDir, "child-note.txt"), "nested", "utf8");
  await writeFile(join(outsideDir, "outside-note.txt"), "outside", "utf8");
  await symlink(
    outsideDir,
    join(projectDir, "escape"),
    process.platform === "win32" ? "junction" : "dir"
  );
  const projects = validateProjects([
    {
      id: "project",
      name: "Project",
      directory: projectDir,
      readDenyPatterns: ["secrets/**", "*.secret"]
    },
    { id: "nested", name: "Nested", directory: nestedDir }
  ]);
  const registry = new ProjectRegistry(projects);
  return { project: projects[0]!, registry };
}

describe("stage 6 bounded project search", () => {
  it("returns only safe project-relative matches and applies sensitive/link/nested-project filters", async () => {
    const { project, registry } = await setup();
    const note = await findProjectFiles(registry, project, {
      query: "NOTE",
      limit: 20
    });
    expect(note.results).toEqual([{ path: "docs/Note.txt", type: "file" }]);
    expect(note.truncated).toBe(true);
    expect(note.omittedUnsafe).toBeGreaterThanOrEqual(2);
    expect(JSON.stringify(note.results)).not.toContain("outside-note");
    expect(JSON.stringify(note.results)).not.toContain("child-note");
    expect(JSON.stringify(note.results)).not.toContain("nested");

    const env = await findProjectFiles(registry, project, {
      query: "env",
      limit: 20
    });
    expect(env.results).toEqual([{ path: ".env.example", type: "file" }]);
    expect(env.omittedSensitive).toBeGreaterThanOrEqual(1);
    expect(env.truncated).toBe(true);
    expect(env.limitations).toContain("sensitive_entries_omitted");

    const secret = await findProjectFiles(registry, project, {
      query: "secret",
      limit: 20
    });
    expect(secret.results).toEqual([]);
    expect(secret.omittedSensitive).toBeGreaterThanOrEqual(2);

    const cache = await findProjectFiles(registry, project, {
      query: "..cache",
      limit: 20
    });
    expect(cache.results).toEqual([
      { path: "..cache", type: "directory" },
      { path: "..cache/cache.txt", type: "file" }
    ]);

    const dirs = await findProjectFiles(registry, project, {
      query: "docs",
      type: "directory",
      limit: 20
    });
    expect(dirs.results).toEqual([{ path: "docs", type: "directory" }]);
  });

  it("bounds results, visited entries, depth and time with explicit limitations", async () => {
    const { project, registry } = await setup();
    const limited = await findProjectFiles(registry, project, {
      query: ".txt",
      limit: 2
    });
    expect(limited.results.length).toBeLessThanOrEqual(2);
    expect(limited.truncated).toBe(true);
    expect(limited.limitations).toContain("result_limit");

    const budget = await findProjectFiles(registry, project, {
      query: ".txt",
      limit: 20,
      maxVisited: 2
    });
    expect(budget.visited).toBeLessThanOrEqual(3);
    expect(budget.truncated).toBe(true);
    expect(budget.limitations).toContain("traversal_budget");

    const shallow = await findProjectFiles(registry, project, {
      query: "Nested",
      limit: 20,
      maxDepth: 1
    });
    expect(shallow.results).toEqual([]);
    expect(shallow.truncated).toBe(true);
    expect(shallow.limitations).toContain("depth_limit");

    let clock = 0;
    const timed = await findProjectFiles(registry, project, {
      query: ".txt",
      limit: 20,
      maxTimeMs: 5,
      now: () => {
        clock += 10;
        return clock;
      }
    });
    expect(timed.truncated).toBe(true);
    expect(timed.limitations).toContain("time_limit");
  });
});
