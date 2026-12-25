import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { GatewayConfig } from "../config/gateway.js";
import { ProjectRegistry } from "../security/projects.js";
import { safeTool } from "./results.js";
import { omitExperimentalToolExecution } from "./sdk-compat.js";

export type RegisterContext = {
  config: GatewayConfig;
  registry: ProjectRegistry;
};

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
        "Report safe local Gateway readiness and available capabilities. Backend OpenCode checks are not part of this stage.",
      inputSchema: {},
      annotations: { readOnlyHint: true, openWorldHint: false }
    },
    async () =>
      safeTool(async () => ({
        ok: true,
        gateway: { name: "opencode-mcp-gateway", version: "0.1.0" },
        authMode: ctx.config.auth?.mode ?? "bearer",
        backend: { verified: false },
        capabilities: ["project_registry"],
        projectCount: ctx.registry.list().length
      }))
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
