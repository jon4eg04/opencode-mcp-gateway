import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

/**
 * MCP SDK 1.29's registerTool() always attaches experimental task execution
 * metadata (taskSupport: "forbidden"). The target ChatGPT connector does not
 * use task-augmented execution and is stricter about tool descriptors, so this
 * isolated compatibility shim clears only that field. The transport contract
 * test asserts tools/list has no `execution` property; remove this shim when
 * the SDK exposes a public way to omit it.
 */
export function omitExperimentalToolExecution(server: McpServer): void {
  const registeredTools = (
    server as unknown as {
      _registeredTools?: Record<string, { execution?: unknown }>;
    }
  )._registeredTools;
  if (!registeredTools) return;
  for (const tool of Object.values(registeredTools)) {
    tool.execution = undefined;
  }
}
