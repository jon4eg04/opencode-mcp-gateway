import { createServer } from "node:http";
import { exportJWK, generateKeyPair, SignJWT, type JWK } from "jose";
import { afterEach, describe, expect, it } from "vitest";
import { verifyOAuthAccessToken } from "../../src/auth/oauth.js";
import type { OAuthAuthConfig } from "../../src/config/gateway.js";

type JwksFixture = {
  jwksUri: string;
  requests: () => number;
  setKeys: (keys: JWK[]) => void;
  setDelay: (ms: number) => void;
  setFail: (fail: boolean) => void;
  close: () => Promise<void>;
};

const closers: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (closers.length > 0) {
    const close = closers.pop();
    await close?.();
  }
});

async function startJwks(initialKeys: JWK[]): Promise<JwksFixture> {
  let keys = initialKeys;
  let delayMs = 0;
  let fail = false;
  let count = 0;
  const server = createServer((_req, res) => {
    count += 1;
    const respond = (): void => {
      if (fail) {
        res.writeHead(503, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "unavailable" }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ keys }));
    };
    if (delayMs > 0) {
      setTimeout(respond, delayMs);
    } else {
      respond();
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  const unique = `${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const close = async (): Promise<void> => {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  };
  closers.push(close);
  return {
    jwksUri: `http://127.0.0.1:${port}/jwks.json?fixture=${unique}`,
    requests: () => count,
    setKeys: (next) => {
      keys = next;
    },
    setDelay: (ms) => {
      delayMs = ms;
    },
    setFail: (next) => {
      fail = next;
    },
    close
  };
}

type TestKey = {
  privateKey: CryptoKey;
  jwk: (kid: string) => Promise<JWK>;
};

async function makeKey(): Promise<TestKey> {
  const pair = await generateKeyPair("ES256", { extractable: true });
  return {
    privateKey: pair.privateKey,
    jwk: async (kid) => {
      const jwk = await exportJWK(pair.publicKey);
      jwk.kid = kid;
      jwk.alg = "ES256";
      jwk.use = "sig";
      return jwk;
    }
  };
}

async function tokenFor(
  key: CryptoKey,
  options: { issuer: string; audience: string; subject?: string; kid: string }
): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  return await new SignJWT({ scope: "gateway.use" })
    .setProtectedHeader({ alg: "ES256", kid: options.kid, typ: "JWT" })
    .setIssuer(options.issuer)
    .setAudience(options.audience)
    .setSubject(options.subject ?? "owner-subject")
    .setIssuedAt(now)
    .setExpirationTime(now + 300)
    .sign(key);
}

async function authConfig(jwksUri: string): Promise<{
  auth: OAuthAuthConfig;
  resource: string;
  issuer: string;
}> {
  const issuer = "https://oauth-jwks.example";
  const resource = "https://gateway.example/mcp";
  return {
    issuer,
    resource,
    auth: {
      mode: "oauth2",
      resource,
      authorizationServers: [issuer],
      audience: resource,
      requiredScopes: ["gateway.use"],
      allowedSubjects: [{ issuer, subject: "owner-subject" }],
      jwksUri
    }
  };
}

describe("stage 1 OAuth JWKS refresh controls", () => {
  it("applies the forced-refresh cooldown even when refreshed keys are unchanged", async () => {
    const first = await makeKey();
    const jwks = await startJwks([await first.jwk("k1")]);
    const { auth, issuer, resource } = await authConfig(jwks.jwksUri);

    const valid = await tokenFor(first.privateKey, { issuer, audience: resource, kid: "k1" });
    expect((await verifyOAuthAccessToken(auth, valid)).ok).toBe(true);
    expect(jwks.requests()).toBe(1);

    const unknownKid = await tokenFor(first.privateKey, {
      issuer,
      audience: resource,
      kid: "missing"
    });
    for (let i = 0; i < 3; i += 1) {
      expect((await verifyOAuthAccessToken(auth, unknownKid)).ok).toBe(false);
    }
    expect(jwks.requests()).toBe(2);
  });

  it("applies the forced-refresh cooldown after a JWKS request error", async () => {
    const first = await makeKey();
    const jwks = await startJwks([await first.jwk("k1")]);
    const { auth, issuer, resource } = await authConfig(jwks.jwksUri);

    const valid = await tokenFor(first.privateKey, { issuer, audience: resource, kid: "k1" });
    expect((await verifyOAuthAccessToken(auth, valid)).ok).toBe(true);
    expect(jwks.requests()).toBe(1);

    jwks.setFail(true);
    const unknownKid = await tokenFor(first.privateKey, {
      issuer,
      audience: resource,
      kid: "missing"
    });
    expect((await verifyOAuthAccessToken(auth, unknownKid)).ok).toBe(false);
    expect((await verifyOAuthAccessToken(auth, unknownKid)).ok).toBe(false);
    expect(jwks.requests()).toBe(2);
  });

  it("coalesces parallel forced JWKS refreshes into one request", async () => {
    const first = await makeKey();
    const second = await makeKey();
    const jwks = await startJwks([await first.jwk("k1")]);
    const { auth, issuer, resource } = await authConfig(jwks.jwksUri);

    const valid = await tokenFor(first.privateKey, { issuer, audience: resource, kid: "k1" });
    expect((await verifyOAuthAccessToken(auth, valid)).ok).toBe(true);
    expect(jwks.requests()).toBe(1);

    jwks.setKeys([await first.jwk("k1"), await second.jwk("k2")]);
    jwks.setDelay(100);
    const rotated = await tokenFor(second.privateKey, {
      issuer,
      audience: resource,
      kid: "k2"
    });
    const results = await Promise.all(
      Array.from({ length: 5 }, () => verifyOAuthAccessToken(auth, rotated))
    );
    expect(results.every((result) => result.ok)).toBe(true);
    expect(jwks.requests()).toBe(2);
  });
});
