import { existsSync } from "node:fs";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../../src/config/env.js";
import {
  BACKEND_PASSWORD,
  VALID_TOKEN,
  connectMcp,
  defaultInstructionsPath,
  freePort,
  makeProjectDir,
  makeTempDir,
  makeTestGatewayConfig,
  startMockOpencode,
  startTestServer,
  validConfigObject,
  writeJson
} from "./helpers.js";

const tempDirs: string[] = [];

async function tempDir(): Promise<string> {
  const dir = await makeTempDir("stage1-instructions-");
  tempDirs.push(dir);
  return dir;
}

beforeEach(() => {
  vi.stubEnv("OPENCODE_SERVER_PASSWORD", BACKEND_PASSWORD);
});

afterEach(() => {
  vi.unstubAllEnvs();
});

afterAll(async () => {
  await Promise.all(tempDirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("stage 1 Server Instructions", () => {
  it("ships MCP-INSTRUCTIONS.md, passes it in initialize and keeps critical rules in the first 512 characters", async () => {
    const defaultPath = defaultInstructionsPath();
    expect(existsSync(defaultPath)).toBe(true);
    if (!existsSync(defaultPath)) return;
    const defaultText = await readFile(defaultPath, "utf8");

    const critical = defaultText.replace(/\s+/g, " ").trim().slice(0, 512);
    expect(critical).toMatch(/project/i);
    expect(critical).toMatch(/session/i);
    expect(critical).toMatch(/busy|duplicate|resend|interfere/i);
    expect(critical).toMatch(/async|poll|status/i);
    expect(critical).toMatch(/diff|result/i);

    const root = await tempDir();
    const projectDir = await makeProjectDir(root);
    const mock = await startMockOpencode();
    const server = await startTestServer(
      await makeTestGatewayConfig({
        port: await freePort(),
        projectDir,
        stateDir: join(root, "state"),
        backendUrl: mock.url
      })
    );
    try {
      const connection = await connectMcp(server.port, VALID_TOKEN);
      try {
        expect(connection.client.getInstructions()).toBe(defaultText);
      } finally {
        await connection.close();
      }
    } finally {
      await server.close();
      await mock.close();
    }
  });

  it("loads an operator override from config and reflects it in a new MCP connection after restart", async () => {
    const root = await tempDir();
    const projectDir = await makeProjectDir(root);
    const instructionsPath = join(root, "custom-instructions.md");
    await writeFile(instructionsPath, "CUSTOM_INSTRUCTIONS_ALPHA\n", "utf8");
    const mock = await startMockOpencode();
    try {
      const first = await startTestServer(
        await makeTestGatewayConfig({
          port: await freePort(),
          projectDir,
          stateDir: join(root, "state-1"),
          backendUrl: mock.url,
          instructionsFile: instructionsPath
        })
      );
      try {
        const connection = await connectMcp(first.port, VALID_TOKEN);
        try {
          expect(connection.client.getInstructions()).toContain("CUSTOM_INSTRUCTIONS_ALPHA");
        } finally {
          await connection.close();
        }
      } finally {
        await first.close();
      }

      await writeFile(instructionsPath, "CUSTOM_INSTRUCTIONS_BETA\n", "utf8");
      const second = await startTestServer(
        await makeTestGatewayConfig({
          port: await freePort(),
          projectDir,
          stateDir: join(root, "state-2"),
          backendUrl: mock.url,
          instructionsFile: instructionsPath
        })
      );
      try {
        const connection = await connectMcp(second.port, VALID_TOKEN);
        try {
          expect(connection.client.getInstructions()).toContain("CUSTOM_INSTRUCTIONS_BETA");
        } finally {
          await connection.close();
        }
      } finally {
        await second.close();
      }
    } finally {
      await mock.close();
    }
  });

  it("rejects a configured override that is missing or exceeds the size limit", async () => {
    const root = await tempDir();
    const projectDir = await makeProjectDir(root);

    const missingPath = join(root, "missing-instructions.md");
    const missingConfig = join(root, "missing-config.json");
    await writeJson(
      missingConfig,
      validConfigObject({ projectDir, instructionsFile: missingPath })
    );
    expect(() => loadConfig(["--config", missingConfig])).toThrow(/instruction/i);

    const oversizedPath = join(root, "oversized-instructions.md");
    await writeFile(oversizedPath, "x".repeat(16 * 1024 + 1), "utf8");
    const oversizedConfig = join(root, "oversized-config.json");
    await writeJson(
      oversizedConfig,
      validConfigObject({ projectDir, instructionsFile: oversizedPath })
    );
    expect(() => loadConfig(["--config", oversizedConfig])).toThrow(/instruction|size|limit|large/i);
  });
});
