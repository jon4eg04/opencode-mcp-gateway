import { createHash, timingSafeEqual } from "node:crypto";
import type { Server } from "node:http";
import process from "node:process";
import express, { type NextFunction, type Request, type Response } from "express";
import { hostHeaderValidation } from "@modelcontextprotocol/sdk/server/middleware/hostHeaderValidation.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { UserError } from "../errors.js";
import type { GatewayConfig, OAuthAuthConfig } from "../config/gateway.js";
import { createBridgeMcpServer } from "../mcp/tools.js";
import { ProjectRegistry } from "../security/projects.js";
import { verifyOAuthAccessToken } from "../auth/oauth.js";
import { OpencodeClient } from "../opencode/client.js";
import { SessionAccessor } from "../sessions/accessor.js";
import { createTokenBucketRateLimiter, type RateLimiter } from "./rate-limit.js";

export type BridgeRuntime = {
  config: GatewayConfig;
  registry: ProjectRegistry;
  rateLimiter?: RateLimiter;
  sessionAccessor?: SessionAccessor;
};

export function createRuntime(config: GatewayConfig): BridgeRuntime {
  return { config, registry: new ProjectRegistry(config.projects) };
}

const MAX_CONCURRENT_MCP_REQUESTS = 16;

function tokenEquals(actual: string, expected: string): boolean {
  const actualHash = createHash("sha256").update(actual, "utf8").digest();
  const expectedHash = createHash("sha256").update(expected, "utf8").digest();
  return timingSafeEqual(actualHash, expectedHash);
}

function allowedHostsFor(config: GatewayConfig): string[] {
  const legacy = config as unknown as { allowedHosts?: string[] };
  return config.server?.allowedHosts ?? legacy.allowedHosts ?? ["127.0.0.1", "localhost"];
}

function serverHostFor(config: GatewayConfig): string {
  const legacy = config as unknown as { host?: string };
  return config.server?.host ?? legacy.host ?? "127.0.0.1";
}

function serverPortFor(config: GatewayConfig): number {
  const legacy = config as unknown as { port?: number };
  return config.server?.port ?? legacy.port ?? 8787;
}

function originAllowed(origin: string | undefined, allowedHosts: string[]): boolean {
  if (origin === undefined) return true;
  if (!origin || origin === "null") return false;
  try {
    const parsed = new URL(origin);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    return allowedHosts.includes(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

function unauthorized(res: Response, challenge = "Bearer", status: 401 | 403 = 401): void {
  res.status(status).set("WWW-Authenticate", challenge).json({ error: "Unauthorized" });
}

function oauthChallenge(auth: OAuthAuthConfig, error?: string, scope?: string): string {
  try {
    const metadataUrl = new URL(auth.resource);
    metadataUrl.pathname = "/.well-known/oauth-protected-resource";
    metadataUrl.search = "";
    metadataUrl.hash = "";
    const parts = [`Bearer resource_metadata="${metadataUrl.toString()}"`];
    if (error) parts.push(`error="${error}"`);
    if (scope) parts.push(`scope="${scope}"`);
    return parts.join(", ");
  } catch {
    return "Bearer";
  }
}

async function authenticateRequest(
  req: Request,
  config: GatewayConfig
): Promise<{ ok: true } | { ok: false; status: 401 | 403; challenge: string }> {
  const auth = config.auth;
  if (!auth) return { ok: false, status: 401, challenge: "Bearer" };
  const header = req.header("authorization") ?? "";
  const match = header.match(/^Bearer\s+(.+)$/i);
  const token = match?.[1];
  if (!token) {
    return {
      ok: false,
      status: 401,
      challenge: auth.mode === "oauth2" ? oauthChallenge(auth) : "Bearer"
    };
  }

  if (auth.mode === "oauth2") {
    const result = await verifyOAuthAccessToken(auth, token);
    if (result.ok) return { ok: true };
    return {
      ok: false,
      status: result.status ?? 401,
      challenge: oauthChallenge(auth, result.error ?? "invalid_token", result.scope)
    };
  }

  if (typeof auth.token !== "string" || !tokenEquals(token, auth.token)) {
    return { ok: false, status: 401, challenge: 'Bearer error="invalid_token"' };
  }
  return { ok: true };
}

export async function startHttpServer(runtime: BridgeRuntime): Promise<Server> {
  const config = runtime.config;
  const auth = config.auth;
  if (!auth) {
    throw new UserError("MCP authentication is required; configure auth.token or OAuth");
  }
  if (auth.mode !== "oauth2") {
    if (typeof auth.token !== "string" || Buffer.byteLength(auth.token, "utf8") < 32) {
      throw new UserError("MCP Bearer token is required and must be at least 32 bytes");
    }
  }
  if (!config.instructions || typeof config.instructions.text !== "string" || !config.instructions.text.trim()) {
    throw new UserError("MCP Server Instructions must be loaded before starting the Gateway");
  }

  const host = serverHostFor(config);
  const port = serverPortFor(config);
  const allowedHosts = allowedHostsFor(config);
  const registry =
    runtime.registry instanceof ProjectRegistry
      ? runtime.registry
      : new ProjectRegistry(config.projects ?? []);
  const client = new OpencodeClient({
    baseUrl: config.opencode.baseUrl,
    username: config.opencode.username,
    password: config.opencode.password
  });
  const redactionSecrets = [
    config.opencode.password,
    ...(config.auth.mode !== "oauth2" && typeof config.auth.token === "string"
      ? [config.auth.token]
      : [])
  ].filter((value): value is string => typeof value === "string" && value.length > 0);
  const sessions =
    runtime.sessionAccessor ??
    new SessionAccessor(client, registry, undefined, { redactionSecrets });
  const context = { config, registry, sessions };

  const app = express();
  app.disable("x-powered-by");
  app.use(hostHeaderValidation(allowedHosts));
  app.use((req, res, next) => {
    if (originAllowed(req.headers.origin, allowedHosts)) {
      next();
      return;
    }
    res.status(403).json({ error: "Invalid Origin" });
  });

  let activeMcpRequests = 0;
  app.use((req, res, next) => {
    if (!req.path.startsWith("/mcp")) {
      next();
      return;
    }
    if (activeMcpRequests >= MAX_CONCURRENT_MCP_REQUESTS) {
      res.status(503).json({
        jsonrpc: "2.0",
        error: { code: -32000, message: "Too many concurrent MCP requests" },
        id: null
      });
      return;
    }
    activeMcpRequests += 1;
    let released = false;
    const release = (): void => {
      if (released) return;
      released = true;
      activeMcpRequests -= 1;
    };
    res.once("finish", release);
    res.once("close", release);
    next();
  });

  app.use(express.json({ limit: "256kb" }));

  app.get("/health", (_req, res) => {
    res.json({ ok: true });
  });

  if (auth.mode === "oauth2") {
    app.get("/.well-known/oauth-protected-resource", (_req, res) => {
      res.json({
        resource: auth.resource,
        authorization_servers: auth.authorizationServers,
        bearer_methods_supported: ["header"],
        ...(auth.requiredScopes.length > 0 ? { scopes_supported: auth.requiredScopes } : {})
      });
    });
    app.get("/.well-known/oauth-protected-resource/mcp", (_req, res) => {
      res.json({
        resource: auth.resource,
        authorization_servers: auth.authorizationServers,
        bearer_methods_supported: ["header"],
        ...(auth.requiredScopes.length > 0 ? { scopes_supported: auth.requiredScopes } : {})
      });
    });
  }

  const requireAuth = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    const result = await authenticateRequest(req, config);
    if (!result.ok) {
      unauthorized(res, result.challenge, result.status);
      return;
    }
    next();
  };
  const rateLimiter = runtime.rateLimiter ?? createTokenBucketRateLimiter();
  const limitMcp = (req: Request, res: Response, next: NextFunction): void => {
    const decision = rateLimiter.consume();
    if (decision.allowed) {
      next();
      return;
    }
    res.status(429).set("Retry-After", String(decision.retryAfterSeconds)).json({
      jsonrpc: "2.0",
      error: { code: -32000, message: "Too many MCP requests" },
      id: null
    });
  };

  app.post("/mcp", requireAuth, limitMcp, async (req: Request, res: Response) => {
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true
    });
    const server = createBridgeMcpServer(context);
    let closed = false;
    const close = (): void => {
      if (closed) return;
      closed = true;
      void transport.close().catch(() => undefined);
      void server.close().catch(() => undefined);
    };
    res.once("finish", close);
    res.once("close", close);
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch {
      if (!res.headersSent) {
        res.status(500).json({
          jsonrpc: "2.0",
          error: { code: -32603, message: "Internal MCP error" },
          id: null
        });
      } else if (!res.writableEnded) {
        res.end();
      }
    }
  });

  app.get("/mcp", requireAuth, limitMcp, (_req, res) => {
    res.status(405).set("Allow", "POST").json({
      jsonrpc: "2.0",
      error: { code: -32000, message: "Method Not Allowed" },
      id: null
    });
  });

  app.delete("/mcp", requireAuth, limitMcp, (_req, res) => {
    res.status(405).set("Allow", "POST").json({
      jsonrpc: "2.0",
      error: { code: -32000, message: "Method Not Allowed" },
      id: null
    });
  });

  app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
    const candidate = error as { type?: string; status?: number } | null;
    if (candidate?.type === "entity.too.large" || candidate?.status === 413) {
      if (!res.headersSent) {
        res.status(413).json({
          jsonrpc: "2.0",
          error: { code: -32000, message: "Request body too large" },
          id: null
        });
      }
      return;
    }
    if (candidate?.status === 400) {
      if (!res.headersSent) {
        res.status(400).json({
          jsonrpc: "2.0",
          error: { code: -32700, message: "Invalid JSON request body" },
          id: null
        });
      }
      return;
    }
    if (!res.headersSent) {
      res.status(500).json({
        jsonrpc: "2.0",
        error: { code: -32603, message: "Internal server error" },
        id: null
      });
    }
  });

  return await new Promise<Server>((resolve, reject) => {
    const server = app.listen(port, host);
    server.once("error", (error: NodeJS.ErrnoException) => {
      if (error.code === "EADDRINUSE") {
        reject(new Error(`Port ${port} is already in use on ${host}`));
      } else {
        reject(error);
      }
    });
    server.once("listening", () => resolve(server));
  });
}
