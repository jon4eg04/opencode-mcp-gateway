import { mkdir, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parseGatewayConfigObject } from "../../src/config/gateway.js";
import {
  isReadDeniedPath,
  normalizeProjectRelativePath,
  validateReadDenyPatterns
} from "../../src/security/file-policy.js";
import { ProjectRegistry, validateProjects } from "../../src/security/projects.js";
import {
  makeProjectDir,
  makeTempDir,
  validConfigObject
} from "../stage1/helpers.js";

const roots: string[] = [];
afterEach(async () => {
  while (roots.length > 0) {
    const root = roots.pop()!;
    await rm(root, { recursive: true, force: true }).catch(() => undefined);
  }
});

async function tempRoot(prefix: string): Promise<string> {
  const root = await makeTempDir(prefix);
  roots.push(root);
  return root;
}

describe("stage 6 file path policy", () => {
  it("accepts only safe project-relative paths and rejects traversal, device, ADS, reserved and ambiguous forms", () => {
    for (const safe of [
      "README.md",
      "src/index.ts",
      "..cache/file.txt",
      "a..b/file..name.txt",
      ".env.example",
      "docs/Привет.md",
      "caf\u00e9"
    ]) {
      expect(normalizeProjectRelativePath(safe)).toBe(safe);
    }
    for (const unsafe of [
      "../outside",
      "src/../../outside",
      "/etc/passwd",
      "C:/Users/example/file.txt",
      "C:\\Users\\example\\file.txt",
      "\\\\server\\share\\file",
      "//server/share/file",
      "\\\\?\\C:\\file",
      "src//file",
      "./file",
      "src/./file",
      "src/file/",
      "file:ads",
      "src/file:stream",
      "CON",
      "con.txt",
      "PRN.txt",
      "AUX",
      "NUL",
      "COM1",
      "LPT9.txt",
      "trailing.",
      "trailing ",
      "a\u0000b",
      "a\nb",
      "a\u007fb",
      "%2e%2e/x",
      "cafe\u0301", // NFD, not NFC
      "bad\ud800surrogate",
      "replacement\ufffdchar",
      "a<b",
      "a?b",
      "a*b",
      "a|b",
      ""
    ]) {
      expect(
        () => normalizeProjectRelativePath(unsafe),
        JSON.stringify(unsafe)
      ).toThrow();
    }
  });

  it("applies safe default and operator-sensitive deny patterns while allowing demonstration env files", () => {
    for (const denied of [
      ".env",
      "config/.env",
      ".env.local",
      "prod.env",
      ".env.production",
      ".git/config",
      "sub/.git/HEAD",
      "id_rsa",
      "keys/server.pem",
      "cert.p12",
      "keystore.jks",
      "credentials",
      ".aws/credentials",
      ".npmrc",
      ".docker/config.json"
    ]) {
      expect(isReadDeniedPath(denied), denied).toBe(true);
    }
    for (const allowed of [
      ".env.example",
      ".env.sample",
      ".env.template",
      ".env.dist",
      "docs/.env.example",
      "prod.env.example",
      "id_rsa.pub",
      "README.md",
      "docs/keyboard.txt"
    ]) {
      expect(isReadDeniedPath(allowed), allowed).toBe(false);
    }
    const custom = validateReadDenyPatterns([
      "secrets/**",
      "*.secret",
      "private/*"
    ])!;
    expect(isReadDeniedPath("secrets/a/b.txt", custom)).toBe(true);
    expect(isReadDeniedPath("root.secret", custom)).toBe(true);
    expect(isReadDeniedPath("private/a.txt", custom)).toBe(true);
    expect(isReadDeniedPath("nested/root.secret", custom)).toBe(false);
    expect(isReadDeniedPath("docs/readme.md", custom)).toBe(false);
    // Operator patterns only add denials.
    expect(isReadDeniedPath(".env", ["docs/**"])).toBe(true);

    for (const invalid of [
      "../outside",
      "/absolute",
      "a//b",
      "",
      "a\\b",
      "C:/drive",
      "pad\u0000x"
    ]) {
      expect(() => validateReadDenyPatterns([invalid]), invalid).toThrow();
    }
    expect(() => validateReadDenyPatterns("not-an-array")).toThrow();
  });

  it("loads and validates readDenyPatterns in trusted project configuration", async () => {
    const root = await tempRoot("stage6-config-");
    const projectDir = await makeProjectDir(root);
    const parsed = parseGatewayConfigObject({
      ...validConfigObject({ projectDir }),
      projects: [
        {
          id: "project-a",
          name: "Project A",
          directory: projectDir,
          readDenyPatterns: ["secrets/**", "*.secret"]
        }
      ]
    });
    expect(parsed.projects[0]?.readDenyPatterns).toEqual([
      "secrets/**",
      "*.secret"
    ]);
    expect(() =>
      parseGatewayConfigObject({
        ...validConfigObject({ projectDir }),
        projects: [
          {
            id: "project-a",
            name: "Project A",
            directory: projectDir,
            readDenyPatterns: "not-array"
          }
        ]
      })
    ).toThrow(/Invalid configuration/);
    for (const invalid of [["../x"], ["/absolute"], ["a//b"], "not-array"]) {
      expect(() =>
        validateProjects([
          {
            id: "project-a",
            name: "Project A",
            directory: projectDir,
            readDenyPatterns: invalid as any
          }
        ])
      ).toThrow(/pattern|array/i);
    }
  });

  it("enforces canonical project scope for links, dangling links, nested projects and moved roots", async () => {
    const root = await tempRoot("stage6-scope-");
    const projectA = await makeProjectDir(root, "project-a");
    const projectB = await makeProjectDir(root, "project-b");
    const outside = await makeProjectDir(root, "outside");
    const nested = join(projectA, "nested");
    const real = join(projectA, "real");
    await mkdir(nested, { recursive: true });
    await mkdir(real, { recursive: true });
    await mkdir(join(projectA, "src"), { recursive: true });
    await writeFile(join(projectA, "src", "a.txt"), "a", "utf8");
    await writeFile(join(nested, "b.txt"), "b", "utf8");
    await writeFile(join(projectB, "file.txt"), "file", "utf8");
    await writeFile(join(outside, "secret.txt"), "secret", "utf8");
    await writeFile(join(real, "inside.txt"), "inside", "utf8");
    await symlink(
      outside,
      join(projectA, "escape"),
      process.platform === "win32" ? "junction" : "dir"
    );
    await symlink(
      projectB,
      join(projectA, "to-b"),
      process.platform === "win32" ? "junction" : "dir"
    );
    await symlink(
      real,
      join(projectA, "inner-link"),
      process.platform === "win32" ? "junction" : "dir"
    );
    const danglingTarget = join(root, "dangling-target");
    await mkdir(danglingTarget, { recursive: true });
    await symlink(
      danglingTarget,
      join(projectA, "dangling"),
      process.platform === "win32" ? "junction" : "dir"
    );
    await rm(danglingTarget, { recursive: true, force: true });

    const registry = new ProjectRegistry(
      validateProjects([
        { id: "a", name: "A", directory: projectA },
        { id: "b", name: "B", directory: projectB },
        { id: "nested", name: "Nested", directory: nested }
      ])
    );

    expect(registry.resolveRelativePath("a", "src/a.txt")).toBe(
      join(await realpath(projectA), "src", "a.txt")
    );
    expect(registry.resolveRelativePath("a", "src/deleted.txt")).toBe(
      join(await realpath(projectA), "src", "deleted.txt")
    );
    expect(registry.resolveRelativePath("a", "inner-link/inside.txt")).toBe(
      join(await realpath(real), "inside.txt")
    );
    for (const unsafe of [
      "escape/secret.txt",
      "escape/deleted.txt",
      "dangling/file.txt",
      "nested/b.txt",
      "nested",
      "to-b/file.txt",
      "../project-b/file.txt"
    ]) {
      expect(() => registry.resolveRelativePath("a", unsafe), unsafe).toThrow();
    }
    expect(registry.resolveRelativePath("b", "file.txt")).toBe(
      join(await realpath(projectB), "file.txt")
    );

    const moved = join(root, "project-moved");
    await rename(projectA, moved);
    expect(() => registry.resolveRelativePath("a", "src/a.txt")).toThrow();
    await rename(moved, projectA);
    expect(registry.resolveRelativePath("a", "src/a.txt")).toBeTruthy();
  });
});
