import { mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ProjectRegistry, validateProjects } from "../../src/security/projects.js";
import {
  callTool,
  cleanupStage7Fixture,
  expectSuccess,
  expectToolError,
  startStage7Fixture,
  type Stage7Fixture
} from "./helpers.js";

const fixtures: Stage7Fixture[] = [];
const tempDirs: string[] = [];
afterEach(async () => {
  while (fixtures.length > 0) await cleanupStage7Fixture(fixtures.pop()!);
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => undefined);
  }
});

const linkType = process.platform === "win32" ? "junction" : "dir";

async function buildCanonicalProject(projectDir: string): Promise<void> {
  await mkdir(join(projectDir, "vault"), { recursive: true });
  await mkdir(join(projectDir, "safe"), { recursive: true });
  await mkdir(join(projectDir, ".ssh"), { recursive: true });
  await writeFile(join(projectDir, "vault", "data.txt"), "VAULT_DATA\n", "utf8");
  await writeFile(join(projectDir, "safe", "file.txt"), "SAFE_FILE\n", "utf8");
  await writeFile(join(projectDir, ".ssh", "config"), "SSH_CONFIG\n", "utf8");
  await symlink(join(projectDir, "vault"), join(projectDir, "public"), linkType);
  // alias -> vault/relay -> ../safe: final target is safe, but the symlink
  // target path itself traverses a sensitive intermediate component.
  await symlink(join(projectDir, "safe"), join(projectDir, "vault", "relay"), linkType);
  await symlink(join(projectDir, "vault", "relay"), join(projectDir, "alias"), linkType);
  await symlink(join(projectDir, ".ssh"), join(projectDir, "ssh-link"), linkType);
}

describe("stage 7 canonical sensitive path policy", () => {
  it("detects sensitive canonical and intermediate symlink targets directly", async () => {
    const root = (await startStage7Fixture({
      setup: async ({ projectA }) => buildCanonicalProject(projectA)
    })) as Stage7Fixture;
    fixtures.push(root);
    const registry = new ProjectRegistry(
      validateProjects([
        {
          id: "project-a",
          name: "Project A",
          directory: root.projectA,
          readDenyPatterns: ["vault/**"]
        }
      ])
    );
    const observed = {
      publicData: registry.resolveRelativePathDetailed("project-a", "public/data.txt"),
      aliasFile: registry.resolveRelativePathDetailed("project-a", "alias/file.txt"),
      sshConfig: registry.resolveRelativePathDetailed("project-a", "ssh-link/config"),
      safeFile: registry.resolveRelativePathDetailed("project-a", "safe/file.txt"),
      vaultData: registry.resolveRelativePathDetailed("project-a", "vault/data.txt"),
      vaultDir: registry.resolveRelativePathDetailed("project-a", "vault"),
      publicLink: registry.resolveRelativePathDetailed("project-a", "public"),
      sshLink: registry.resolveRelativePathDetailed("project-a", "ssh-link")
    };
    expect(observed.sshLink.blockedByPolicy).toBe(true);
    expect(observed.vaultDir.blockedByPolicy).toBe(true);
    expect(observed.publicLink.blockedByPolicy).toBe(true);
    expect(observed.publicData.blockedByPolicy).toBe(true);
    expect(observed.publicData.canonical).toContain("vault");
    expect(observed.aliasFile.blockedByPolicy).toBe(true);
    expect(observed.aliasFile.canonical).toContain("safe");
    expect(observed.sshConfig.blockedByPolicy).toBe(true);
    expect(observed.sshConfig.canonical).toContain(".ssh");
    expect(observed.safeFile.blockedByPolicy).toBe(false);
    expect(observed.vaultData.blockedByPolicy).toBe(true);
  });

  it("enforces original, canonical and intermediate policy uniformly for read/find/diff/vcs", async () => {
    const fixture = await startStage7Fixture({
      readDenyPatterns: ["vault/**"],
      setup: async ({ projectA }) => {
        await buildCanonicalProject(projectA);
        await writeFile(join(projectA, "vault", "tracked-data.txt"), "base\n", "utf8");
        await writeFile(join(projectA, "safe", "tracked-safe.txt"), "base\n", "utf8");
        const { execFileSync } = await import("node:child_process");
        const runGit = (args: string[]) =>
          execFileSync("git", args, { cwd: projectA, windowsHide: true });
        runGit(["init", "-q"]);
        runGit(["config", "user.email", "stage7@example.invalid"]);
        runGit(["config", "user.name", "Stage7"]);
        runGit(["add", "vault/tracked-data.txt", "safe/tracked-safe.txt", "safe/file.txt"]);
        runGit(["commit", "-q", "-m", "baseline"]);
        await writeFile(join(projectA, "vault", "tracked-data.txt"), "changed\n", "utf8");
        await writeFile(join(projectA, "safe", "tracked-safe.txt"), "changed\n", "utf8");
      }
    });
    fixtures.push(fixture);

    const readsBefore = fixture.backend.requests.filter((request) =>
      request.pathname.startsWith("/api/fs/read/")
    ).length;
    for (const path of ["public/data.txt", "alias/file.txt", "ssh-link/config"]) {
      expectToolError(
        await callTool(fixture.connection, "opencode_read_file", {
          projectId: "project-a",
          path
        }),
        "SCOPE"
      );
    }
    expect(
      fixture.backend.requests.filter((request) =>
        request.pathname.startsWith("/api/fs/read/")
      ).length
    ).toBe(readsBefore);
    const safeRead = expectSuccess(
      await callTool(fixture.connection, "opencode_read_file", {
        projectId: "project-a",
        path: "safe/file.txt"
      })
    );
    expect(safeRead.text).toBe("SAFE_FILE\n");

    const found = expectSuccess(
      await callTool(fixture.connection, "opencode_find_files", {
        projectId: "project-a",
        query: "data"
      })
    );
    expect(found.results).toEqual([]);
    expect(found.omittedSensitive).toBeGreaterThanOrEqual(1);
    expect(found.limitations).toContain("sensitive_entries_omitted");
    const foundFile = expectSuccess(
      await callTool(fixture.connection, "opencode_find_files", {
        projectId: "project-a",
        query: "file"
      })
    );
    expect(foundFile.results).toContainEqual({
      path: "safe/file.txt",
      type: "file"
    });
    expect(JSON.stringify(foundFile.results)).not.toContain("alias");
    expect(JSON.stringify(foundFile.results)).not.toContain("public");

    const sessionId = (
      expectSuccess(
        await callTool(fixture.connection, "opencode_create_session", {
          projectId: "project-a",
          title: "Canonical policy diff",
          requestId: "canonical-policy-diff"
        })
      ).session.sessionId as string
    );
    fixture.backend.seedHistoryMessage(sessionId, {
      id: "msg_canonical_from",
      type: "user",
      time: { created: 1000 },
      text: "task"
    });
    const files = [
      "public/data.txt",
      "alias/file.txt",
      "ssh-link/config",
      "safe/file.txt"
    ];
    fixture.backend.seedDiff(
      sessionId,
      files.map((file) => ({
        file,
        patch: `@@ -1 +1 @@\n-old ${file}\n+new ${file}\n`,
        additions: 1,
        deletions: 1,
        status: "modified"
      }))
    );
    const diff = expectSuccess(
      await callTool(fixture.connection, "opencode_get_diff", {
        projectId: "project-a",
        sessionId,
        from: "msg_canonical_from"
      })
    );
    expect(diff.files.map((file: any) => file.file)).toEqual(["safe/file.txt"]);
    expect(diff.omitted.sensitive).toBe(3);
    expect(diff.truncated).toBe(true);
    expect(diff.limitations).toContain("sensitive_paths_omitted");

    const vcs = expectSuccess(
      await callTool(fixture.connection, "opencode_vcs_status", {
        projectId: "project-a"
      })
    );
    expect(vcs.isGitRepo).toBe(true);
    expect(vcs.files.map((file: any) => file.file)).toEqual([
      "safe/tracked-safe.txt"
    ]);
    expect(vcs.omittedSensitive).toBeGreaterThanOrEqual(1);
    expect(vcs.limitations).toContain("sensitive_paths_omitted");
    const vcsJson = JSON.stringify(vcs);
    expect(vcsJson).not.toContain("tracked-data.txt");
    expect(vcsJson).not.toContain("vault/");
    expect(vcsJson).not.toContain(".ssh");
  });
});
