import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  BACKEND_PASSWORD,
  PROJECT_ID,
  VALID_TOKEN,
  connectMcp,
  freePort,
  makeProjectDir,
  makeTempDir,
  makeTestGatewayConfig,
  runCli,
  startTestServer,
  validConfigObject,
  writeJson
} from "../stage1/helpers.js";
import { loadFixture } from "../helpers/opencode-v2-mock.js";

const tempDirs: string[] = [];

afterAll(async () => {
  await Promise.all(tempDirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

async function startBackend(handler: (req: IncomingMessage, res: ServerResponse) => void): Promise<{
  url: string;
  close: () => Promise<void>;
}> {
  const server = createServer(handler);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return {
    url: `http://127.0.0.1:${port}`,
    close: async () => {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  };
}

describe("stage 2 backend info integration", () => {
  it("doctor rejects an unsupported OpenCode version without leaking credentials", async () => {
    const root = await makeTempDir("stage2-doctor-");
    tempDirs.push(root);
    const projectDir = await makeProjectDir(root);
    const info = loadFixture<Record<string, unknown>>("responses/server-info.json");
    const backend = await startBackend((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ...info, version: "1.0.0" }));
    });
    try {
      const configPath = join(root, "gateway.config.json");
      await writeJson(
        configPath,
        validConfigObject({ projectDir, backendUrl: backend.url, token: VALID_TOKEN })
      );
      const result = await runCli(["doctor", "--config", configPath], {
        cwd: root,
        env: { OPENCODE_SERVER_PASSWORD: BACKEND_PASSWORD },
        timeoutMs: 15_000
      });
      expect(result.timedOut).toBe(false);
      expect(result.code).not.toBe(0);
      const output = result.stdout + result.stderr;
      expect(output).toMatch(/unsupported|version|2\.6\.7/i);
      expect(output).not.toContain(BACKEND_PASSWORD);
      expect(output).not.toContain(VALID_TOKEN);
    } finally {
      await backend.close();
    }
  });

  it("bridge_health verifies the backend version through the client and reports unavailability safely", async () => {
    const root = await makeTempDir("stage2-health-");
    tempDirs.push(root);
    const projectDir = await makeProjectDir(root);
    const info = loadFixture<Record<string, unknown>>("responses/server-info.json");
    let available = false;
    const backend = await startBackend((_req, res) => {
      if (!available) {
        res.writeHead(503, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "SENTINEL_BACKEND_SECRET" }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(info));
    });
    try {
      const port = await freePort();
      const config = await makeTestGatewayConfig({
        port,
        projectDir,
        stateDir: join(root, "state"),
        backendUrl: backend.url
      });
      const gateway = await startTestServer(config);
      const connection = await connectMcp(gateway.port, VALID_TOKEN);
      try {
        const unavailable = await connection.client.callTool({
          name: "bridge_health",
          arguments: {}
        });
        const unavailableStructured = unavailable.structuredContent as {
          ok?: boolean;
          backend?: Record<string, unknown>;
          capabilities?: unknown[];
        };
        expect(unavailable.isError).not.toBe(true);
        expect(unavailableStructured.ok).toBe(true);
        expect(unavailableStructured.backend).toMatchObject({
          available: false,
          compatible: false,
          errorCode: "UPSTREAM_UNAVAILABLE"
        });
        const unavailableText = JSON.stringify(unavailable);
        expect(unavailableText).not.toContain("SENTINEL_BACKEND_SECRET");
        expect(unavailableText).not.toContain(BACKEND_PASSWORD);
        expect(unavailableText).not.toContain(backend.url);
        expect(unavailableText).not.toContain(projectDir);

        available = true;
        const recovered = await connection.client.callTool({
          name: "bridge_health",
          arguments: {}
        });
        const recoveredStructured = recovered.structuredContent as {
          ok?: boolean;
          backend?: Record<string, unknown>;
        };
        expect(recovered.isError).not.toBe(true);
        expect(recoveredStructured.backend).toMatchObject({
          available: true,
          compatible: true,
          version: "2.6.7"
        });
        expect(JSON.stringify(recovered)).not.toContain(BACKEND_PASSWORD);
        expect(JSON.stringify(recovered)).not.toContain(backend.url);
      } finally {
        await connection.close();
        await gateway.close();
      }
    } finally {
      await backend.close();
    }
  });

  it("bridge_health reports an unsupported backend version without crashing", async () => {
    const root = await makeTempDir("stage2-health-unsupported-");
    tempDirs.push(root);
    const projectDir = await makeProjectDir(root);
    const info = loadFixture<Record<string, unknown>>("responses/server-info.json");
    const backend = await startBackend((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ...info, version: "2.7.0" }));
    });
    try {
      const port = await freePort();
      const config = await makeTestGatewayConfig({
        port,
        projectDir,
        stateDir: join(root, "state"),
        backendUrl: backend.url
      });
      const gateway = await startTestServer(config);
      const connection = await connectMcp(gateway.port, VALID_TOKEN);
      try {
        const result = await connection.client.callTool({
          name: "bridge_health",
          arguments: {}
        });
        expect(result.isError).not.toBe(true);
        expect(result.structuredContent).toMatchObject({
          ok: true,
          backend: {
            available: true,
            compatible: false,
            errorCode: "UNSUPPORTED"
          }
        });
        expect(JSON.stringify(result)).not.toContain("2.7.0");
      } finally {
        await connection.close();
        await gateway.close();
      }
    } finally {
      await backend.close();
    }
  });
});
