import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod/v4";
import type { GatewayConfig } from "../config/gateway.js";
import { OpencodeClient, OpencodeClientError } from "../opencode/client.js";
import { ProjectRegistry } from "../security/projects.js";
import type { SessionAccessor } from "../sessions/accessor.js";
import { safeTool } from "./results.js";
import { omitExperimentalToolExecution } from "./sdk-compat.js";

export type RegisterContext = {
  config: GatewayConfig;
  registry: ProjectRegistry;
  sessions: SessionAccessor;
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

  server.registerTool(
    "opencode_list_sessions",
    {
      title: "List OpenCode sessions",
      description:
        "List native OpenCode sessions for one explicitly configured project. Results are scoped to the project's canonical location, filtered per entry, and paginated with bounded opaque cursors bound to projectId, limit and search.",
      inputSchema: {
        projectId: z.string().describe("Configured Gateway project ID"),
        limit: z.number().describe("Page size from 1 to 50 (default 20)").optional(),
        search: z.string().describe("Optional case-insensitive title search text").optional(),
        cursor: z.string().describe("Opaque next/previous cursor from a previous call").optional()
      },
      annotations: { readOnlyHint: true, openWorldHint: false }
    },
    async (args) => safeTool(async () => await ctx.sessions.listSessions(args))
  );

  server.registerTool(
    "opencode_get_session",
    {
      title: "Get OpenCode session",
      description:
        "Read one native OpenCode session by projectId and native sessionId. Rejects unknown, stale or foreign sessions, location mismatches, and moved sessions whose history provenance cannot be verified within the selected project.",
      inputSchema: {
        projectId: z.string().describe("Configured Gateway project ID"),
        sessionId: z.string().describe("Native OpenCode session ID (ses...)")
      },
      annotations: { readOnlyHint: true, openWorldHint: false }
    },
    async (args) => safeTool(async () => await ctx.sessions.getSession(args))
  );

  server.registerTool(
    "opencode_create_session",
    {
      title: "Create OpenCode session",
      description:
        "Create an idempotent native OpenCode session in one explicitly configured project. requestId is mandatory and maps deterministically to the native session ID; retrying the same request with an identical payload returns the same session, while an incompatible payload is rejected. No parentID/fork/delete is exposed.",
      inputSchema: {
        projectId: z.string().describe("Configured Gateway project ID"),
        title: z.string().describe("Session title (1-200 characters)"),
        requestId: z.string().describe("Stable client request ID required for idempotency")
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      }
    },
    async (args) => safeTool(async () => await ctx.sessions.createSession(args))
  );

  omitExperimentalToolExecution(server);
  return server;
}
