import { createServer } from "node:http";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { exportJWK, generateKeyPair, SignJWT, type JWK } from "jose";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  VALID_TOKEN,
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

const ISSUER = "https://auth.example";
const OWNER_SUBJECT = "owner-1";
const REQUIRED_SCOPE = "gateway.use";

let root = "";
let projectDir = "";
let gatewayPort = 0;
let resource = "";
let jwksUrl = "";
let backend: MockOpencode;
let gateway: TestServer;
let jwksServer: ReturnType<typeof createServer>;
const jwksCacheBuster = Date.now();
let activeJwks: JWK[] = [];
let initialPublicJwk: JWK;
let rotatedPublicJwk: JWK;
let privateKey: CryptoKey;
let rotatedPrivateKey: CryptoKey;
let wrongPrivateKey: CryptoKey;

async function signToken(options: {
  subject?: string;
  issuer?: string;
  audience?: string;
  expiresInSeconds?: number;
  scope?: string;
  key?: CryptoKey;
  kid?: string;
} = {}): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  return await new SignJWT({ scope: options.scope ?? REQUIRED_SCOPE })
    .setProtectedHeader({ alg: "ES256", kid: options.kid ?? "fixture-key", typ: "JWT" })
    .setIssuer(options.issuer ?? ISSUER)
    .setAudience(options.audience ?? resource)
    .setSubject(options.subject ?? OWNER_SUBJECT)
    .setIssuedAt(now)
    .setExpirationTime(now + (options.expiresInSeconds ?? 300))
    .sign(options.key ?? privateKey);
}

async function startMetadataServer(
  handler: (pathname: string) => { status: number; body: unknown } | undefined
): Promise<{ issuerRoot: string; close: () => Promise<void> }> {
  const server = createServer((req, res) => {
    const pathname = (req.url ?? "/").split("?")[0] ?? "/";
    const result = handler(pathname);
    if (!result) {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "not_found" }));
      return;
    }
    res.writeHead(result.status, { "content-type": "application/json" });
    res.end(JSON.stringify(result.body));
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return {
    issuerRoot: `http://127.0.0.1:${port}`,
    close: async () => {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  };
}

async function startGatewayWithAuth(auth: {
  authorizationServers: string[];
  allowedSubjects: Array<{ issuer: string; subject: string }>;
  jwksUri?: string;
  requiredScopes?: string[];
}): Promise<{ server: TestServer; resource: string }> {
  const port = await freePort();
  const resourceUrl = `http://127.0.0.1:${port}/mcp`;
  const config = await makeTestGatewayConfig({
    port,
    projectDir,
    stateDir: join(root, `state-${port}`),
    backendUrl: backend.url,
    token: null
  });
  config.auth = {
    mode: "oauth2",
    resource: resourceUrl,
    audience: resourceUrl,
    requiredScopes: auth.requiredScopes ?? [REQUIRED_SCOPE],
    authorizationServers: auth.authorizationServers,
    allowedSubjects: auth.allowedSubjects,
    ...(auth.jwksUri ? { jwksUri: auth.jwksUri } : {})
  };
  const server = await startTestServer(config);
  return { server, resource: resourceUrl };
}

async function callMcp(token: string): Promise<Awaited<ReturnType<typeof rawHttpRequest>>> {
  return await rawHttpRequest(gateway.port, {
    method: "POST",
    path: "/mcp",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream"
    },
    body: initializeBody()
  });
}

beforeAll(async () => {
  root = await makeTempDir("stage1-oauth-");
  projectDir = await makeProjectDir(root);
  const keys = await generateKeyPair("ES256", { extractable: true });
  privateKey = keys.privateKey;
  const rotatedKeys = await generateKeyPair("ES256", { extractable: true });
  rotatedPrivateKey = rotatedKeys.privateKey;
  wrongPrivateKey = (await generateKeyPair("ES256", { extractable: true })).privateKey;
  const publicJwk: JWK = await exportJWK(keys.publicKey);
  publicJwk.kid = "fixture-key";
  publicJwk.alg = "ES256";
  publicJwk.use = "sig";
  initialPublicJwk = publicJwk;
  const rotatedJwk: JWK = await exportJWK(rotatedKeys.publicKey);
  rotatedJwk.kid = "rotated-key";
  rotatedJwk.alg = "ES256";
  rotatedJwk.use = "sig";
  rotatedPublicJwk = rotatedJwk;
  activeJwks = [publicJwk];

  jwksServer = createServer((req, res) => {
    if ((req.url ?? "").split("?")[0] === "/jwks.json") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ keys: activeJwks }));
      return;
    }
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "not_found" }));
  });
  await new Promise<void>((resolve, reject) => {
    jwksServer.once("error", reject);
    jwksServer.listen(0, "127.0.0.1", () => resolve());
  });
  const jwksAddress = jwksServer.address();
  const jwksPort = typeof jwksAddress === "object" && jwksAddress ? jwksAddress.port : 0;
  jwksUrl = `http://127.0.0.1:${jwksPort}/jwks.json?cache=${jwksCacheBuster}`;

  backend = await startMockOpencode();
  gatewayPort = await freePort();
  resource = `http://127.0.0.1:${gatewayPort}/mcp`;
  const config = await makeTestGatewayConfig({
    port: gatewayPort,
    projectDir,
    stateDir: join(root, "state"),
    backendUrl: backend.url,
    token: null
  });
  config.auth = {
    mode: "oauth2",
    resource,
    authorizationServers: [ISSUER],
    audience: resource,
    requiredScopes: [REQUIRED_SCOPE],
    allowedSubjects: [{ issuer: ISSUER, subject: OWNER_SUBJECT }],
    jwksUri: jwksUrl
  };
  gateway = await startTestServer(config);
});

afterAll(async () => {
  await gateway?.close().catch(() => undefined);
  await backend?.close().catch(() => undefined);
  jwksServer?.closeAllConnections?.();
  if (jwksServer) await new Promise<void>((resolve) => jwksServer.close(() => resolve()));
  if (root) await rm(root, { recursive: true, force: true });
});

describe("stage 1 OAuth 2.1 Resource Server token validation", () => {
  it("authorizes a valid token only for the explicitly allowed owner identity", async () => {
    const response = await callMcp(await signToken());
    expect(response.status).toBe(200);
    expect(response.headers["mcp-session-id"]).toBeUndefined();
  });

  it("rejects a valid token for a different subject identity", async () => {
    const token = await signToken({ subject: "foreign-owner" });
    const response = await callMcp(token);
    expect(response.status).toBe(401);
    expect(response.body).not.toContain(token);
  });

  it("rejects a token with an invalid signature", async () => {
    const response = await callMcp(await signToken({ key: wrongPrivateKey }));
    expect(response.status).toBe(401);
  });

  it("rejects a token from a different issuer", async () => {
    const response = await callMcp(await signToken({ issuer: "https://other-issuer.example" }));
    expect(response.status).toBe(401);
  });

  it("rejects a token with the wrong audience", async () => {
    const response = await callMcp(await signToken({ audience: "https://wrong-audience.example" }));
    expect(response.status).toBe(401);
  });

  it("rejects an expired token", async () => {
    const response = await callMcp(await signToken({ expiresInSeconds: -60 }));
    expect(response.status).toBe(401);
  });

  it("rejects a token that lacks the required scope", async () => {
    const token = await signToken({ scope: "other.scope" });
    const response = await callMcp(token);
    expect(response.status).toBe(403);
    expect(String(response.headers["www-authenticate"] ?? "")).toContain("insufficient_scope");
  });

  it("still rejects the static bearer token in OAuth mode", async () => {
    const response = await callMcp(VALID_TOKEN);
    expect(response.status).toBe(401);
  });

  it("discovers JWKS via RFC 8414 path-aware URL for an issuer with a path", async () => {
    let issuer = "";
    const metadata = await startMetadataServer((pathname) => {
      if (pathname === "/.well-known/oauth-authorization-server/tenant") {
        return { status: 200, body: { issuer, jwks_uri: jwksUrl } };
      }
      return undefined;
    });
    let gatewayForTest: TestServer | undefined;
    try {
      issuer = `${metadata.issuerRoot}/tenant`;
      const started = await startGatewayWithAuth({
        authorizationServers: [issuer],
        allowedSubjects: [{ issuer, subject: OWNER_SUBJECT }]
      });
      gatewayForTest = started.server;
      const token = await signToken({ issuer, audience: started.resource });
      const response = await rawHttpRequest(started.server.port, {
        method: "POST",
        path: "/mcp",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          accept: "application/json, text/event-stream"
        },
        body: initializeBody()
      });
      expect(response.status).toBe(200);
    } finally {
      await gatewayForTest?.close();
      await metadata.close();
    }
  });

  it("rejects discovery metadata whose issuer does not match the configured issuer", async () => {
    const metadata = await startMetadataServer((pathname) => {
      if (pathname === "/.well-known/oauth-authorization-server") {
        return {
          status: 200,
          body: { issuer: "https://different-issuer.example", jwks_uri: jwksUrl }
        };
      }
      return undefined;
    });
    let gatewayForTest: TestServer | undefined;
    try {
      const started = await startGatewayWithAuth({
        authorizationServers: [metadata.issuerRoot],
        allowedSubjects: [{ issuer: metadata.issuerRoot, subject: OWNER_SUBJECT }]
      });
      gatewayForTest = started.server;
      const token = await signToken({ issuer: metadata.issuerRoot, audience: started.resource });
      const response = await rawHttpRequest(started.server.port, {
        method: "POST",
        path: "/mcp",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          accept: "application/json, text/event-stream"
        },
        body: initializeBody()
      });
      expect(response.status).toBe(401);
    } finally {
      await gatewayForTest?.close();
      await metadata.close();
    }
  });

  it("refreshes JWKS on key rotation and fails closed when JWKS is unavailable", async () => {
    const rotating = await startGatewayWithAuth({
      authorizationServers: [ISSUER],
      allowedSubjects: [{ issuer: ISSUER, subject: OWNER_SUBJECT }],
      jwksUri: jwksUrl.replace(/\?.*$/, `?cache=${jwksCacheBuster}-rotation`)
    });
    try {
      const warm = await signToken({ audience: rotating.resource });
      const warmResponse = await rawHttpRequest(rotating.server.port, {
        method: "POST",
        path: "/mcp",
        headers: {
          authorization: `Bearer ${warm}`,
          "content-type": "application/json",
          accept: "application/json, text/event-stream"
        },
        body: initializeBody()
      });
      expect(warmResponse.status).toBe(200);

      activeJwks = [initialPublicJwk, rotatedPublicJwk];
      const rotatedToken = await signToken({
        key: rotatedPrivateKey,
        kid: "rotated-key",
        audience: rotating.resource
      });
      const rotatedResponse = await rawHttpRequest(rotating.server.port, {
        method: "POST",
        path: "/mcp",
        headers: {
          authorization: `Bearer ${rotatedToken}`,
          "content-type": "application/json",
          accept: "application/json, text/event-stream"
        },
        body: initializeBody()
      });
      expect(rotatedResponse.status).toBe(200);
    } finally {
      await rotating.server.close();
    }

    const closedPort = await freePort();
    const unavailable = await startGatewayWithAuth({
      authorizationServers: [ISSUER],
      allowedSubjects: [{ issuer: ISSUER, subject: OWNER_SUBJECT }],
      jwksUri: `http://127.0.0.1:${closedPort}/jwks.json`
    });
    try {
      const token = await signToken({ audience: unavailable.resource });
      const response = await rawHttpRequest(unavailable.server.port, {
        method: "POST",
        path: "/mcp",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          accept: "application/json, text/event-stream"
        },
        body: initializeBody()
      });
      expect(response.status).toBe(401);
    } finally {
      await unavailable.server.close();
    }
  });
});
