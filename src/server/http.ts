import type { Server } from "node:http";
import type { GatewayConfig } from "../config/gateway.js";
import { createBridgeMcpServer } from "../mcp/tools.js";
import { ProjectRegistry } from "../security/projects.js";
import { OpencodeClient } from "../opencode/client.js";
import { SessionAccessor } from "../sessions/accessor.js";
import type { RateLimiter } from "./rate-limit.js";
import { startMcpHttpServer } from "./mcp-http.js";

export type BridgeRuntime = {
  config: GatewayConfig;
  registry: ProjectRegistry;
  rateLimiter?: RateLimiter;
  sessionAccessor?: SessionAccessor;
};

export function createRuntime(config: GatewayConfig): BridgeRuntime {
  return { config, registry: new ProjectRegistry(config.projects) };
}

function allowedHostsFor(config: GatewayConfig): string[] {
  const legacy = config as unknown as { allowedHosts?: string[] };
  return config.server?.allowedHosts ?? legacy.allowedHosts ?? ["127.0.0.1", "localhost"];
}

function serverHostFor(config: GatewayConfig): string {
  const legacy = config as unknown as { host?: string };
  return config.server?.host ?? legacy.host ?? "127.0.0.1";
}

function serverPortFor(config: GatewayConfig): number {
  const legacy = config as unknown as { port?: number };
  return config.server?.port ?? legacy.port ?? 8787;
}

export async function startHttpServer(runtime: BridgeRuntime): Promise<Server> {
  const config = runtime.config;
  const registry =
    runtime.registry instanceof ProjectRegistry
      ? runtime.registry
      : new ProjectRegistry(config.projects ?? []);
  const client = new OpencodeClient({
    baseUrl: config.opencode.baseUrl,
    username: config.opencode.username,
    password: config.opencode.password
  });
  const redactionSecrets = [
    config.opencode.password,
    ...(config.auth.mode !== "oauth2" && typeof config.auth.token === "string"
      ? [config.auth.token]
      : [])
  ].filter((value): value is string => typeof value === "string" && value.length > 0);
  const sessions =
    runtime.sessionAccessor ??
    new SessionAccessor(client, registry, undefined, { redactionSecrets });
  const context = { config, registry, sessions };

  return await startMcpHttpServer({
    config: {
      server: {
        host: serverHostFor(config),
        port: serverPortFor(config),
        allowedHosts: allowedHostsFor(config)
      },
      auth: config.auth,
      instructions: config.instructions
    },
    createMcpServer: () => createBridgeMcpServer(context),
    rateLimiter: runtime.rateLimiter
  });
}
