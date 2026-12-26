import { existsSync } from "node:fs";
import { lstat, mkdir, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  BACKEND_PASSWORD,
  PROJECT_ID,
  PROJECT_NAME,
  VALID_TOKEN,
  currentWindowsUserSid,
  freePort,
  makeProjectDir,
  makeTempDir,
  readWindowsAcl,
  runCli,
  startMockOpencode,
  validConfigObject,
  writeJson
} from "./helpers.js";

const itWindows = process.platform === "win32" ? it : it.skip;
const itPosix = process.platform === "win32" ? it.skip : it;

const tempDirs: string[] = [];

async function tempDir(): Promise<string> {
  const dir = await makeTempDir("stage1-cli-");
  tempDirs.push(dir);
  return dir;
}

afterAll(async () => {
  await Promise.all(tempDirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("stage 1 CLI lifecycle", () => {
  it("init writes a neutral config with a random token, placeholder project and no tunnel or cwd grant", async () => {
    const root = await tempDir();
    const work = join(root, "work");
    await mkdir(work, { recursive: true });
    const configPath = join(work, "gateway.config.json");

    const result = await runCli(["init", "--config", configPath], { cwd: work });

    expect(result.timedOut).toBe(false);
    expect(result.code).toBe(0);
    expect(existsSync(configPath)).toBe(true);
    const text = await readFile(configPath, "utf8");
    const parsed = JSON.parse(text) as {
      server?: { host?: string; port?: number; allowedHosts?: string[] };
      auth?: { token?: string };
      projects?: Array<{ id?: string; name?: string; directory?: string }>;
    };
    expect(parsed.server).toMatchObject({
      host: "127.0.0.1",
      port: 8787,
      allowedHosts: ["127.0.0.1", "localhost"]
    });
    expect(parsed.auth?.token).toMatch(/^[0-9a-f]{64}$/);
    expect(parsed.projects).toHaveLength(1);
    expect(parsed.projects?.[0]?.directory).not.toBe(work);
    expect(parsed.projects?.[0]?.directory).not.toContain(work);
    expect(text).not.toMatch(/tunnel|cloudflare|tailscale/i);
    expect(existsSync(join(work, ".env"))).toBe(false);
    expect(result.stdout + result.stderr).not.toContain(parsed.auth?.token ?? "");
    if (process.platform !== "win32") {
      expect((await stat(configPath)).mode & 0o077).toBe(0);
    }
  });

  itWindows(
    "init writes the token only after applying a verified effective Windows ACL",
    async () => {
      const root = await tempDir();
      const work = join(root, "work");
      await mkdir(work, { recursive: true });
      const configPath = join(work, "gateway.config.json");

      const result = await runCli(["init", "--config", configPath], { cwd: work });

      expect(result.timedOut).toBe(false);
      expect(result.code).toBe(0);
      expect(existsSync(configPath)).toBe(true);
      if (!existsSync(configPath)) return;

      const parsed = JSON.parse(await readFile(configPath, "utf8")) as {
        auth?: { token?: string };
      };
      expect(parsed.auth?.token).toMatch(/^[0-9a-f]{64}$/);

      const acl = await readWindowsAcl(configPath);
      const currentSid = await currentWindowsUserSid();
      expect(acl.protected).toBe(true);
      expect(acl.ownerSid).toBe(currentSid);
      expect(acl.rules).toEqual([
        {
          type: "Allow",
          sid: currentSid,
          rights: expect.stringContaining("FullControl"),
          inherited: false
        }
      ]);

      const entries = await readdir(work, { withFileTypes: true });
      expect(entries.filter((entry) => entry.isFile()).map((entry) => entry.name)).toEqual([
        "gateway.config.json"
      ]);
    }
  );

  it("init refuses to overwrite an existing config without explicit confirmation", async () => {
    const root = await tempDir();
    const work = join(root, "work");
    await mkdir(work, { recursive: true });
    const configPath = join(work, "gateway.config.json");
    const sentinel = '{"sentinel":true}\n';
    await writeFile(configPath, sentinel, "utf8");

    const result = await runCli(["init", "--config", configPath], { cwd: work });

    expect(result.timedOut).toBe(false);
    expect(result.code).not.toBe(0);
    expect(await readFile(configPath, "utf8")).toBe(sentinel);
    expect(result.stdout + result.stderr).toMatch(/exists|force|overwrite/i);
  });

  it("init --force safely replaces a protected config and keeps it protected", async () => {
    const root = await tempDir();
    const work = join(root, "work");
    await mkdir(work, { recursive: true });
    const configPath = join(work, "gateway.config.json");

    const first = await runCli(["init", "--config", configPath], { cwd: work });
    expect(first.timedOut).toBe(false);
    expect(first.code).toBe(0);
    expect(existsSync(configPath)).toBe(true);
    if (!existsSync(configPath)) return;
    const firstParsed = JSON.parse(await readFile(configPath, "utf8")) as {
      auth?: { token?: string };
    };

    const second = await runCli(["init", "--config", configPath, "--force"], { cwd: work });
    expect(second.timedOut).toBe(false);
    expect(second.code).toBe(0);
    const secondParsed = JSON.parse(await readFile(configPath, "utf8")) as {
      auth?: { token?: string };
    };
    expect(secondParsed.auth?.token).toMatch(/^[0-9a-f]{64}$/);
    expect(secondParsed.auth?.token).not.toBe(firstParsed.auth?.token);
    if (process.platform !== "win32") {
      expect((await stat(configPath)).mode & 0o077).toBe(0);
    } else {
      const acl = await readWindowsAcl(configPath);
      expect(acl.protected).toBe(true);
      expect(acl.rules).toHaveLength(1);
    }
  });

  itPosix("init --force refuses to overwrite a symlink config", async () => {
    const root = await tempDir();
    const work = join(root, "work");
    await mkdir(work, { recursive: true });
    const realPath = join(work, "real-config.json");
    const linkPath = join(work, "linked-config.json");
    const green = await runCli(["init", "--config", realPath], { cwd: work });
    expect(green.code).toBe(0);
    const before = await readFile(realPath, "utf8");
    await symlink(realPath, linkPath);

    const forced = await runCli(["init", "--config", linkPath, "--force"], { cwd: work });

    expect(forced.timedOut).toBe(false);
    expect(forced.code).not.toBe(0);
    expect((await lstat(linkPath)).isSymbolicLink()).toBe(true);
    expect(await readFile(realPath, "utf8")).toBe(before);
    expect(forced.stdout + forced.stderr).toMatch(/symlink|link|private|protect|acl|permission/i);
  });

  it("init --force refuses to overwrite an existing unprotected config", async () => {
    const root = await tempDir();
    const work = join(root, "work");
    await mkdir(work, { recursive: true });
    const configPath = join(work, "gateway.config.json");
    const sentinel = '{"sentinel":true}\n';
    await writeFile(configPath, sentinel, "utf8");

    const result = await runCli(["init", "--config", configPath, "--force"], { cwd: work });

    expect(result.timedOut).toBe(false);
    expect(result.code).not.toBe(0);
    expect(await readFile(configPath, "utf8")).toBe(sentinel);
    expect(result.stdout + result.stderr).toMatch(/acl|private|protect|permission|force/i);
  });

  it("doctor validates config, probes backend info and redacts secrets", async () => {
    const root = await tempDir();
    const projectDir = await makeProjectDir(root);
    const mock = await startMockOpencode();
    try {
      const configPath = join(root, "gateway.config.json");
      await writeJson(configPath, validConfigObject({ projectDir, backendUrl: mock.url }));

      const result = await runCli(["doctor", "--config", configPath], {
        cwd: root,
        env: { OPENCODE_SERVER_PASSWORD: BACKEND_PASSWORD },
        timeoutMs: 15_000
      });

      expect(result.timedOut).toBe(false);
      expect(result.code).toBe(0);
      const output = result.stdout + result.stderr;
      expect(output).toContain(PROJECT_ID);
      expect(output).toContain(PROJECT_NAME);
      expect(output).toContain("2.6.7");
      expect(output).not.toContain(VALID_TOKEN);
      expect(output).not.toContain(BACKEND_PASSWORD);
      expect(output).not.toMatch(/opencode: installed/i);
      expect(mock.requests).toContain("GET /api/info");
    } finally {
      await mock.close();
    }
  });

  it("doctor reports invalid config with a non-zero exit code", async () => {
    const root = await tempDir();
    const configPath = join(root, "gateway.config.json");
    const projectDir = await makeProjectDir(root);
    await writeJson(configPath, {
      ...validConfigObject({ projectDir }),
      projects: []
    });

    const result = await runCli(["doctor", "--config", configPath], {
      cwd: root,
      env: { OPENCODE_SERVER_PASSWORD: BACKEND_PASSWORD },
      timeoutMs: 10_000
    });

    expect(result.timedOut).toBe(false);
    expect(result.code).not.toBe(0);
    expect(result.stdout + result.stderr).toMatch(/project|config|invalid/i);
  });

  it("rejects an unknown command instead of starting the server", async () => {
    const root = await tempDir();
    const port = await freePort();
    const result = await runCli(
      ["definitely-unknown-command", "--port", String(port), "--tunnel", "none"],
      { cwd: root, timeoutMs: 2_000 }
    );

    expect(result.timedOut).toBe(false);
    expect(result.code).not.toBe(0);
    expect(result.stdout + result.stderr).toMatch(/unknown|command/i);
  });

  it("returns unsupported migration guidance for legacy service commands", async () => {
    const root = await tempDir();
    for (const command of ["install-service", "uninstall-service", "service-status"]) {
      const result = await runCli([command], { cwd: root, timeoutMs: 5_000 });
      expect(result.timedOut, command).toBe(false);
      expect(result.code, command).not.toBe(0);
      expect(result.stdout + result.stderr, command).toMatch(/unsupported|migration|removed/i);
    }
  });

  it("does not expose the removed permission migration command or --apply option", async () => {
    const root = await tempDir();
    const help = await runCli(["help"], { cwd: root, timeoutMs: 5_000 });
    expect(help.timedOut).toBe(false);
    expect(help.code).toBe(0);
    expect(help.stdout + help.stderr).not.toMatch(/migrate-permissions|--apply/i);

    const removed = await runCli(["migrate-permissions", "--config", "missing.json"], {
      cwd: root,
      timeoutMs: 5_000
    });
    expect(removed.timedOut).toBe(false);
    expect(removed.code).not.toBe(0);
    expect(removed.stdout + removed.stderr).toMatch(/unknown command/i);
  });
});
