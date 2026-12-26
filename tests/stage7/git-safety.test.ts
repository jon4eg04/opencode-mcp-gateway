import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { readGitStatus } from "../../src/workspace/git-status.js";
import {
  callTool,
  cleanupStage7Fixture,
  expectSuccess,
  git,
  initRepo,
  startStage7Fixture,
  type Stage7Fixture
} from "./helpers.js";

const fixtures: Stage7Fixture[] = [];
const tempDirs: string[] = [];
const originalEnv = {
  HOME: process.env.HOME,
  USERPROFILE: process.env.USERPROFILE,
  XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
  PATH: process.env.PATH
};
afterEach(async () => {
  while (fixtures.length > 0) await cleanupStage7Fixture(fixtures.pop()!);
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => undefined);
  }
  for (const [key, value] of Object.entries(originalEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}
function forward(path: string): string {
  return path.replaceAll("\\", "/");
}
function plainGit(cwd: string, args: string[], env: NodeJS.ProcessEnv = process.env) {
  const cleanEnv: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(env)) {
    if (key.toUpperCase().startsWith("GIT_")) continue;
    cleanEnv[key] = value;
  }
  return spawnSync("git", args, {
    cwd,
    env: cleanEnv,
    encoding: "utf8",
    windowsHide: true
  });
}

describe("stage 7 Git safety", () => {
  it("blocks a repository with local clean/process filter config and attributes without executing the filter or native VCS", async () => {
    let markerPath = "";
    const fixture = await startStage7Fixture({
      setup: async ({ root, projectA }) => {
        markerPath = join(root, "filter-marker.txt");
        const scriptPath = join(root, "filter-marker.cjs");
        await writeFile(
          scriptPath,
          `require("node:fs").writeFileSync(${JSON.stringify(markerPath)}, "EXECUTED");\n`,
          "utf8"
        );
        initRepo(projectA, {
          "tracked.txt": "base\n",
          ".gitattributes": "tracked.txt filter=evil\n"
        });
        git(projectA, ["config", "filter.evil.clean", `node "${forward(scriptPath)}"`]);
        git(projectA, ["config", "filter.evil.process", `node "${forward(scriptPath)}"`]);
        await writeFile(join(projectA, "tracked.txt"), "same\n", "utf8");
      }
    });
    fixtures.push(fixture);
    const control = plainGit(fixture.projectA, ["status", "--porcelain"]);
    expect(control.status).toBe(0);
    expect(await readFile(markerPath, "utf8")).toContain("EXECUTED");
    await rm(markerPath, { force: true });

    const result = expectSuccess(
      await callTool(fixture.connection, "opencode_vcs_status", {
        projectId: "project-a"
      })
    );
    expect(result).toMatchObject({
      projectId: "project-a",
      isGitRepo: true,
      provider: "git",
      files: [],
      returned: 0,
      truncated: true
    });
    expect(result.limitations).toEqual(["unsafe_git_configuration"]);
    await expect(readFile(markerPath, "utf8")).rejects.toThrow();
    expect(
      fixture.backend.requests.some((request) =>
        request.pathname.startsWith("/api/vcs")
      )
    ).toBe(false);
  });

  it("fails closed on sensitive attributes, submodules, nested Git metadata and included configs", async () => {
    const attrFixture = await startStage7Fixture({
      setup: async ({ projectA }) => {
        initRepo(projectA, {
          "tracked.txt": "base\n",
          ".gitattributes": "tracked.txt filter=evil\n"
        });
        await writeFile(join(projectA, "tracked.txt"), "same\n", "utf8");
      }
    });
    fixtures.push(attrFixture);
    const attrResult = expectSuccess(
      await callTool(attrFixture.connection, "opencode_vcs_status", {
        projectId: "project-a"
      })
    );
    expect(attrResult).toMatchObject({ isGitRepo: true, files: [], truncated: true });
    expect(attrResult.limitations).toEqual(["unsafe_git_attributes"]);

    const subdirAttrFixture = await startStage7Fixture({
      setup: async ({ projectA }) => {
        initRepo(projectA, {
          "tracked.txt": "base\n",
          "sub/.gitattributes": "*.txt filter=evil\n"
        });
        await writeFile(join(projectA, "tracked.txt"), "same\n", "utf8");
      }
    });
    fixtures.push(subdirAttrFixture);
    const subdirResult = expectSuccess(
      await callTool(subdirAttrFixture.connection, "opencode_vcs_status", {
        projectId: "project-a"
      })
    );
    expect(subdirResult.limitations).toEqual(["unsafe_git_attributes"]);

    const submoduleFixture = await startStage7Fixture({
      setup: async ({ projectA }) => {
        initRepo(projectA, {
          "tracked.txt": "base\n",
          ".gitmodules": '[submodule "x"]\n\tpath = sub\n\turl = https://example.invalid/x.git\n'
        });
        await writeFile(join(projectA, "tracked.txt"), "same\n", "utf8");
      }
    });
    fixtures.push(submoduleFixture);
    const submoduleResult = expectSuccess(
      await callTool(submoduleFixture.connection, "opencode_vcs_status", {
        projectId: "project-a"
      })
    );
    expect(submoduleResult.limitations).toEqual(["submodules_not_supported"]);

    const includeFixture = await startStage7Fixture({
      setup: async ({ projectA }) => {
        initRepo(projectA, { "tracked.txt": "base\n" });
        await writeFile(
          join(projectA, ".git", "config"),
          `${await readFile(join(projectA, ".git", "config"), "utf8")}\n[include]\n\tpath = ../included.gitconfig\n`,
          "utf8"
        );
        await writeFile(join(projectA, "tracked.txt"), "same\n", "utf8");
      }
    });
    fixtures.push(includeFixture);
    const includeResult = expectSuccess(
      await callTool(includeFixture.connection, "opencode_vcs_status", {
        projectId: "project-a"
      })
    );
    expect(includeResult.limitations).toEqual(["unsafe_git_configuration"]);

    const nestedRoot = await tempDir("stage7-nested-git-");
    await writeFile(join(nestedRoot, "tracked.txt"), "base\n", "utf8");
    git(nestedRoot, ["init", "-q"]);
    git(nestedRoot, ["config", "user.email", "stage7@example.invalid"]);
    git(nestedRoot, ["config", "user.name", "Stage7"]);
    git(nestedRoot, ["add", "."]);
    git(nestedRoot, ["commit", "-q", "-m", "base"]);
    await mkdir(join(nestedRoot, "sub", ".git"), { recursive: true });
    const nested = await readGitStatus(nestedRoot);
    expect(nested).toMatchObject({
      isGitRepo: true,
      files: [],
      truncated: true,
      limitations: ["nested_git_repository_unsupported"]
    });
  });

  it("ignores global Git attributes/filters and project-local fake git executables", async () => {
    const root = await tempDir("stage7-global-git-");
    const repo = join(root, "repo");
    const home = join(root, "home");
    await mkdir(repo, { recursive: true });
    await mkdir(home, { recursive: true });
    const marker = join(root, "global-marker.txt");
    const script = join(root, "global-marker.cjs");
    const evilAttributes = join(root, "evil-attributes");
    await writeFile(
      script,
      `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "EXECUTED");\n`,
      "utf8"
    );
    await writeFile(evilAttributes, "* filter=evil\n", "utf8");
    await writeFile(
      join(home, ".gitconfig"),
      `[core]\n\tattributesFile = ${forward(evilAttributes)}\n[filter "evil"]\n\tclean = node "${forward(script)}"\n`,
      "utf8"
    );
    await writeFile(join(repo, "tracked.txt"), "base\n", "utf8");
    git(repo, ["init", "-q"]);
    git(repo, ["config", "user.email", "stage7@example.invalid"]);
    git(repo, ["config", "user.name", "Stage7"]);
    git(repo, ["add", "."]);
    git(repo, ["commit", "-q", "-m", "base"]);
    await writeFile(join(repo, "tracked.txt"), "same\n", "utf8");

    process.env.HOME = home;
    process.env.USERPROFILE = home;
    process.env.XDG_CONFIG_HOME = home;
    const control = plainGit(repo, ["status", "--porcelain"], process.env);
    expect(control.status).toBe(0);
    expect(await readFile(marker, "utf8")).toContain("EXECUTED");
    await rm(marker, { force: true });
    // Ensure the working copy still looks modified to Git without relying on
    // the control run's index stat cache.
    await writeFile(join(repo, "tracked.txt"), "other\n", "utf8");

    const safe = await readGitStatus(repo);
    expect(safe.isGitRepo).toBe(true);
    expect(safe.files).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ file: "tracked.txt", status: "modified" })
      ])
    );
    await expect(readFile(marker, "utf8")).rejects.toThrow();

    const fakeGit = join(root, "repo", process.platform === "win32" ? "git.exe" : "git");
    await writeFile(fakeGit, "fake git executable\n", "utf8");
    process.env.PATH = `${repo}${delimiter}${originalEnv.PATH ?? ""}`;
    const afterPath = await readGitStatus(repo);
    expect(afterPath.isGitRepo).toBe(true);
    expect(afterPath.limitations).not.toContain("trusted_git_executable_unavailable");
    await expect(readFile(marker, "utf8")).rejects.toThrow();
  });

  it("blocks dotted subsection filter config plus index-only attributes without executing the filter", async () => {
    let markerPath = "";
    const fixture = await startStage7Fixture({
      setup: async ({ root, projectA }) => {
        markerPath = join(root, "dotted-index-marker.txt");
        const scriptPath = join(root, "dotted-index-marker.cjs");
        await writeFile(
          scriptPath,
          `require("node:fs").writeFileSync(${JSON.stringify(markerPath)}, "EXECUTED");\n`,
          "utf8"
        );
        initRepo(projectA, { "tracked.txt": "base\n" });
        // Git accepts attributes from the index even when .gitattributes is
        // absent from the working tree.
        await writeFile(
          join(projectA, ".gitattributes"),
          "tracked.txt filter=evil\n",
          "utf8"
        );
        git(projectA, ["add", ".gitattributes"]);
        await rm(join(projectA, ".gitattributes"), { force: true });
        // Old dotted subsection syntax: not a [filter "evil"] header, but Git
        // parses it as the same filter.evil configuration.
        await writeFile(
          join(projectA, ".git", "config"),
          `${await readFile(join(projectA, ".git", "config"), "utf8")}\n[filter.evil]\n\tclean = node "${forward(scriptPath)}"\n\tprocess = node "${forward(scriptPath)}"\n`,
          "utf8"
        );
        await writeFile(join(projectA, "tracked.txt"), "same\n", "utf8");
      }
    });
    fixtures.push(fixture);
    const control = plainGit(fixture.projectA, ["status", "--porcelain"]);
    expect(control.status).toBe(0);
    expect(await readFile(markerPath, "utf8")).toContain("EXECUTED");
    await rm(markerPath, { force: true });
    // Force Git to reconsider the clean filter after the control run.
    await writeFile(join(fixture.projectA, "tracked.txt"), "next\n", "utf8");

    const result = expectSuccess(
      await callTool(fixture.connection, "opencode_vcs_status", {
        projectId: "project-a"
      })
    );
    expect(result).toMatchObject({
      projectId: "project-a",
      isGitRepo: true,
      provider: "git",
      files: [],
      returned: 0,
      truncated: true
    });
    expect(result.limitations).toEqual(["unsafe_git_configuration"]);
    await expect(readFile(markerPath, "utf8")).rejects.toThrow();
    expect(
      fixture.backend.requests.some((request) =>
        request.pathname.startsWith("/api/vcs")
      )
    ).toBe(false);
  });

  it("fails closed on unsafe attributes that exist only in the Git index", async () => {
    const root = await tempDir("stage7-index-attributes-");
    await writeFile(join(root, "tracked.txt"), "base\n", "utf8");
    git(root, ["init", "-q"]);
    git(root, ["config", "user.email", "stage7@example.invalid"]);
    git(root, ["config", "user.name", "Stage7"]);
    git(root, ["add", "."]);
    git(root, ["commit", "-q", "-m", "base"]);
    await writeFile(
      join(root, ".gitattributes"),
      "tracked.txt filter=evil\n",
      "utf8"
    );
    git(root, ["add", ".gitattributes"]);
    await rm(join(root, ".gitattributes"), { force: true });
    await writeFile(join(root, "tracked.txt"), "changed\n", "utf8");

    const result = await readGitStatus(root);
    expect(result).toMatchObject({
      isGitRepo: true,
      branch: null,
      files: [],
      truncated: true,
      limitations: ["unsafe_git_attributes"]
    });
  });
});
