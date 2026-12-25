import { createLocalJWKSet, jwtVerify, type JWK } from "jose";
import type { OAuthAuthConfig } from "../config/gateway.js";
import { fetchWithTimeout } from "../server/fetch.js";

export type OAuthVerificationResult =
  | { ok: true }
  | {
      ok: false;
      status?: 401 | 403;
      error?: string;
      scope?: string;
    };

const ALLOWED_ALGORITHMS = [
  "RS256",
  "RS384",
  "RS512",
  "PS256",
  "PS384",
  "PS512",
  "ES256",
  "ES384",
  "ES512",
  "EdDSA"
];

const JWKS_TIMEOUT_MS = 5_000;
const JWKS_CACHE_TTL_MS = 5 * 60_000;
const MAX_JWKS_BYTES = 256 * 1024;

type CachedJwks = {
  keySet: ReturnType<typeof createLocalJWKSet>;
  expiresAt: number;
};

const jwksCache = new Map<string, CachedJwks>();
const discoveryCache = new Map<string, { jwksUri: string; expiresAt: number }>();

function isLoopbackHostname(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  return host === "localhost" || host === "::1" || host.startsWith("127.");
}

function validateJwksUrl(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error("Invalid JWKS URL");
  }
  const loopback = url.protocol === "http:" && isLoopbackHostname(url.hostname);
  if ((url.protocol !== "https:" && !loopback) || url.username || url.password) {
    throw new Error("JWKS URL must use https or loopback http without credentials");
  }
  return url.toString();
}

async function fetchJson(url: string): Promise<unknown> {
  const response = await fetchWithTimeout(
    url,
    { method: "GET", headers: { Accept: "application/json" } },
    JWKS_TIMEOUT_MS
  );
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const contentType = response.headers.get("content-type") ?? "";
  if (!contentType.toLowerCase().includes("application/json")) {
    throw new Error("Expected JSON response");
  }
  const text = await response.text();
  if (Buffer.byteLength(text, "utf8") > MAX_JWKS_BYTES) {
    throw new Error("Response is too large");
  }
  return JSON.parse(text) as unknown;
}

async function discoverJwksUri(authorizationServers: string[]): Promise<string> {
  for (const issuer of authorizationServers) {
    const cached = discoveryCache.get(issuer);
    if (cached && cached.expiresAt > Date.now()) return cached.jwksUri;
    const base = issuer.replace(/\/$/, "");
    for (const suffix of [
      "/.well-known/oauth-authorization-server",
      "/.well-known/openid-configuration"
    ]) {
      try {
        const metadata = await fetchJson(`${base}${suffix}`);
        if (
          typeof metadata === "object" &&
          metadata !== null &&
          "jwks_uri" in metadata &&
          typeof (metadata as { jwks_uri?: unknown }).jwks_uri === "string"
        ) {
          const jwksUri = validateJwksUrl((metadata as { jwks_uri: string }).jwks_uri);
          discoveryCache.set(issuer, { jwksUri, expiresAt: Date.now() + JWKS_CACHE_TTL_MS });
          return jwksUri;
        }
      } catch {
        // try next discovery URL/server; failure is handled by the caller as fail-closed
      }
    }
  }
  throw new Error("Unable to discover JWKS URI for configured authorization server");
}

async function getLocalJwks(auth: OAuthAuthConfig): Promise<ReturnType<typeof createLocalJWKSet>> {
  const jwksUri = auth.jwksUri
    ? validateJwksUrl(auth.jwksUri)
    : await discoverJwksUri(auth.authorizationServers);
  const cached = jwksCache.get(jwksUri);
  if (cached && cached.expiresAt > Date.now()) return cached.keySet;

  const body = await fetchJson(jwksUri);
  if (
    typeof body !== "object" ||
    body === null ||
    !("keys" in body) ||
    !Array.isArray((body as { keys?: unknown }).keys)
  ) {
    throw new Error("JWKS response is missing keys");
  }
  const keySet = createLocalJWKSet(body as { keys: JWK[] });
  jwksCache.set(jwksUri, { keySet, expiresAt: Date.now() + JWKS_CACHE_TTL_MS });
  return keySet;
}

function tokenScopes(payload: Record<string, unknown>): string[] {
  const scope = payload.scope;
  if (typeof scope === "string") return scope.split(/\s+/).filter(Boolean);
  if (Array.isArray(scope) && scope.every((value) => typeof value === "string")) {
    return scope.flatMap((value) => (value as string).split(/\s+/)).filter(Boolean);
  }
  return [];
}

export async function verifyOAuthAccessToken(
  auth: OAuthAuthConfig,
  token: string
): Promise<OAuthVerificationResult> {
  if (!auth.allowedSubjects || auth.allowedSubjects.length === 0) {
    return { ok: false, status: 401, error: "invalid_token" };
  }
  try {
    const keySet = await getLocalJwks(auth);
    const { payload } = await jwtVerify(token, keySet, {
      algorithms: ALLOWED_ALGORITHMS,
      audience: auth.audience,
      clockTolerance: 5
    });
    const issuer = typeof payload.iss === "string" ? payload.iss : undefined;
    const subject = typeof payload.sub === "string" ? payload.sub : undefined;
    if (!issuer || !subject || typeof payload.exp !== "number") {
      return { ok: false, status: 401, error: "invalid_token" };
    }
    if (
      payload.iat !== undefined &&
      (typeof payload.iat !== "number" || payload.iat > Math.floor(Date.now() / 1000) + 5)
    ) {
      return { ok: false, status: 401, error: "invalid_token" };
    }
    if (!auth.authorizationServers.includes(issuer)) {
      return { ok: false, status: 401, error: "invalid_token" };
    }
    const identityAllowed = auth.allowedSubjects.some(
      (entry) => entry.issuer === issuer && entry.subject === subject
    );
    if (!identityAllowed) {
      return { ok: false, status: 401, error: "invalid_token" };
    }
    const presentScopes = new Set(tokenScopes(payload as Record<string, unknown>));
    const missingScope = auth.requiredScopes.find((scope) => !presentScopes.has(scope));
    if (missingScope) {
      return {
        ok: false,
        status: 403,
        error: "insufficient_scope",
        scope: auth.requiredScopes.join(" ")
      };
    }
    return { ok: true };
  } catch {
    return { ok: false, status: 401, error: "invalid_token" };
  }
}
