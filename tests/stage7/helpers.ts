import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { expect } from "vitest";
import {
  VALID_TOKEN,
  connectMcp,
  freePort,
  makeProjectDir,
  makeTempDir,
  makeTestGatewayConfig,
  startTestServer,
  type TestServer
} from "../stage1/helpers.js";
import {
  startSessionBackend,
  type SessionBackend
} from "../helpers/opencode-v2-session-server.js";

export type McpConnection = Awaited<ReturnType<typeof connectMcp>>;
export type ToolOutcome = { result?: any; error?: unknown };
export type Stage7Fixture = {
  root: string;
  projectA: string;
  projectB: string;
  backend: SessionBackend;
  gateway: TestServer;
  connection: McpConnection;
};

export async function startStage7Fixture(options: {
  behavior?: NonNullable<Parameters<typeof startSessionBackend>[0]>["behavior"];
  readDenyPatterns?: string[];
  setup?: (context: {
    root: string;
    projectA: string;
    projectB: string;
  }) => Promise<void>;
} = {}): Promise<Stage7Fixture> {
  const root = await makeTempDir("stage7-");
  const projectA = await makeProjectDir(root, "project-a");
  const projectB = await makeProjectDir(root, "project-b");
  await options.setup?.({ root, projectA, projectB });
  const backend = await startSessionBackend({ behavior: options.behavior });
  const port = await freePort();
  const config = await makeTestGatewayConfig({
    port,
    projectDir: projectA,
    stateDir: join(root, "state"),
    backendUrl: backend.url
  });
  config.projects = [
    {
      id: "project-a",
      name: "Project A",
      directory: projectA,
      ...(options.readDenyPatterns ? { readDenyPatterns: options.readDenyPatterns } : {})
    },
    {
      id: "project-b",
      name: "Project B",
      directory: projectB,
      ...(options.readDenyPatterns ? { readDenyPatterns: options.readDenyPatterns } : {})
    }
  ];
  const gateway = await startTestServer(config);
  const connection = await connectMcp(gateway.port, VALID_TOKEN);
  return { root, projectA, projectB, backend, gateway, connection };
}

export async function cleanupStage7Fixture(fixture: Stage7Fixture): Promise<void> {
  await fixture.connection.close().catch(() => undefined);
  await fixture.gateway.close().catch(() => undefined);
  await fixture.backend.close().catch(() => undefined);
  await rm(fixture.root, { recursive: true, force: true }).catch(() => undefined);
}

export async function callTool(
  connection: McpConnection,
  name: string,
  args: Record<string, unknown>
): Promise<ToolOutcome> {
  try {
    const result = await connection.client.callTool({ name, arguments: args });
    return { result };
  } catch (error) {
    return { error };
  }
}
export function expectSuccess(outcome: ToolOutcome): Record<string, any> {
  expect(outcome.error).toBeUndefined();
  expect(outcome.result?.isError).not.toBe(true);
  return outcome.result?.structuredContent as Record<string, any>;
}
export function expectToolError(outcome: ToolOutcome, code: string): Record<string, any> {
  expect(outcome.error).toBeUndefined();
  expect(outcome.result?.isError).toBe(true);
  const error = outcome.result?.structuredContent?.error;
  expect(error?.code).toBe(code);
  return error;
}
export function git(cwd: string, args: string[]): string {
  const result = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    windowsHide: true
  });
  if (result.status !== 0) {
    throw new Error(`git ${args[0]} failed: ${result.stderr}`);
  }
  return result.stdout;
}
export function initRepo(
  directory: string,
  files: Record<string, string>
): void {
  git(directory, ["init", "-q"]);
  git(directory, ["config", "user.email", "stage7-fixture@example.invalid"]);
  git(directory, ["config", "user.name", "Stage7 Fixture"]);
  for (const [name, content] of Object.entries(files)) {
    const file = join(directory, name);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content, "utf8");
  }
  git(directory, ["add", "."]);
  git(directory, ["commit", "-q", "-m", "fixture baseline"]);
}
