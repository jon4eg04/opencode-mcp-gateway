import type { Server } from "node:http";
import type { RateLimiter } from "../server/rate-limit.js";
import { startMcpHttpServer } from "../server/mcp-http.js";
import type { HubRuntime } from "./runtime.js";

export async function startHubHttpServer(
  runtime: HubRuntime,
  options: { rateLimiter?: RateLimiter } = {}
): Promise<Server> {
  return await startMcpHttpServer({
    config: {
      server: {
        host: runtime.config.server.host,
        port: runtime.config.server.port,
        allowedHosts: runtime.config.server.allowedHosts
      },
      auth: runtime.config.auth,
      instructions: runtime.config.instructions
    },
    createMcpServer: () => runtime.createMcpServer(),
    rateLimiter: options.rateLimiter,
    onClose: () => runtime.close()
  });
}
