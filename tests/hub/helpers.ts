import type { Server as HttpServer } from "node:http";
import { join } from "node:path";
import { expect } from "vitest";
import type { AuthConfig } from "../../src/config/gateway.js";
import {
  validateHubConfigValue,
  type HubNodeConfig,
  type HubConfig
} from "../../src/hub/config.js";
import { startHubHttpServer } from "../../src/hub/http.js";
import { HubRuntime, type HubRuntimeOptions } from "../../src/hub/runtime.js";
import {
  DEFAULT_HUB_INSTRUCTIONS_PATH,
  loadInstructions
} from "../../src/mcp/instructions.js";
import { startHttpServer } from "../../src/server/http.js";
import { createTokenBucketRateLimiter } from "../../src/server/rate-limit.js";
import { ProjectRegistry } from "../../src/security/projects.js";
import {
  connectMcp,
  freePort,
  makeTestGatewayConfig,
  type TestServer
} from "../stage1/helpers.js";

export const HUB_TEST_TOKEN =
  "hub-test-token-0123456789abcdef0123456789abcdef0123456789";
export const NODE_A_TOKEN =
  "node-a-token-0123456789abcdef0123456789abcdef0123456789";
export const NODE_B_TOKEN =
  "node-b-token-0123456789abcdef0123456789abcdef0123456789";

export type HubProjectFixture = {
  projectId: string;
  name: string;
};

export function makeHubConfigObject(options: {
  nodes: Array<{
    nodeId: string;
    name: string;
    endpoint: string;
    token: string;
    projects: HubProjectFixture[];
  }>;
  port?: number;
  auth?: Record<string, unknown>;
  host?: string;
  allowedHosts?: string[];
  readOnly?: boolean;
}): Record<string, unknown> {
  return {
    mode: "hub",
    readOnly: options.readOnly ?? false,
    server: {
      host: options.host ?? "127.0.0.1",
      port: options.port ?? 8788,
      allowedHosts: options.allowedHosts ?? ["127.0.0.1", "localhost"]
    },
    auth: options.auth ?? { mode: "bearer", token: HUB_TEST_TOKEN },
    nodes: options.nodes
  };
}

export async function makeRuntimeHubConfig(options: {
  nodes: Array<{
    nodeId: string;
    name: string;
    endpoint: string;
    token: string;
    projects: HubProjectFixture[];
  }>;
  port?: number;
  auth?: Record<string, unknown>;
  instructionsText?: string;
  readOnly?: boolean;
}): Promise<HubConfig> {
  const port = options.port ?? (await freePort());
  const raw = makeHubConfigObject({ ...options, port });
  const validated = validateHubConfigValue(raw);
  const auth = validated.auth;
  const instructions = options.instructionsText
    ? {
        source: "override" as const,
        path: "fixture-instructions",
        text: options.instructionsText,
        bytes: Buffer.byteLength(options.instructionsText, "utf8")
      }
    : loadInstructions(undefined, undefined, DEFAULT_HUB_INSTRUCTIONS_PATH);
  return {
    mode: "hub",
    readOnly: validated.readOnly,
    server: {
      host: (raw.server as { host: string }).host,
      port,
      allowedHosts: (raw.server as { allowedHosts: string[] }).allowedHosts
    },
    auth: auth as AuthConfig,
    nodes: validated.nodes as HubNodeConfig[],
    instructions
  };
}

export type RunningHub = {
  runtime: HubRuntime;
  httpServer: HttpServer;
  port: number;
  close: () => Promise<void>;
};

export async function startHubForTest(
  config: HubConfig,
  options: HubRuntimeOptions & { rateLimiter?: import("../../src/server/rate-limit.js").RateLimiter } = {}
): Promise<RunningHub> {
  const { rateLimiter, ...runtimeOptions } = options;
  const runtime = new HubRuntime(config, runtimeOptions);
  const httpServer = await startHubHttpServer(runtime, {
    rateLimiter:
      rateLimiter ??
      createTokenBucketRateLimiter({ burst: 1000, requestsPerMinute: 60_000 })
  });
  const address = httpServer.address();
  const port = typeof address === "object" && address ? address.port : config.server.port;
  return {
    runtime,
    httpServer,
    port,
    close: async () => {
      runtime.close();
      httpServer.closeAllConnections?.();
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    }
  };
}

export type RunningNode = {
  gateway: TestServer;
  port: number;
  url: string;
  token: string;
  config: Awaited<ReturnType<typeof makeTestGatewayConfig>>;
};

export async function startNodeGatewayForTest(options: {
  root: string;
  backendUrl: string;
  token: string;
  projects: Array<{
    id: string;
    name: string;
    directory: string;
    allowAllSessions?: boolean;
    allowedSessionIds?: string[];
    readDenyPatterns?: string[];
  }>;
  port?: number;
}): Promise<RunningNode> {
  const port = options.port ?? (await freePort());
  const config = await makeTestGatewayConfig({
    port,
    projectDir: options.projects[0]!.directory,
    stateDir: join(options.root, `state-${port}`),
    backendUrl: options.backendUrl,
    token: options.token
  });
  config.projects = options.projects;
  // These real node fixtures focus on Hub routing; node rate limiting itself is
  // covered by standalone tests and fake-node busy tests. Keep the node fixture
  // from exhausting its 20-request burst while exercising all 18 hub tools.
  const runtime = {
    config,
    registry: new ProjectRegistry(config.projects),
    rateLimiter: createTokenBucketRateLimiter({
      burst: 1000,
      requestsPerMinute: 60_000
    })
  } as unknown as Parameters<typeof startHttpServer>[0];
  const httpServer = await startHttpServer(runtime);
  const address = httpServer.address();
  const actualPort =
    typeof address === "object" && address ? address.port : port;
  const gateway: TestServer = {
    httpServer,
    port: actualPort,
    close: async () => {
      httpServer.closeAllConnections?.();
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    }
  };
  return {
    gateway,
    port: actualPort,
    url: `http://127.0.0.1:${actualPort}/mcp`,
    token: options.token,
    config
  };
}

export async function connectHubMcp(
  port: number,
  token = HUB_TEST_TOKEN
): Promise<Awaited<ReturnType<typeof connectMcp>>> {
  return await connectMcp(port, token);
}

export type McpConnection = Awaited<ReturnType<typeof connectMcp>>;

export type ToolResultLike = {
  isError?: boolean;
  structuredContent?: unknown;
  content?: Array<{ type?: string; text?: string }>;
};

export type ToolOutcome = { result?: ToolResultLike; error?: unknown };

export async function callTool(
  connection: McpConnection,
  name: string,
  args: Record<string, unknown>
): Promise<ToolOutcome> {
  try {
    const result = (await connection.client.callTool({
      name,
      arguments: args
    })) as ToolResultLike;
    return { result };
  } catch (error) {
    return { error };
  }
}

export function expectSuccess(outcome: ToolOutcome): Record<string, any> {
  expect(outcome.error).toBeUndefined();
  expect(outcome.result?.isError).not.toBe(true);
  expect(outcome.result?.structuredContent).toBeTruthy();
  return outcome.result?.structuredContent as Record<string, any>;
}

export function expectToolError(
  outcome: ToolOutcome,
  allowedCodes: string | string[]
): Record<string, any> {
  const codes = Array.isArray(allowedCodes) ? allowedCodes : [allowedCodes];
  expect(outcome.error).toBeUndefined();
  expect(outcome.result?.isError).toBe(true);
  const structured = outcome.result?.structuredContent as
    | { ok?: boolean; error?: Record<string, any> }
    | undefined;
  expect(structured?.ok).toBe(false);
  expect(codes).toContain(structured?.error?.code);
  expect(typeof structured?.error?.message).toBe("string");
  expect((structured?.error?.message as string).length).toBeGreaterThan(0);
  return structured?.error ?? {};
}
