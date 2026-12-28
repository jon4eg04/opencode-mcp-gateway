import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  VALID_TOKEN,
  connectMcp,
  freePort,
  makeProjectDir,
  makeTempDir,
  makeTestGatewayConfig,
  startMockOpencode,
  startTestServer,
  repoRoot
} from "./helpers.js";

type ToolDescriptor = {
  name: string;
  title?: string;
  description?: string;
  inputSchema: unknown;
  annotations?: unknown;
};

const expected = JSON.parse(
  readFileSync(join(repoRoot, "tests", "fixtures", "mcp-tools-contract.json"), "utf8")
) as { tools: ToolDescriptor[] };

describe("MCP tool catalog contract", () => {
  it("keeps standalone tools/list names, titles, descriptions, schemas and annotations stable", async () => {
    const root = await makeTempDir("stage1-tools-contract-");
    const mock = await startMockOpencode();
    try {
      const projectDir = await makeProjectDir(root);
      const port = await freePort();
      const config = await makeTestGatewayConfig({
        port,
        projectDir,
        stateDir: join(root, "state"),
        backendUrl: mock.url
      });
      const gateway = await startTestServer(config);
      const connection = await connectMcp(gateway.port, VALID_TOKEN);
      try {
        const listed = await connection.client.listTools();
        const actual = listed.tools.map((tool) => ({
          name: tool.name,
          title: tool.title,
          description: tool.description,
          inputSchema: tool.inputSchema,
          annotations: tool.annotations
        }));
        expect(actual).toEqual(expected.tools);
        const names = actual.map((tool) => tool.name).sort();
        expect(names).toHaveLength(18);
        expect(new Set(names).size).toBe(18);
        for (const tool of actual) {
          expect("execution" in tool).toBe(false);
        }
      } finally {
        await connection.close();
        await gateway.close();
      }
    } finally {
      await mock.close();
    }
  });
});
