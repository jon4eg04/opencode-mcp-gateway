import { createLocalJWKSet, decodeProtectedHeader, jwtVerify, type JWK } from "jose";
import type { OAuthAuthConfig } from "../config/gateway.js";
import { UserError } from "../errors.js";
import { isLoopbackHostname } from "../security/loopback.js";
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
const FORCED_REFRESH_COOLDOWN_MS = 1_000;

type CachedJwks = {
  keySet: ReturnType<typeof createLocalJWKSet>;
  keys: JWK[];
  expiresAt: number;
};

type JwksFetchResult = {
  keySet: ReturnType<typeof createLocalJWKSet>;
  keys: JWK[];
};

type RefreshState = {
  lastForcedRefreshAt: number;
  inFlight: Promise<JwksFetchResult> | null;
};

const jwksCache = new Map<string, CachedJwks>();
const refreshStates = new Map<string, RefreshState>();
const discoveryCache = new Map<string, { jwksUri: string; expiresAt: number }>();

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
    JWKS_TIMEOUT_MS,
    MAX_JWKS_BYTES
  );
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const contentType = response.headers.get("content-type") ?? "";
  if (!contentType.toLowerCase().includes("application/json")) {
    throw new Error("Expected JSON response");
  }
  const text = await response.text();
  return JSON.parse(text) as unknown;
}

function metadataUrlForIssuer(issuer: string): string {
  const url = new URL(issuer);
  const pathname = url.pathname.replace(/\/+$/, "");
  url.pathname = `/.well-known/oauth-authorization-server${pathname}`;
  url.search = "";
  url.hash = "";
  return url.toString();
}

function oidcMetadataUrlForIssuer(issuer: string): string {
  return `${issuer.replace(/\/+$/, "")}/.well-known/openid-configuration`;
}

async function discoverJwksUri(issuer: string): Promise<string> {
  const cached = discoveryCache.get(issuer);
  if (cached && cached.expiresAt > Date.now()) return cached.jwksUri;

  for (const metadataUrl of [
    metadataUrlForIssuer(issuer),
    oidcMetadataUrlForIssuer(issuer)
  ]) {
    try {
      const metadata = await fetchJson(metadataUrl);
      if (typeof metadata !== "object" || metadata === null) continue;
      const metadataIssuer = (metadata as { issuer?: unknown }).issuer;
      if (metadataIssuer !== issuer) continue;
      const rawJwksUri = (metadata as { jwks_uri?: unknown }).jwks_uri;
      if (typeof rawJwksUri !== "string") continue;
      const jwksUri = validateJwksUrl(rawJwksUri);
      discoveryCache.set(issuer, {
        jwksUri,
        expiresAt: Date.now() + JWKS_CACHE_TTL_MS
      });
      return jwksUri;
    } catch {
      // Try the next discovery URL; failure is fail-closed in the caller.
    }
  }
  throw new UserError("Unable to discover JWKS URI for the configured authorization server");
}

async function getLocalJwks(
  auth: OAuthAuthConfig,
  forceRefresh: boolean
): Promise<{ keySet: ReturnType<typeof createLocalJWKSet>; keys: JWK[]; cacheKey: string }> {
  const issuer = auth.authorizationServers[0];
  if (!issuer) throw new Error("OAuth authorization server is not configured");
  const jwksUri = auth.jwksUri
    ? validateJwksUrl(auth.jwksUri)
    : await discoverJwksUri(issuer);
  const cacheKey = `${issuer}\n${jwksUri}`;
  const cached = jwksCache.get(cacheKey);
  const now = Date.now();
  if (!forceRefresh && cached && cached.expiresAt > now) {
    return { keySet: cached.keySet, keys: cached.keys, cacheKey };
  }

  let state = refreshStates.get(cacheKey);
  if (!state) {
    state = { lastForcedRefreshAt: 0, inFlight: null };
    refreshStates.set(cacheKey, state);
  }
  if (state.inFlight) {
    const result = await state.inFlight;
    return { ...result, cacheKey };
  }
  if (
    forceRefresh &&
    cached &&
    cached.expiresAt > now &&
    state.lastForcedRefreshAt > 0 &&
    now - state.lastForcedRefreshAt < FORCED_REFRESH_COOLDOWN_MS
  ) {
    return { keySet: cached.keySet, keys: cached.keys, cacheKey };
  }
  if (forceRefresh) {
    state.lastForcedRefreshAt = now;
  }

  const flight = (async (): Promise<JwksFetchResult> => {
    const body = await fetchJson(jwksUri);
    if (
      typeof body !== "object" ||
      body === null ||
      !("keys" in body) ||
      !Array.isArray((body as { keys?: unknown }).keys)
    ) {
      throw new Error("JWKS response is missing keys");
    }
    const keys = (body as { keys: JWK[] }).keys;
    const keySet = createLocalJWKSet({ keys });
    jwksCache.set(cacheKey, {
      keySet,
      keys,
      expiresAt: Date.now() + JWKS_CACHE_TTL_MS
    });
    return { keySet, keys };
  })();
  state.inFlight = flight;
  const clearFlight = (): void => {
    if (state.inFlight === flight) state.inFlight = null;
  };
  flight.then(clearFlight, clearFlight);
  const result = await flight;
  return { ...result, cacheKey };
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
  const issuer = auth.authorizationServers[0];
  if (!issuer || auth.allowedSubjects.length === 0) {
    return { ok: false, status: 401, error: "invalid_token" };
  }

  let headerKid: string | undefined;
  try {
    const header = decodeProtectedHeader(token);
    if (typeof header.kid === "string") headerKid = header.kid;
  } catch {
    return { ok: false, status: 401, error: "invalid_token" };
  }

  try {
    let jwks = await getLocalJwks(auth, false).catch(() => null);
    if (!jwks) return { ok: false, status: 401, error: "invalid_token" };
    if (headerKid && !jwks.keys.some((key) => key.kid === headerKid)) {
      const refreshed = await getLocalJwks(auth, true).catch(() => null);
      if (refreshed) jwks = refreshed;
    }

    const verifyOptions = {
      algorithms: ALLOWED_ALGORITHMS,
      audience: auth.audience,
      issuer,
      clockTolerance: 5
    };
    let payload;
    try {
      ({ payload } = await jwtVerify(token, jwks.keySet, verifyOptions));
    } catch {
      const refreshed = await getLocalJwks(auth, true).catch(() => null);
      if (!refreshed || refreshed.keySet === jwks.keySet) {
        return { ok: false, status: 401, error: "invalid_token" };
      }
      try {
        ({ payload } = await jwtVerify(token, refreshed.keySet, verifyOptions));
      } catch {
        return { ok: false, status: 401, error: "invalid_token" };
      }
    }

    const tokenIssuer = typeof payload.iss === "string" ? payload.iss : undefined;
    const subject = typeof payload.sub === "string" ? payload.sub : undefined;
    if (!tokenIssuer || tokenIssuer !== issuer || !subject || typeof payload.exp !== "number") {
      return { ok: false, status: 401, error: "invalid_token" };
    }
    if (
      payload.iat !== undefined &&
      (typeof payload.iat !== "number" || payload.iat > Math.floor(Date.now() / 1000) + 5)
    ) {
      return { ok: false, status: 401, error: "invalid_token" };
    }
    const identityAllowed = auth.allowedSubjects.some(
      (entry) => entry.issuer === tokenIssuer && entry.subject === subject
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
