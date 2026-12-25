import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { GatewayConfig } from "../config/gateway.js";
import { OpencodeClient, OpencodeClientError } from "../opencode/client.js";
import { ProjectRegistry } from "../security/projects.js";
import { safeTool } from "./results.js";
import { omitExperimentalToolExecution } from "./sdk-compat.js";

export type RegisterContext = {
  config: GatewayConfig;
  registry: ProjectRegistry;
};

type BackendHealth = {
  available: boolean;
  compatible: boolean;
  version?: string;
  errorCode?: string;
};

async function probeBackendHealth(config: GatewayConfig): Promise<BackendHealth> {
  const client = new OpencodeClient({
    baseUrl: config.opencode.baseUrl,
    username: config.opencode.username,
    password: config.opencode.password
  });
  try {
    const info = await client.getInfo();
    return { available: true, compatible: true, version: info.version };
  } catch (error) {
    if (error instanceof OpencodeClientError) {
      if (error.code === "UNSUPPORTED") {
        return { available: true, compatible: false, errorCode: error.code };
      }
      return { available: false, compatible: false, errorCode: error.code };
    }
    return { available: false, compatible: false, errorCode: "UPSTREAM_UNAVAILABLE" };
  }
}

export function createBridgeMcpServer(ctx: RegisterContext): McpServer {
  const server = new McpServer(
    { name: "opencode-chatgpt-bridge", version: "0.1.0" },
    { instructions: ctx.config.instructions?.text ?? "" }
  );

  server.registerTool(
    "bridge_health",
    {
      title: "Bridge health",
      description:
        "Report safe local Gateway readiness, OpenCode v2 compatibility and available capabilities.",
      inputSchema: {},
      annotations: { readOnlyHint: true, openWorldHint: false }
    },
    async () =>
      safeTool(async () => {
        const backend = await probeBackendHealth(ctx.config);
        return {
          ok: true,
          gateway: { name: "opencode-mcp-gateway", version: "0.1.0" },
          authMode: ctx.config.auth?.mode ?? "bearer",
          backend,
          capabilities: [
            "project_registry",
            ...(backend.compatible ? ["opencode_v2_info"] : [])
          ],
          projectCount: ctx.registry.list().length
        };
      })
  );

  server.registerTool(
    "list_projects",
    {
      title: "List configured projects",
      description:
        "List the explicitly configured projects by stable projectId and name with current directory availability.",
      inputSchema: {},
      annotations: { readOnlyHint: true, openWorldHint: false }
    },
    async () =>
      safeTool(async () => ({
        projects: ctx.registry.list()
      }))
  );

  omitExperimentalToolExecution(server);
  return server;
}
