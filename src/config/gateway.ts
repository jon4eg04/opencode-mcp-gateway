import { dirname, isAbsolute, resolve } from "node:path";
import { z } from "zod/v4";
import { UserError } from "../errors.js";
import { loadInstructions, type LoadedInstructions } from "../mcp/instructions.js";
import { validateProjects, type ProjectConfig } from "../security/projects.js";
import {
  type LegacyPermissionRule,
  validateLegacyProjectPermissions
} from "../security/legacy-permissions.js";
import { isLoopbackHostname } from "../security/loopback.js";
import { readProtectedFileSync } from "../security/secure-file.js";

export type BearerAuthConfig = {
  mode: "bearer";
  token: string;
};

export type OAuthAllowedSubject = {
  issuer: string;
  subject: string;
};

export type OAuthAuthConfig = {
  mode: "oauth2";
  resource: string;
  authorizationServers: string[];
  audience: string;
  requiredScopes: string[];
  allowedSubjects: OAuthAllowedSubject[];
  jwksUri?: string;
};

export type AuthConfig = BearerAuthConfig | OAuthAuthConfig;

export type GatewayConfig = {
  server: {
    host: string;
    port: number;
    allowedHosts: string[];
    instructionsFile?: string;
  };
  opencode: {
    baseUrl: string;
    username: string;
    password: string;
  };
  auth: AuthConfig;
  projects: ProjectConfig[];
  instructions: LoadedInstructions;
};

export type ParsedCliOptions = {
  configPath?: string;
  host?: string;
  port?: number;
  allowedHosts?: string[];
  instructionsFile?: string;
  opencodeUrl?: string;
  force?: boolean;
  apply?: boolean;
};

const projectSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    directory: z.string(),
    allowedSessionIds: z.array(z.string()).optional(),
    allowAllSessions: z.boolean().optional(),
    readDenyPatterns: z.array(z.string()).optional()
  })
  .strict();

const legacyProjectSchema = projectSchema.extend({
  permissions: z.array(z.unknown()).optional()
});

const subjectSchema = z
  .object({
    issuer: z.string().min(1),
    subject: z.string().min(1)
  })
  .strict();

const authSchema = z
  .object({
    mode: z.enum(["bearer", "oauth2"]).optional(),
    token: z.string().optional(),
    resource: z.string().optional(),
    authorizationServers: z.array(z.string()).optional(),
    audience: z.string().optional(),
    requiredScopes: z.array(z.string()).optional(),
    allowedSubjects: z.array(subjectSchema).optional(),
    jwksUri: z.string().optional()
  })
  .strict();

const serverSchema = z
  .object({
    host: z.string().min(1).optional(),
    port: z.number().int().min(1).max(65535).optional(),
    allowedHosts: z.array(z.string().min(1)).optional(),
    instructionsFile: z.string().min(1).optional()
  })
  .strict();

const fileSchema = z
  .object({
    server: serverSchema.optional(),
    opencode: z.object({ baseUrl: z.string().min(1) }).strict(),
    auth: authSchema.optional(),
    projects: z.array(projectSchema)
  })
  .strict();

const legacyFileSchema = z
  .object({
    server: serverSchema.optional(),
    opencode: z.object({ baseUrl: z.string().min(1) }).strict(),
    auth: authSchema.optional(),
    projects: z.array(legacyProjectSchema)
  })
  .strict();

export type LegacyMigrationProject = {
  project: ProjectConfig;
  legacyPermissions: LegacyPermissionRule[];
};

export type LegacyMigrationConfig = {
  apply: boolean;
  opencode: GatewayConfig["opencode"];
  projects: LegacyMigrationProject[];
};

const LEGACY_CLI_FLAGS = new Set([
  "token",
  "allowed-roots",
  "tunnel",
  "auto-port",
  "opencode-bin",
  "opencode-host",
  "opencode-port-start",
  "opencode-username",
  "opencode-password",
  "tailscale-bin",
  "cloudflared-bin"
]);

const ALLOWED_CLI_KEYS = new Set([
  "config",
  "host",
  "port",
  "allowed-host",
  "instructions-file",
  "opencode-url",
  "force"
]);

const LEGACY_ENV_KEYS = new Set(["OPENCODE_BIN", "TAILSCALE_BIN", "CLOUDFLARED_BIN"]);

function isLegacyEnvKey(key: string): boolean {
  return key.startsWith("OPENCODE_BRIDGE_") || LEGACY_ENV_KEYS.has(key);
}

function assertNoLegacyEnvironment(env: NodeJS.ProcessEnv): void {
  const legacy = Object.keys(env).filter(
    (key) => isLegacyEnvKey(key) && typeof env[key] === "string" && env[key] !== ""
  );
  if (legacy.length > 0) {
    throw new UserError(
      `Legacy environment variable(s) ${legacy.join(", ")} are not supported; migrate to the JSON gateway config and see docs/development/STAGE-1-DESIGN.md`
    );
  }
}

function parsePort(value: string, source: string): number {
  if (!/^\d+$/.test(value)) throw new UserError(`${source} must be an integer port`);
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new UserError(`${source} must be between 1 and 65535`);
  }
  return port;
}

export function parseCliOptions(
  argv: string[],
  allowedKeys: Set<string> = ALLOWED_CLI_KEYS
): ParsedCliOptions {
  const options: ParsedCliOptions = {};
  for (let i = 0; i < argv.length; i += 1) {
    const raw = argv[i];
    if (!raw) continue;
    if (!raw.startsWith("--")) {
      throw new UserError(`Unexpected positional argument: ${raw}`);
    }
    const withoutPrefix = raw.slice(2);
    const eq = withoutPrefix.indexOf("=");
    const key = eq >= 0 ? withoutPrefix.slice(0, eq) : withoutPrefix;
    const inlineValue = eq >= 0 ? withoutPrefix.slice(eq + 1) : undefined;
    if (LEGACY_CLI_FLAGS.has(key)) {
      throw new UserError(
        `Legacy option --${key} is not supported; migrate to the JSON gateway config`
      );
    }
    if (!allowedKeys.has(key)) {
      throw new UserError(`Unknown or disallowed CLI option: --${key}`);
    }
    if (key === "force") {
      if (inlineValue !== undefined && !["true", "false"].includes(inlineValue)) {
        throw new UserError("--force accepts no value or true/false");
      }
      options.force = inlineValue === undefined ? true : inlineValue === "true";
      continue;
    }
    if (key === "apply") {
      if (inlineValue !== undefined && !["true", "false"].includes(inlineValue)) {
        throw new UserError("--apply accepts no value or true/false");
      }
      options.apply = inlineValue === undefined ? true : inlineValue === "true";
      continue;
    }
    let value = inlineValue;
    if (value === undefined) {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("--")) {
        throw new UserError(`Option --${key} requires a value`);
      }
      value = next;
      i += 1;
    }
    if (value.length === 0) throw new UserError(`Option --${key} requires a non-empty value`);
    switch (key) {
      case "config":
        options.configPath = value;
        break;
      case "host":
        options.host = value;
        break;
      case "port":
        options.port = parsePort(value, "--port");
        break;
      case "allowed-host":
        options.allowedHosts = [...(options.allowedHosts ?? []), value];
        break;
      case "instructions-file":
        options.instructionsFile = value;
        break;
      case "opencode-url":
        options.opencodeUrl = value;
        break;
      default:
        throw new UserError(`Unknown CLI option: --${key}`);
    }
  }
  return options;
}

function parseUrl(value: string, label: string): URL {
  try {
    return new URL(value);
  } catch {
    throw new UserError(`Invalid ${label} URL`);
  }
}

function validateLoopbackBackendUrl(value: string): string {
  const url = parseUrl(value, "OpenCode backend");
  if (url.protocol !== "http:" || !isLoopbackHostname(url.hostname)) {
    throw new UserError("OpenCode backend URL must use http on a loopback host");
  }
  if (url.username || url.password) {
    throw new UserError("OpenCode backend URL must not contain credentials");
  }
  if (url.search || url.hash || (url.pathname !== "/" && url.pathname !== "")) {
    throw new UserError("OpenCode backend URL must not contain a path, query or fragment");
  }
  return value.replace(/\/$/, "");
}

function validateOriginUrl(value: string, label: string, allowHttpLoopback: boolean): string {
  const url = parseUrl(value, label);
  const loopback = allowHttpLoopback && url.protocol === "http:" && isLoopbackHostname(url.hostname);
  if (url.protocol !== "https:" && !loopback) {
    throw new UserError(`${label} URL must use https (http is allowed only on loopback)`);
  }
  if (url.username || url.password) {
    throw new UserError(`${label} URL must not contain credentials`);
  }
  return value;
}

function resolveAuth(
  rawAuth: z.infer<typeof authSchema> | undefined,
  env: NodeJS.ProcessEnv
): AuthConfig {
  const envToken = env.OPENCODE_GATEWAY_TOKEN?.trim() || undefined;
  const mode = rawAuth?.mode ?? (rawAuth?.token !== undefined ? "bearer" : undefined);
  if (mode === "oauth2") {
    if (envToken) {
      throw new UserError("OPENCODE_GATEWAY_TOKEN cannot be combined with OAuth auth mode");
    }
    if (rawAuth?.token) throw new UserError("OAuth auth mode must not define a static token");
    if (!rawAuth?.resource) throw new UserError("OAuth auth.resource is required");
    const resource = validateOriginUrl(rawAuth.resource, "OAuth resource", true);
    if (!rawAuth.authorizationServers || rawAuth.authorizationServers.length === 0) {
      throw new UserError("OAuth auth.authorizationServers must contain at least one server");
    }
    if (rawAuth.authorizationServers.length !== 1) {
      throw new UserError("R1 supports exactly one OAuth authorization server");
    }
    const authorizationServers = rawAuth.authorizationServers.map((server) =>
      validateOriginUrl(server, "OAuth authorization server", true)
    );
    if (!rawAuth.allowedSubjects || rawAuth.allowedSubjects.length === 0) {
      throw new UserError("OAuth auth.allowedSubjects must explicitly allow at least one owner identity");
    }
    const allowedSubjects: OAuthAllowedSubject[] = rawAuth.allowedSubjects.map((entry) => {
      const issuer = validateOriginUrl(entry.issuer, "OAuth allowed subject issuer", true);
      if (!authorizationServers.includes(issuer)) {
        throw new UserError("OAuth allowed subject issuer must be one of authorizationServers");
      }
      const subject = entry.subject.trim();
      if (!subject) throw new UserError("OAuth allowed subject must not be empty");
      return { issuer, subject };
    });
    const audience = rawAuth.audience?.trim() || resource;
    if (!audience) throw new UserError("OAuth audience must not be empty");
    const requiredScopes = [...new Set((rawAuth.requiredScopes ?? []).map((s) => s.trim()))];
    if (requiredScopes.some((scope) => !scope)) {
      throw new UserError("OAuth requiredScopes must contain non-empty scope names");
    }
    const jwksUri = rawAuth.jwksUri
      ? validateOriginUrl(rawAuth.jwksUri, "OAuth JWKS", true)
      : undefined;
    return {
      mode: "oauth2",
      resource,
      authorizationServers,
      audience,
      requiredScopes,
      allowedSubjects,
      ...(jwksUri ? { jwksUri } : {})
    };
  }

  if (rawAuth?.resource || rawAuth?.authorizationServers || rawAuth?.allowedSubjects) {
    throw new UserError("OAuth fields require auth.mode = oauth2");
  }
  const token = envToken ?? rawAuth?.token;
  if (!token) {
    throw new UserError("MCP auth token is required (auth.token or OPENCODE_GATEWAY_TOKEN)");
  }
  if (Buffer.byteLength(token, "utf8") < 32) {
    throw new UserError("MCP auth token must be at least 32 bytes");
  }
  return { mode: "bearer", token };
}

function formatZodError(error: z.ZodError): string {
  return error.issues
    .map((issue) => `${issue.path.join(".") || "config"}: ${issue.message}`)
    .join("; ");
}

function legacyProjectPermissionsError(value: unknown): string | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const projects = (value as { projects?: unknown }).projects;
  if (!Array.isArray(projects)) return null;
  const project = projects.find(
    (item) =>
      item !== null &&
      typeof item === "object" &&
      !Array.isArray(item) &&
      Object.prototype.hasOwnProperty.call(item, "permissions")
  );
  if (!project) return null;
  const id = (project as { id?: unknown }).id;
  const label = typeof id === "string" && id.trim() ? `Project ${id.trim()}` : "A project";
  return `${label} uses legacy projects[].permissions, which the Gateway no longer supports: OpenCode owns tool permissions. Run "opencode-chatgpt-bridge migrate-permissions --config <path>" (dry-run), then repeat with "--apply", and remove projects[].permissions from this Gateway config.`;
}

export function parseGatewayConfigObject(value: unknown): z.infer<typeof fileSchema> {
  const legacyError = legacyProjectPermissionsError(value);
  if (legacyError) throw new UserError(legacyError);
  try {
    return fileSchema.parse(value);
  } catch (error) {
    if (error instanceof z.ZodError) {
      throw new UserError(`Invalid configuration: ${formatZodError(error)}`);
    }
    throw error;
  }
}

export function loadConfig(argv: string[] = process.argv.slice(2)): GatewayConfig {
  const env = process.env;
  assertNoLegacyEnvironment(env);
  const cli = parseCliOptions(
    argv,
    new Set(["config", "host", "port", "allowed-host", "instructions-file", "opencode-url"])
  );
  const configPathRaw = cli.configPath ?? env.OPENCODE_GATEWAY_CONFIG?.trim();
  if (!configPathRaw) {
    throw new UserError("Configuration file is required (--config or OPENCODE_GATEWAY_CONFIG)");
  }
  const configPath = resolve(configPathRaw);
  const text = readProtectedFileSync(configPath);
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(text);
  } catch {
    throw new UserError(`Configuration file is not valid JSON: ${configPath}`);
  }
  const raw = parseGatewayConfigObject(parsedJson);

  const host = cli.host ?? env.OPENCODE_GATEWAY_HOST?.trim() ?? raw.server?.host ?? "127.0.0.1";
  if (!host) throw new UserError("Server host must not be empty");
  const port =
    cli.port ??
    (env.OPENCODE_GATEWAY_PORT?.trim()
      ? parsePort(env.OPENCODE_GATEWAY_PORT.trim(), "OPENCODE_GATEWAY_PORT")
      : raw.server?.port ?? 8787);
  const envAllowedHosts = env.OPENCODE_GATEWAY_ALLOWED_HOSTS?.split(",")
    .map((value) => value.trim())
    .filter(Boolean);
  const allowedHosts = [
    ...new Set(
      (cli.allowedHosts ??
        (envAllowedHosts && envAllowedHosts.length > 0 ? envAllowedHosts : undefined) ??
        raw.server?.allowedHosts ?? ["127.0.0.1", "localhost"]).map((value) =>
        value.toLowerCase()
      )
    )
  ];
  if (allowedHosts.length === 0) {
    throw new UserError("At least one allowed Host must be configured");
  }

  const username = env.OPENCODE_SERVER_USERNAME?.trim() || "opencode";
  const password = env.OPENCODE_SERVER_PASSWORD;
  if (!password) {
    throw new UserError("OPENCODE_SERVER_PASSWORD is required for OpenCode Basic Auth");
  }
  const baseUrl = validateLoopbackBackendUrl(
    cli.opencodeUrl ?? env.OPENCODE_BASE_URL?.trim() ?? raw.opencode.baseUrl
  );
  const projects = validateProjects(raw.projects);
  const auth = resolveAuth(raw.auth, env);

  const configDirectory = dirname(configPath);
  let instructionsOverride: string | undefined;
  let instructionsBase: string | undefined;
  if (cli.instructionsFile) {
    instructionsOverride = cli.instructionsFile;
    instructionsBase = process.cwd();
  } else if (env.OPENCODE_GATEWAY_INSTRUCTIONS_FILE?.trim()) {
    instructionsOverride = env.OPENCODE_GATEWAY_INSTRUCTIONS_FILE.trim();
    instructionsBase = process.cwd();
  } else if (raw.server?.instructionsFile) {
    instructionsOverride = raw.server.instructionsFile;
    instructionsBase = configDirectory;
  }
  const instructions = loadInstructions(instructionsOverride, instructionsBase);

  const server: GatewayConfig["server"] = {
    host,
    port,
    allowedHosts,
    ...(raw.server?.instructionsFile ? { instructionsFile: raw.server.instructionsFile } : {})
  };

  return {
    server,
    opencode: { baseUrl, username, password },
    auth,
    projects,
    instructions
  };
}

export function loadMigrationConfig(argv: string[] = process.argv.slice(2)): LegacyMigrationConfig {
  const env = process.env;
  assertNoLegacyEnvironment(env);
  const cli = parseCliOptions(argv, new Set(["config", "opencode-url", "apply"]));
  const configPathRaw = cli.configPath ?? env.OPENCODE_GATEWAY_CONFIG?.trim();
  if (!configPathRaw) {
    throw new UserError("Configuration file is required (--config or OPENCODE_GATEWAY_CONFIG)");
  }
  const configPath = resolve(configPathRaw);
  const text = readProtectedFileSync(configPath);
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(text);
  } catch {
    throw new UserError(`Configuration file is not valid JSON: ${configPath}`);
  }
  let raw: z.infer<typeof legacyFileSchema>;
  try {
    raw = legacyFileSchema.parse(parsedJson);
  } catch (error) {
    if (error instanceof z.ZodError) {
      throw new UserError(`Invalid configuration: ${formatZodError(error)}`);
    }
    throw error;
  }
  const username = env.OPENCODE_SERVER_USERNAME?.trim() || "opencode";
  const password = env.OPENCODE_SERVER_PASSWORD;
  if (!password) {
    throw new UserError("OPENCODE_SERVER_PASSWORD is required for OpenCode Basic Auth");
  }
  const baseUrl = validateLoopbackBackendUrl(
    cli.opencodeUrl ?? env.OPENCODE_BASE_URL?.trim() ?? raw.opencode.baseUrl
  );
  const legacyPermissions = raw.projects.map(
    (project) => validateLegacyProjectPermissions(project.permissions) ?? []
  );
  const projectInputs = raw.projects.map(({ permissions: _permissions, ...project }) => project);
  const projects = validateProjects(projectInputs);
  return {
    apply: cli.apply === true,
    opencode: { baseUrl, username, password },
    projects: projects.map((project, index) => ({
      project,
      legacyPermissions: legacyPermissions[index] ?? []
    }))
  };
}

export function maskToken(token?: string): string | undefined {
  if (!token) return undefined;
  if (token.length <= 8) return "********";
  return `${token.slice(0, 4)}…${token.slice(-4)}`;
}

export function resolveConfigPath(rawPath: string): string {
  return isAbsolute(rawPath) ? resolve(rawPath) : resolve(process.cwd(), rawPath);
}
