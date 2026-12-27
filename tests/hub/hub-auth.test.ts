import { createServer } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { listenOnFreeTestPort } from "../helpers/test-port.js";
import {
  freePort,
  initializeBody,
  rawHttpRequest
} from "../stage1/helpers.js";
import {
  HUB_TEST_TOKEN,
  NODE_A_TOKEN,
  makeRuntimeHubConfig,
  startHubForTest
} from "./helpers.js";
import { startFakeNode } from "./fake-node.js";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

describe("Hub OAuth resource-server boundary", () => {
  it("publishes both metadata paths, enforces bearer/OAuth failures and never forwards client tokens to nodes", async () => {
    const { publicKey, privateKey } = await generateKeyPair("ES256");
    const jwk = await exportJWK(publicKey);
    const jwksServer = createServer((req, res) => {
      if (req.url === "/jwks.json") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            keys: [{ ...jwk, kid: "fixture-key", alg: "ES256", use: "sig" }]
          })
        );
        return;
      }
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "not_found" }));
    });
    const jwksPort = await listenOnFreeTestPort(jwksServer);
    cleanups.push(
      async () =>
        await new Promise<void>((resolve) => {
          jwksServer.closeAllConnections?.();
          jwksServer.close(() => resolve());
        })
    );
    const jwksUri = `http://127.0.0.1:${jwksPort}/jwks.json`;

    const fakeNode = await startFakeNode({ token: NODE_A_TOKEN });
    cleanups.push(() => fakeNode.close());
    const hubPort = await freePort();
    const resource = `http://127.0.0.1:${hubPort}/mcp`;
    const config = await makeRuntimeHubConfig({
      port: hubPort,
      auth: {
        mode: "oauth2",
        resource,
        authorizationServers: ["https://auth.example"],
        audience: resource,
        requiredScopes: ["gateway.use"],
        allowedSubjects: [
          { issuer: "https://auth.example", subject: "owner-1" }
        ],
        jwksUri
      },
      nodes: [
        {
          nodeId: "node-a",
          name: "Node A",
          endpoint: fakeNode.url,
          token: NODE_A_TOKEN,
          projects: [{ projectId: "project-alpha", name: "Alpha" }]
        }
      ]
    });
    const hub = await startHubForTest(config);
    cleanups.push(() => hub.close());

    const signToken = async (options: {
      subject?: string;
      issuer?: string;
      audience?: string;
      scope?: string;
      expiresInSeconds?: number;
    } = {}): Promise<string> => {
      const now = Math.floor(Date.now() / 1000);
      return await new SignJWT({ scope: options.scope ?? "gateway.use" })
        .setProtectedHeader({ alg: "ES256", kid: "fixture-key", typ: "JWT" })
        .setIssuer(options.issuer ?? "https://auth.example")
        .setAudience(options.audience ?? resource)
        .setSubject(options.subject ?? "owner-1")
        .setIssuedAt(now)
        .setExpirationTime(now + (options.expiresInSeconds ?? 300))
        .sign(privateKey);
    };

    for (const path of [
      "/.well-known/oauth-protected-resource",
      "/.well-known/oauth-protected-resource/mcp"
    ]) {
      const metadata = await rawHttpRequest(hub.port, { path });
      expect(metadata.status, path).toBe(200);
      expect(JSON.parse(metadata.body)).toEqual({
        resource,
        authorization_servers: ["https://auth.example"],
        bearer_methods_supported: ["header"],
        scopes_supported: ["gateway.use"]
      });
    }
    const authServerMetadata = await rawHttpRequest(hub.port, {
      path: "/.well-known/oauth-authorization-server"
    });
    expect(authServerMetadata.status).toBe(404);

    const callRaw = async (body: string, token?: string) =>
      await rawHttpRequest(hub.port, {
        method: "POST",
        path: "/mcp",
        headers: {
          ...(token ? { authorization: `Bearer ${token}` } : {}),
          "content-type": "application/json",
          accept: "application/json, text/event-stream"
        },
        body
      });

    const noToken = await callRaw(initializeBody());
    expect(noToken.status).toBe(401);
    expect(String(noToken.headers["www-authenticate"])).toContain(
      `resource_metadata="${resource.replace(/\/mcp$/, "/.well-known/oauth-protected-resource")}"`
    );
    for (const badToken of [NODE_A_TOKEN, "not-a-jwt", "a.b.c"]) {
      const bad = await callRaw(initializeBody(), badToken);
      expect(bad.status, badToken).toBe(401);
    }
    const header = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url");
    const payload = Buffer.from(
      JSON.stringify({ sub: "owner-1", aud: resource, iss: "https://auth.example" })
    ).toString("base64url");
    expect((await callRaw(initializeBody(), `${header}.${payload}.`)).status).toBe(
      401
    );
    expect(
      (await callRaw(initializeBody(), await signToken({ audience: "https://wrong.example/mcp" })))
        .status
    ).toBe(401);
    expect(
      (await callRaw(initializeBody(), await signToken({ issuer: "https://wrong.example" })))
        .status
    ).toBe(401);
    expect(
      (await callRaw(initializeBody(), await signToken({ subject: "other-owner" }))).status
    ).toBe(401);
    const missingScope = await callRaw(
      initializeBody(),
      await signToken({ scope: "other.scope" })
    );
    expect(missingScope.status).toBe(403);
    expect(String(missingScope.headers["www-authenticate"])).toContain(
      "insufficient_scope"
    );

    const validToken = await signToken();
    const initialized = await callRaw(initializeBody(), validToken);
    expect(initialized.status).toBe(200);
    const initializeJson = JSON.parse(initialized.body) as {
      result: { instructions: string };
    };
    expect(initializeJson.result.instructions).toMatch(/multi-node MCP Hub/i);

    const beforeNodeRequests = fakeNode.requests.length;
    const toolResponse = await callRaw(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 22,
        method: "tools/call",
        params: { name: "list_projects", arguments: {} }
      }),
      validToken
    );
    expect(toolResponse.status).toBe(200);
    const toolJson = JSON.parse(toolResponse.body) as {
      result: {
        structuredContent: {
          projects: Array<{ id: string; available: boolean; status: string }>;
        };
      };
    };
    expect(toolJson.result.structuredContent.projects).toEqual([
      expect.objectContaining({
        id: "project-alpha",
        available: false,
        status: "limited"
      })
    ]);
    const nodeRequests = fakeNode.requests.slice(beforeNodeRequests);
    expect(nodeRequests.length).toBeGreaterThan(0);
    for (const request of nodeRequests) {
      expect(request.authorization).toBe(`Bearer ${NODE_A_TOKEN}`);
      expect(request.authorization).not.toContain(validToken);
      expect(JSON.stringify(request.headers)).not.toContain(validToken);
    }
    expect(JSON.stringify(toolJson)).not.toContain(validToken);
    expect(JSON.stringify(toolJson)).not.toContain(HUB_TEST_TOKEN);
  });
});
