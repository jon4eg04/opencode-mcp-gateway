import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { initConfig } from "../src/config/bootstrap.js";

const tempDirs: string[] = [];

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "gateway-init-"));
  tempDirs.push(dir);
  return dir;
}

afterAll(async () => {
  await Promise.all(tempDirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("initConfig", () => {
  it("creates a neutral JSON config with a random token and placeholder project", async () => {
    const dir = await tempDir();
    const configPath = join(dir, "gateway.config.json");
    const result = await initConfig({ configPath });
    const parsed = JSON.parse(await readFile(configPath, "utf8")) as {
      auth?: { mode?: string; token?: string };
      projects?: Array<{ directory?: string }>;
    };

    expect(result.created).toBe(true);
    expect(parsed.auth?.mode).toBe("bearer");
    expect(parsed.auth?.token).toMatch(/^[0-9a-f]{64}$/);
    expect(parsed.projects).toHaveLength(1);
    expect(parsed.projects?.[0]?.directory).not.toBe(dir);
  });

  it("refuses to overwrite an existing config without force and leaves it intact", async () => {
    const dir = await tempDir();
    const configPath = join(dir, "gateway.config.json");
    await initConfig({ configPath });
    const before = await readFile(configPath, "utf8");
    await expect(initConfig({ configPath })).rejects.toThrow(/exists|force/i);
    expect(await readFile(configPath, "utf8")).toBe(before);
  });
});
