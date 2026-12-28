import { spawnSync } from "node:child_process";
import { mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { HubRuntimeOptions } from "../../src/hub/runtime.js";
import type { HubConfig } from "../../src/hub/config.js";
import {
  startSessionBackend,
  type SessionBackend,
  type SessionBackendOptions
} from "../helpers/opencode-v2-session-server.js";
import { makeProjectDir, makeTempDir } from "../stage1/helpers.js";
import {
  connectHubMcp,
  HUB_TEST_TOKEN,
  makeRuntimeHubConfig,
  NODE_A_TOKEN,
  NODE_B_TOKEN,
  startHubForTest,
  startNodeGatewayForTest,
  type McpConnection,
  type RunningHub,
  type RunningNode
} from "./helpers.js";

export const OVERLAP_SESSION_ID = "ses_overlap_shared";
export const OVERLAP_MESSAGE_ID = "msg_overlap_shared";
export const NODE_A_SESSION_SENTINEL = "NODE_A_SESSION_SENTINEL_ALPHA";
export const NODE_B_SESSION_SENTINEL = "NODE_B_SESSION_SENTINEL_BETA";
export const NODE_A_MESSAGE_SENTINEL = "NODE_A_MESSAGE_SENTINEL_ALPHA";
export const NODE_B_MESSAGE_SENTINEL = "NODE_B_MESSAGE_SENTINEL_BETA";
export const ALPHA_FILE_SENTINEL = "ALPHA_FILE_CONTENT_SENTINEL";
export const BETA_FILE_SENTINEL = "BETA_FILE_CONTENT_SENTINEL";

export type TwoNodeFixture = {
  root: string;
  projectA: string;
  projectB: string;
  extraProject: string;
  outsideDir: string;
  backends: [SessionBackend, SessionBackend];
  nodes: [RunningNode, RunningNode];
  hubConfig: HubConfig;
  hub: RunningHub;
  connection: McpConnection;
  close: () => Promise<void>;
};

function git(cwd: string, args: string[]): string {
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

async function seedProjectFiles(projectDir: string): Promise<void> {
  await mkdir(join(projectDir, "docs"), { recursive: true });
  await mkdir(join(projectDir, "src"), { recursive: true });
  await writeFile(join(projectDir, "docs", "readme.txt"), ALPHA_FILE_SENTINEL, "utf8");
  await writeFile(join(projectDir, "src", "beta-marker.txt"), BETA_FILE_SENTINEL, "utf8");
  await writeFile(join(projectDir, ".env"), "SECRET_SHOULD_NOT_BE_READ", "utf8");
  await writeFile(join(projectDir, "safe.txt"), "baseline\n", "utf8");
}

async function initGit(projectDir: string): Promise<void> {
  git(projectDir, ["init", "-q"]);
  git(projectDir, ["config", "user.email", "hub-fixture@example.invalid"]);
  git(projectDir, ["config", "user.name", "Hub Fixture"]);
  git(projectDir, ["add", "."]);
  git(projectDir, ["commit", "-q", "-m", "fixture baseline"]);
  await writeFile(join(projectDir, "safe.txt"), "modified after baseline\n", "utf8");
}

export async function createTwoNodeFixture(options: {
  backendA?: SessionBackendOptions;
  backendB?: SessionBackendOptions;
  hubOptions?: HubRuntimeOptions;
} = {}): Promise<TwoNodeFixture> {
  const root = await makeTempDir("hub-integration-");
  const projectA = await makeProjectDir(root, "project-alpha");
  const projectB = await makeProjectDir(root, "project-beta");
  const extraProject = await makeProjectDir(root, "extra-hidden");
  const outsideDir = await makeProjectDir(root, "outside");
  await seedProjectFiles(projectA);
  await seedProjectFiles(projectB);
  await seedProjectFiles(extraProject);
  await writeFile(join(outsideDir, "outside-secret.txt"), "OUTSIDE_SECRET", "utf8");
  await initGit(projectA);
  await symlink(
    outsideDir,
    join(projectA, "escape-link"),
    process.platform === "win32" ? "junction" : "dir"
  );

  const backendA = await startSessionBackend(options.backendA);
  const backendB = await startSessionBackend(options.backendB);

  backendA.seedSession({
    id: OVERLAP_SESSION_ID,
    directory: projectA,
    title: NODE_A_SESSION_SENTINEL,
    time: { created: 1_700_000_100_000, updated: 1_700_000_101_000 }
  });
  backendA.seedHistoryMessage(OVERLAP_SESSION_ID, {
    id: OVERLAP_MESSAGE_ID,
    type: "user",
    time: { created: 1_700_000_100_500 },
    text: NODE_A_MESSAGE_SENTINEL
  });
  backendB.seedSession({
    id: OVERLAP_SESSION_ID,
    directory: projectB,
    title: NODE_B_SESSION_SENTINEL,
    time: { created: 1_700_000_200_000, updated: 1_700_000_201_000 }
  });
  backendB.seedHistoryMessage(OVERLAP_SESSION_ID, {
    id: OVERLAP_MESSAGE_ID,
    type: "user",
    time: { created: 1_700_000_200_500 },
    text: NODE_B_MESSAGE_SENTINEL
  });

  const nodeA = await startNodeGatewayForTest({
    root,
    backendUrl: backendA.url,
    token: NODE_A_TOKEN,
    projects: [
      {
        id: "project-alpha",
        name: "Alpha Project",
        directory: projectA,
        allowAllSessions: true,
        readDenyPatterns: ["private/**"]
      },
      {
        id: "extra-hidden",
        name: "Hidden Extra",
        directory: extraProject
      }
    ]
  });
  const nodeB = await startNodeGatewayForTest({
    root,
    backendUrl: backendB.url,
    token: NODE_B_TOKEN,
    projects: [
      {
        id: "project-beta",
        name: "Beta Project",
        directory: projectB,
        allowAllSessions: true
      }
    ]
  });

  const hubConfig = await makeRuntimeHubConfig({
    nodes: [
      {
        nodeId: "node-alpha",
        name: "Alpha Host",
        endpoint: nodeA.url,
        token: NODE_A_TOKEN,
        projects: [{ projectId: "project-alpha", name: "Alpha Hub Project" }]
      },
      {
        nodeId: "node-beta",
        name: "Beta Host",
        endpoint: nodeB.url,
        token: NODE_B_TOKEN,
        projects: [{ projectId: "project-beta", name: "Beta Hub Project" }]
      }
    ]
  });
  const hub = await startHubForTest(hubConfig, options.hubOptions);
  const connection = await connectHubMcp(hub.port, HUB_TEST_TOKEN);

  let closed = false;
  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    await connection.close().catch(() => undefined);
    await hub.close().catch(() => undefined);
    await nodeA.gateway.close().catch(() => undefined);
    await nodeB.gateway.close().catch(() => undefined);
    await backendA.close().catch(() => undefined);
    await backendB.close().catch(() => undefined);
    await rm(root, { recursive: true, force: true }).catch(() => undefined);
  };

  return {
    root,
    projectA,
    projectB,
    extraProject,
    outsideDir,
    backends: [backendA, backendB],
    nodes: [nodeA, nodeB],
    hubConfig,
    hub,
    connection,
    close
  };
}
