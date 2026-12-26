import { request as httpRequest } from "node:http";
import { createServer } from "node:net";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  BACKEND_PASSWORD,
  PROJECT_ID,
  PROJECT_NAME,
  VALID_TOKEN,
  connectMcp,
  freePort,
  initializeBody,
  makeProjectDir,
  makeTempDir,
  makeTestGatewayConfig,
  rawHttpRequest,
  startMockOpencode,
  startTestServer,
  type MockOpencode,
  type TestServer
} from "./helpers.js";

const tempDirs: string[] = [];

async function makeBase(): Promise<{
  root: string;
  projectDir: string;
  stateDir: string;
  port: number;
  mock: MockOpencode;
}> {
  const root = await makeTempDir("stage1-transport-");
  tempDirs.push(root);
  const projectDir = await makeProjectDir(root);
  const stateDir = join(root, "state");
  const port = await freePort();
  const mock = await startMockOpencode();
  return { root, projectDir, stateDir, port, mock };
}

async function startWith(
  base: Awaited<ReturnType<typeof makeBase>>,
  overrides: Partial<Parameters<typeof makeTestGatewayConfig>[0]> = {}
): Promise<TestServer> {
  const config = await makeTestGatewayConfig({
    port: base.port,
    projectDir: base.projectDir,
    stateDir: base.stateDir,
    backendUrl: base.mock.url,
    ...overrides
  });
  return await startTestServer(config);
}

afterAll(async () => {
  await Promise.all(tempDirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("stage 1 MCP transport and auth", () => {
  it("refuses to start when no MCP auth token is configured", async () => {
    const base = await makeBase();
    try {
      let started: TestServer | undefined;
      let failure: unknown;
      try {
        started = await startWith(base, { token: null });
      } catch (error) {
        failure = error;
      }
      if (started) await started.close();
      expect(started).toBeUndefined();
      expect(String(failure)).toMatch(/token|auth/i);
    } finally {
      await base.mock.close();
    }
  });

  it("rejects query and path tokens in normal Bearer mode", async () => {
    const base = await makeBase();
    const server = await startWith(base);
    try {
      const queryResponse = await rawHttpRequest(server.port, {
        method: "POST",
        path: `/mcp?token=${VALID_TOKEN}`,
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: initializeBody()
      });
      expect(queryResponse.status).toBe(401);

      const pathGet = await rawHttpRequest(server.port, {
        method: "GET",
        path: `/mcp/${VALID_TOKEN}`,
        headers: { accept: "application/json, text/event-stream" }
      });
      expect(pathGet.status).toBe(404);

      const pathPost = await rawHttpRequest(server.port, {
        method: "POST",
        path: `/mcp/${VALID_TOKEN}`,
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: initializeBody()
      });
      expect(pathPost.status).toBe(404);
    } finally {
      await server.close();
      await base.mock.close();
    }
  });

  it("protects every MCP HTTP method with Bearer authentication", async () => {
    const base = await makeBase();
    const server = await startWith(base);
    try {
      for (const method of ["POST", "GET", "DELETE"] as const) {
        const missing = await rawHttpRequest(server.port, {
          method,
          path: "/mcp",
          headers: method === "POST" ? { "content-type": "application/json" } : {},
          body: method === "POST" ? initializeBody() : undefined
        });
        expect(missing.status, `${method} without auth`).toBe(401);

        const wrong = await rawHttpRequest(server.port, {
          method,
          path: "/mcp",
          headers: {
            authorization: "Bearer definitely-wrong-token",
            ...(method === "POST" ? { "content-type": "application/json" } : {})
          },
          body: method === "POST" ? initializeBody() : undefined
        });
        expect(wrong.status, `${method} with wrong auth`).toBe(401);
      }

      const valid = await rawHttpRequest(server.port, {
        method: "POST",
        path: "/mcp",
        headers: {
          authorization: `Bearer ${VALID_TOKEN}`,
          "content-type": "application/json",
          accept: "application/json, text/event-stream"
        },
        body: initializeBody()
      });
      expect(valid.status).toBe(200);
    } finally {
      await server.close();
      await base.mock.close();
    }
  });

  it("publishes OAuth protected-resource metadata, challenges unauthenticated clients and never acts as an authorization server", async () => {
    const base = await makeBase();
    const resource = `http://127.0.0.1:${base.port}/mcp`;
    const config = await makeTestGatewayConfig({
      port: base.port,
      projectDir: base.projectDir,
      stateDir: base.stateDir,
      backendUrl: base.mock.url,
      token: null
    });
    config.auth = {
      mode: "oauth2",
      resource,
      authorizationServers: ["https://auth.example"],
      audience: resource,
      requiredScopes: ["gateway.use"],
      allowedSubjects: [{ issuer: "https://auth.example", subject: "owner-1" }]
    };
    const server = await startTestServer(config);
    try {
      const metadata = await rawHttpRequest(server.port, {
        path: "/.well-known/oauth-protected-resource"
      });
      expect(metadata.status).toBe(200);
      expect(JSON.parse(metadata.body)).toMatchObject({
        resource,
        authorization_servers: ["https://auth.example"],
        bearer_methods_supported: ["header"],
        scopes_supported: ["gateway.use"]
      });

      const authorizationServerMetadata = await rawHttpRequest(server.port, {
        path: "/.well-known/oauth-authorization-server"
      });
      expect(authorizationServerMetadata.status).toBe(404);

      const noToken = await rawHttpRequest(server.port, {
        method: "POST",
        path: "/mcp",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream"
        },
        body: initializeBody()
      });
      expect(noToken.status).toBe(401);
      const challenge = String(noToken.headers["www-authenticate"] ?? "");
      expect(challenge).toMatch(/^Bearer/i);
      expect(challenge).toContain("resource_metadata=");

      const malformed = await rawHttpRequest(server.port, {
        method: "POST",
        path: "/mcp",
        headers: {
          authorization: "Bearer not-a-jwt",
          "content-type": "application/json",
          accept: "application/json, text/event-stream"
        },
        body: initializeBody()
      });
      expect(malformed.status).toBe(401);

      const header = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url");
      const payload = Buffer.from(JSON.stringify({ sub: "fixture", aud: resource })).toString(
        "base64url"
      );
      const unsignedToken = `${header}.${payload}.`;
      const unsigned = await rawHttpRequest(server.port, {
        method: "POST",
        path: "/mcp",
        headers: {
          authorization: `Bearer ${unsignedToken}`,
          "content-type": "application/json",
          accept: "application/json, text/event-stream"
        },
        body: initializeBody()
      });
      expect(unsigned.status).toBe(401);
    } finally {
      await server.close();
      await base.mock.close();
    }
  });

  it("serves only minimal unauthenticated liveness on /health", async () => {
    const base = await makeBase();
    const server = await startWith(base);
    try {
      const response = await rawHttpRequest(server.port, { path: "/health" });
      expect(response.status).toBe(200);
      expect(JSON.parse(response.body)).toEqual({ ok: true });
    } finally {
      await server.close();
      await base.mock.close();
    }
  });

  it("keeps bridge_health free of secrets, raw paths and process internals", async () => {
    const base = await makeBase();
    const server = await startWith(base);
    try {
      const connection = await connectMcp(server.port, VALID_TOKEN);
      try {
        const result = await connection.client.callTool({ name: "bridge_health", arguments: {} });
        const serialized = JSON.stringify(result);
        expect(serialized).not.toContain(VALID_TOKEN);
        expect(serialized).not.toContain(BACKEND_PASSWORD);
        expect(serialized).not.toContain(base.projectDir);
        expect(serialized).not.toContain(base.mock.url);
        expect(serialized).not.toMatch(/allowedRoots|managedProcesses|tokenPreview|ChildProcess/i);
      } finally {
        await connection.close();
      }
    } finally {
      await server.close();
      await base.mock.close();
    }
  });

  it("uses stateless JSON Streamable HTTP without an MCP session id", async () => {
    const base = await makeBase();
    const server = await startWith(base);
    try {
      const response = await rawHttpRequest(server.port, {
        method: "POST",
        path: "/mcp",
        headers: {
          authorization: `Bearer ${VALID_TOKEN}`,
          "content-type": "application/json",
          accept: "application/json, text/event-stream"
        },
        body: initializeBody()
      });
      expect(response.status).toBe(200);
      expect(response.headers["mcp-session-id"]).toBeUndefined();
      expect(String(response.headers["content-type"])).toContain("application/json");
    } finally {
      await server.close();
      await base.mock.close();
    }
  });

  it("returns 405 with Allow: POST for GET and DELETE when authenticated", async () => {
    const base = await makeBase();
    const server = await startWith(base);
    try {
      for (const method of ["GET", "DELETE"] as const) {
        const response = await rawHttpRequest(server.port, {
          method,
          path: "/mcp",
          headers: {
            authorization: `Bearer ${VALID_TOKEN}`,
            accept: "application/json, text/event-stream"
          }
        });
        expect(response.status, method).toBe(405);
        expect(String(response.headers.allow ?? "").toUpperCase()).toContain("POST");
      }
    } finally {
      await server.close();
      await base.mock.close();
    }
  });

  it("exposes the approved session tools with read-only and write annotations", async () => {
    const base = await makeBase();
    const server = await startWith(base);
    try {
      const connection = await connectMcp(server.port, VALID_TOKEN);
      try {
        const listed = await connection.client.listTools();
        const names = listed.tools.map((tool) => tool.name).sort();
        expect(names).toEqual([
          "bridge_health",
          "list_projects",
          "opencode_abort",
          "opencode_capabilities",
          "opencode_create_session",
          "opencode_find_files",
          "opencode_get_diff",
          "opencode_get_messages",
          "opencode_get_session",
          "opencode_get_session_status",
          "opencode_list_forms",
          "opencode_list_permissions",
          "opencode_list_sessions",
          "opencode_read_file",
          "opencode_send_message",
          "opencode_set_agent",
          "opencode_set_model",
          "opencode_vcs_status"
        ]);
        const writeTools = new Set([
          "opencode_create_session",
          "opencode_send_message",
          "opencode_abort",
          "opencode_set_model",
          "opencode_set_agent"
        ]);
        for (const tool of listed.tools) {
          expect(tool.annotations?.readOnlyHint, tool.name).toBe(!writeTools.has(tool.name));
          expect("execution" in tool, tool.name).toBe(false);
        }
      } finally {
        await connection.close();
      }
    } finally {
      await server.close();
      await base.mock.close();
    }
  });

  it("enforces Host allowlist and accepts a JSON request up to the 256 KiB limit", async () => {
    const base = await makeBase();
    const server = await startWith(base);
    try {
      const badHost = await rawHttpRequest(server.port, {
        path: "/health",
        headers: { host: "evil.example" }
      });
      expect(badHost.status).toBe(403);

      const large = await rawHttpRequest(server.port, {
        method: "POST",
        path: "/mcp",
        headers: {
          authorization: `Bearer ${VALID_TOKEN}`,
          "content-type": "application/json",
          accept: "application/json, text/event-stream"
        },
        body: initializeBody(150 * 1024)
      });
      expect(large.status).toBe(200);

      const tooLarge = await rawHttpRequest(server.port, {
        method: "POST",
        path: "/mcp",
        headers: {
          authorization: `Bearer ${VALID_TOKEN}`,
          "content-type": "application/json",
          accept: "application/json, text/event-stream"
        },
        body: initializeBody(300 * 1024)
      });
      expect(tooLarge.status).toBe(413);
    } finally {
      await server.close();
      await base.mock.close();
    }
  });

  it("rejects untrusted Origin headers and accepts an allowed loopback Origin", async () => {
    const base = await makeBase();
    const server = await startWith(base);
    try {
      const evil = await rawHttpRequest(server.port, {
        method: "POST",
        path: "/mcp",
        headers: {
          authorization: `Bearer ${VALID_TOKEN}`,
          origin: "https://evil.example",
          "content-type": "application/json",
          accept: "application/json, text/event-stream"
        },
        body: initializeBody()
      });
      expect(evil.status).toBe(403);

      const allowed = await rawHttpRequest(server.port, {
        method: "POST",
        path: "/mcp",
        headers: {
          authorization: `Bearer ${VALID_TOKEN}`,
          origin: `http://127.0.0.1:${server.port}`,
          "content-type": "application/json",
          accept: "application/json, text/event-stream"
        },
        body: initializeBody()
      });
      expect(allowed.status).toBe(200);
    } finally {
      await server.close();
      await base.mock.close();
    }
  });

  it("rejects a JSON request body over the 256 KiB limit with 413", async () => {
    const base = await makeBase();
    const server = await startWith(base);
    try {
      const oversized = await rawHttpRequest(server.port, {
        method: "POST",
        path: "/mcp",
        headers: {
          authorization: `Bearer ${VALID_TOKEN}`,
          "content-type": "application/json",
          accept: "application/json, text/event-stream"
        },
        body: initializeBody(300 * 1024)
      });
      expect(oversized.status).toBe(413);
    } finally {
      await server.close();
      await base.mock.close();
    }
  });

  it("limits concurrent MCP requests to 16 with a deterministic 503", async () => {
    const base = await makeBase();
    const server = await startWith(base);
    const held: Array<{ destroy: () => void }> = [];
    try {
      for (let i = 0; i < 16; i += 1) {
        const body = initializeBody();
        const req = httpRequest({
          host: "127.0.0.1",
          port: server.port,
          path: "/mcp",
          method: "POST",
          agent: false,
          headers: {
            authorization: `Bearer ${VALID_TOKEN}`,
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            "content-length": String(Buffer.byteLength(body))
          }
        });
        req.on("error", () => undefined);
        held.push({ destroy: () => req.destroy() });
        await new Promise<void>((resolve, reject) => {
          req.once("error", reject);
          req.flushHeaders();
          req.write(body.slice(0, 8));
          setTimeout(resolve, 25);
        });
      }

      const seventeenth = await rawHttpRequest(server.port, {
        method: "POST",
        path: "/mcp",
        headers: {
          authorization: `Bearer ${VALID_TOKEN}`,
          "content-type": "application/json",
          accept: "application/json, text/event-stream"
        },
        body: initializeBody()
      });
      expect(seventeenth.status).toBe(503);
    } finally {
      for (const request of held) request.destroy();
      await server.close();
      await base.mock.close();
    }
  });

  it("rate limits authenticated MCP calls with a deterministic 429", async () => {
    const base = await makeBase();
    const server = await startWith(base);
    try {
      for (let i = 0; i < 20; i += 1) {
        const allowed = await rawHttpRequest(server.port, {
          method: "GET",
          path: "/mcp",
          headers: { authorization: `Bearer ${VALID_TOKEN}` }
        });
        expect(allowed.status, `request ${i + 1}`).toBe(405);
      }
      const limited = await rawHttpRequest(server.port, {
        method: "GET",
        path: "/mcp",
        headers: { authorization: `Bearer ${VALID_TOKEN}` }
      });
      expect(limited.status).toBe(429);
      expect(Number(limited.headers["retry-after"])).toBeGreaterThan(0);
      expect(limited.body).not.toContain(VALID_TOKEN);
    } finally {
      await server.close();
      await base.mock.close();
    }
  });

  it("does not add process signal listeners per HTTP server instance", async () => {
    const beforeSigint = process.listenerCount("SIGINT");
    const beforeSigterm = process.listenerCount("SIGTERM");
    const base = await makeBase();
    const server = await startWith(base);
    try {
      expect(process.listenerCount("SIGINT")).toBe(beforeSigint);
      expect(process.listenerCount("SIGTERM")).toBe(beforeSigterm);
    } finally {
      await server.close();
      await base.mock.close();
    }
  });

  it("rejects an occupied port instead of silently falling back", async () => {
    const base = await makeBase();
    const blocker = createServer();
    await new Promise<void>((resolve, reject) => {
      blocker.once("error", reject);
      blocker.listen(base.port, "127.0.0.1", () => resolve());
    });
    let started: TestServer | undefined;
    try {
      try {
        started = await startWith(base, { autoPort: true });
      } catch {
        // expected: no fallback port
      }
      if (started) await started.close();
      expect(started).toBeUndefined();
    } finally {
      await new Promise<void>((resolve) => blocker.close(() => resolve()));
      await base.mock.close();
    }
  });

  it("lists configured projects by stable ID and name", async () => {
    const base = await makeBase();
    const server = await startWith(base);
    try {
      const connection = await connectMcp(server.port, VALID_TOKEN);
      try {
        const result = await connection.client.callTool({ name: "list_projects", arguments: {} });
        const structured = result.structuredContent as {
          projects?: Array<{ id: string; name: string; available: boolean }>;
        };
        expect(structured.projects).toEqual([{ id: PROJECT_ID, name: PROJECT_NAME, available: true }]);
        expect(JSON.stringify(result)).not.toContain(VALID_TOKEN);
      } finally {
        await connection.close();
      }
    } finally {
      await server.close();
      await base.mock.close();
    }
  });
});
