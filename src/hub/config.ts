import { randomBytes } from "node:crypto";
import { lstatSync } from "node:fs";
import { isIP } from "node:net";
import { dirname, resolve } from "node:path";
import { z } from "zod/v4";
import {
  assertNoLegacyEnvironment,
  authSchema,
  formatZodError,
  parseCliOptions,
  parsePort,
  resolveAuth,
  serverSchema,
  type AuthConfig
} from "../config/gateway.js";
import { UserError } from "../errors.js";
import {
  DEFAULT_HUB_INSTRUCTIONS_PATH,
  loadInstructions,
  type LoadedInstructions
} from "../mcp/instructions.js";
import { MAX_SERIALIZED_TOOL_RESULT_BYTES } from "../mcp/results.js";
import { isLoopbackHostname } from "../security/loopback.js";
import { PROJECT_ID_PATTERN } from "../security/projects.js";
import {
  createProtectedFile,
  readProtectedFileSync,
  replaceProtectedFile,
  verifyProtectedFile
} from "../security/secure-file.js";

export const MAX_HUB_NODES = 16;
export const MAX_HUB_PROJECTS = 128;

export type HubProjectAllowlistEntry = {
  projectId: string;
  name: string;
};

export type HubNodeConfig = {
  nodeId: string;
  name: string;
  endpoint: string;
  token: string;
  projects: HubProjectAllowlistEntry[];
};

export type HubConfig = {
  mode: "hub";
  readOnly: boolean;
  server: {
    host: string;
    port: number;
    allowedHosts: string[];
    instructionsFile?: string;
  };
  auth: AuthConfig;
  nodes: HubNodeConfig[];
  instructions: LoadedInstructions;
};

const nodeIdSchema = z.string();
const hubProjectSchema = z
  .object({
    projectId: z.string(),
    name: z.string()
  })
  .strict();

const hubNodeSchema = z
  .object({
    nodeId: z.string(),
    name: z.string(),
    endpoint: z.string(),
    token: z.string(),
    projects: z.array(hubProjectSchema)
  })
  .strict();

const hubFileSchema = z
  .object({
    mode: z.literal("hub"),
    readOnly: z.boolean().optional(),
    server: serverSchema.optional(),
    auth: authSchema.optional(),
    nodes: z.array(hubNodeSchema)
  })
  .strict();

const HUB_CLI_OPTIONS = new Set([
  "config",
  "host",
  "port",
  "allowed-host",
  "instructions-file"
]);

const HUB_INIT_CLI_OPTIONS = new Set(["config", "force"]);

const STANDALONE_ENV_KEYS = [
  "OPENCODE_GATEWAY_CONFIG",
  "OPENCODE_GATEWAY_HOST",
  "OPENCODE_GATEWAY_PORT",
  "OPENCODE_GATEWAY_ALLOWED_HOSTS",
  "OPENCODE_GATEWAY_TOKEN",
  "OPENCODE_GATEWAY_INSTRUCTIONS_FILE",
  "OPENCODE_BASE_URL",
  "OPENCODE_SERVER_USERNAME",
  "OPENCODE_SERVER_PASSWORD"
] as const;

const NODE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const SAFE_BEARER_TOKEN_PATTERN = /^[A-Za-z0-9._~+/=-]{32,512}$/;
const AGGREGATE_ISSUE_BOUND_CHARS = 64;

function validateDisplayText(value: string, label: string): string {
  const text = value.trim();
  if (
    text.length === 0 ||
    text.length > 128 ||
    Buffer.byteLength(text, "utf8") > 512 ||
    /[\u0000-\u001f\u007f]/.test(text)
  ) {
    throw new UserError(`${label} must be 1-128 printable characters (max 512 bytes)`);
  }
  return text;
}

function validateNodeEndpoint(value: string, nodeId: string): { endpoint: string; port: number } {
  if (
    value.length === 0 ||
    value.length > 256 ||
    value !== value.trim() ||
    /[\s\u0000-\u001f\u007f]/.test(value)
  ) {
    throw new UserError(`Node ${nodeId} endpoint must be an exact loopback http://.../mcp URL`);
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new UserError(`Node ${nodeId} endpoint is not a valid URL`);
  }
  if (url.protocol !== "http:") {
    throw new UserError(`Node ${nodeId} endpoint must use http on loopback`);
  }
  if (url.username || url.password) {
    throw new UserError(`Node ${nodeId} endpoint must not contain credentials`);
  }
  if (url.search || url.hash) {
    throw new UserError(`Node ${nodeId} endpoint must not contain a query or fragment`);
  }
  if (url.pathname !== "/mcp") {
    throw new UserError(`Node ${nodeId} endpoint must use the fixed /mcp path`);
  }
  const endpointHost = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  const literalLoopback =
    endpointHost === "::1" ||
    (isIP(endpointHost) === 4 && endpointHost.split(".")[0] === "127");
  if (!literalLoopback) {
    throw new UserError(
      `Node ${nodeId} endpoint must use a literal loopback IP address (no DNS names)`
    );
  }
  if (!url.port) {
    throw new UserError(`Node ${nodeId} endpoint must include an explicit loopback port`);
  }
  const port = Number(url.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new UserError(`Node ${nodeId} endpoint port is out of range`);
  }
  if (value !== url.href) {
    throw new UserError(
      `Node ${nodeId} endpoint must be a canonical http://<loopback>:<port>/mcp URL`
    );
  }
  return { endpoint: url.href, port };
}

function validateNodeToken(value: string, nodeId: string): string {
  if (!SAFE_BEARER_TOKEN_PATTERN.test(value)) {
    throw new UserError(
      `Node ${nodeId} token must be a unique bearer token of 32-512 safe ASCII token characters (A-Z, a-z, 0-9, '.', '_', '~', '+', '/', '=', '-')`
    );
  }
  return value;
}

function validateHubBearerToken(token: string): void {
  if (!SAFE_BEARER_TOKEN_PATTERN.test(token)) {
    throw new UserError(
      "Hub bearer token must use 32-512 safe ASCII token characters (A-Z, a-z, 0-9, '.', '_', '~', '+', '/', '=', '-')"
    );
  }
}

export function assertNoHubNodePortConflict(
  nodes: readonly HubNodeConfig[],
  hubPort: number
): void {
  for (const node of nodes) {
    const nodePort = Number(new URL(node.endpoint).port);
    if (nodePort === hubPort) {
      throw new UserError(
        `Node ${node.nodeId} endpoint port must not overlap the Hub listener port`
      );
    }
  }
}

function assertAggregateOutputBound(nodes: HubNodeConfig[]): void {
  const issue = "x".repeat(AGGREGATE_ISSUE_BOUND_CHARS);
  const structured = {
    projects: nodes.flatMap((node) =>
      node.projects.map((project) => ({
        id: project.projectId,
        name: project.name,
        available: false,
        nodeId: node.nodeId,
        nodeName: node.name,
        status: "available",
        issue
      }))
    ),
    partial: true,
    nodes: nodes.map((node) => ({
      nodeId: node.nodeId,
      nodeName: node.name,
      status: "unavailable",
      projectCount: node.projects.length,
      availableProjectCount: node.projects.length,
      issue
    })),
    limitations: ["some_nodes_or_projects_are_not_available"]
  };
  const envelope = {
    structuredContent: structured,
    content: [{ type: "text", text: JSON.stringify(structured) }]
  };
  const bytes = Buffer.byteLength(JSON.stringify(envelope), "utf8");
  if (bytes > MAX_SERIALIZED_TOOL_RESULT_BYTES) {
    throw new UserError(
      "Hub configuration display names or project count exceed the safe serialized aggregate output bound"
    );
  }
}

function assertDisplayDataHasNoProtectedStrings(
  nodes: HubNodeConfig[],
  auth: AuthConfig
): void {
  const protectedValues = [
    ...new Set(
      [
        ...nodes.map((node) => node.token),
        ...nodes.map((node) => node.endpoint),
        ...(auth.mode === "bearer" ? [auth.token] : [])
      ].filter((value) => value.length > 0)
    )
  ];
  const displayValues: string[] = [];
  for (const node of nodes) {
    displayValues.push(node.nodeId, node.name);
    for (const project of node.projects) {
      displayValues.push(project.projectId, project.name);
    }
  }
  for (const value of displayValues) {
    if (protectedValues.some((secret) => value.includes(secret))) {
      throw new UserError(
        "Configured node/project display data must not contain a known token or endpoint"
      );
    }
  }
}

function assertNoStandaloneEnvironment(env: NodeJS.ProcessEnv): void {
  const conflicting = STANDALONE_ENV_KEYS.filter(
    (key) => typeof env[key] === "string" && env[key] !== ""
  );
  if (conflicting.length > 0) {
    throw new UserError(
      `Standalone Gateway environment variable(s) ${conflicting.join(
        ", "
      )} are not used by Hub mode; unset them and use the protected Hub config (or OPENCODE_HUB_* overrides)`
    );
  }
}

export function parseHubConfigObject(
  value: unknown
): z.infer<typeof hubFileSchema> {
  try {
    return hubFileSchema.parse(value);
  } catch (error) {
    if (error instanceof z.ZodError) {
      throw new UserError(`Invalid Hub configuration: ${formatZodError(error)}`);
    }
    throw error;
  }
}

function validateHubNodes(
  nodes: z.infer<typeof hubNodeSchema>[],
  auth: AuthConfig
): HubNodeConfig[] {
  if (nodes.length === 0) {
    throw new UserError("Hub configuration must explicitly configure at least one node");
  }
  if (nodes.length > MAX_HUB_NODES) {
    throw new UserError(`Hub configuration supports at most ${MAX_HUB_NODES} nodes`);
  }

  const seenNodeIds = new Set<string>();
  const seenEndpoints = new Set<string>();
  const seenPorts = new Map<number, string>();
  const seenTokens = new Set<string>();
  const seenProjectIds = new Set<string>();
  const hubBearerToken = auth.mode === "bearer" ? auth.token : undefined;
  const result: HubNodeConfig[] = [];
  let totalProjects = 0;

  for (const input of nodes) {
    const nodeId = nodeIdSchema.parse(input.nodeId);
    if (!NODE_ID_PATTERN.test(nodeId)) {
      throw new UserError(
        "Node nodeId must start with an alphanumeric character and contain only letters, digits, '.', '_' or '-' (max 64)"
      );
    }
    if (seenNodeIds.has(nodeId)) {
      throw new UserError(`Duplicate nodeId: ${nodeId}`);
    }
    seenNodeIds.add(nodeId);

    const name = validateDisplayText(input.name, `Node ${nodeId} name`);
    const { endpoint, port } = validateNodeEndpoint(input.endpoint, nodeId);
    if (seenEndpoints.has(endpoint)) {
      throw new UserError(`Duplicate node endpoint for ${nodeId}`);
    }
    seenEndpoints.add(endpoint);
    const portOwner = seenPorts.get(port);
    if (portOwner) {
      throw new UserError(`Duplicate node endpoint port for ${nodeId} and ${portOwner}`);
    }
    seenPorts.set(port, nodeId);

    const token = validateNodeToken(input.token, nodeId);
    if (seenTokens.has(token)) {
      throw new UserError("Node bearer tokens must be distinct for each node");
    }
    if (hubBearerToken !== undefined && token === hubBearerToken) {
      throw new UserError("Node bearer tokens must be distinct from the Hub bearer token");
    }
    seenTokens.add(token);

    if (input.projects.length === 0) {
      throw new UserError(`Node ${nodeId} must explicitly allowlist at least one project`);
    }
    if (input.projects.length > MAX_HUB_PROJECTS) {
      throw new UserError(`Node ${nodeId} exceeds the ${MAX_HUB_PROJECTS} project limit`);
    }
    const projects: HubProjectAllowlistEntry[] = [];
    for (const projectInput of input.projects) {
      const projectId = projectInput.projectId;
      if (!PROJECT_ID_PATTERN.test(projectId)) {
        throw new UserError(
          `Project projectId on node ${nodeId} must start with an alphanumeric character and contain only letters, digits, '.', '_' or '-' (max 64)`
        );
      }
      if (seenProjectIds.has(projectId)) {
        throw new UserError(`Duplicate globally scoped projectId: ${projectId}`);
      }
      seenProjectIds.add(projectId);
      totalProjects += 1;
      if (totalProjects > MAX_HUB_PROJECTS) {
        throw new UserError(
          `Hub configuration supports at most ${MAX_HUB_PROJECTS} total projects`
        );
      }
      projects.push({
        projectId,
        name: validateDisplayText(projectInput.name, `Project ${projectId} name`)
      });
    }
    result.push({ nodeId, name, endpoint, token, projects });
  }
  return result;
}

export function validateHubConfigValue(value: unknown): {
  raw: z.infer<typeof hubFileSchema>;
  readOnly: boolean;
  auth: AuthConfig;
  nodes: HubNodeConfig[];
} {
  const raw = parseHubConfigObject(value);
  const readOnly = raw.readOnly ?? true;
  const auth = resolveAuth(raw.auth, {});
  if (auth.mode === "bearer") {
    validateHubBearerToken(auth.token);
  }
  const nodes = validateHubNodes(raw.nodes, auth);
  assertNoHubNodePortConflict(nodes, raw.server?.port ?? 8788);
  assertAggregateOutputBound(nodes);
  assertDisplayDataHasNoProtectedStrings(nodes, auth);
  return { raw, readOnly, auth, nodes };
}

export function loadHubConfig(
  argv: string[] = process.argv.slice(2),
  env: NodeJS.ProcessEnv = process.env
): HubConfig {
  assertNoLegacyEnvironment(env);
  assertNoStandaloneEnvironment(env);
  const cli = parseCliOptions(argv, HUB_CLI_OPTIONS);
  const configPathRaw = cli.configPath ?? env.OPENCODE_HUB_CONFIG?.trim();
  if (!configPathRaw) {
    throw new UserError(
      "Hub configuration file is required (--config or OPENCODE_HUB_CONFIG)"
    );
  }
  const configPath = resolve(configPathRaw);
  let text: string;
  try {
    text = readProtectedFileSync(configPath);
  } catch (error) {
    if (error instanceof UserError) {
      throw new UserError(error.message.split(configPath).join("[hub-config]"));
    }
    throw new UserError("Hub configuration file could not be read safely");
  }
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(text);
  } catch {
    throw new UserError("Hub configuration file is not valid JSON");
  }
  const { raw, readOnly, auth, nodes } = validateHubConfigValue(parsedJson);

  const host = cli.host ?? env.OPENCODE_HUB_HOST?.trim() ?? raw.server?.host ?? "127.0.0.1";
  if (!host || !isLoopbackHostname(host)) {
    throw new UserError("Hub server.host must be a literal loopback address");
  }
  const port =
    cli.port ??
    (env.OPENCODE_HUB_PORT?.trim()
      ? parsePort(env.OPENCODE_HUB_PORT.trim(), "OPENCODE_HUB_PORT")
      : raw.server?.port ?? 8788);
  assertNoHubNodePortConflict(nodes, port);
  const envAllowedHosts = env.OPENCODE_HUB_ALLOWED_HOSTS?.split(",")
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
  if (
    allowedHosts.length > 64 ||
    allowedHosts.some(
      (value) =>
        value.length === 0 ||
        value.length > 255 ||
        /[\s\u0000-\u001f\u007f]/.test(value)
    )
  ) {
    throw new UserError("Hub server.allowedHosts contains an invalid or excessive host entry");
  }

  const configDirectory = dirname(configPath);
  let instructionsOverride: string | undefined;
  let instructionsBase: string | undefined;
  if (cli.instructionsFile) {
    instructionsOverride = cli.instructionsFile;
    instructionsBase = process.cwd();
  } else if (env.OPENCODE_HUB_INSTRUCTIONS_FILE?.trim()) {
    instructionsOverride = env.OPENCODE_HUB_INSTRUCTIONS_FILE.trim();
    instructionsBase = process.cwd();
  } else if (raw.server?.instructionsFile) {
    instructionsOverride = raw.server.instructionsFile;
    instructionsBase = configDirectory;
  }
  const instructions = loadInstructions(
    instructionsOverride,
    instructionsBase,
    DEFAULT_HUB_INSTRUCTIONS_PATH
  );

  return {
    mode: "hub",
    readOnly,
    server: {
      host,
      port,
      allowedHosts,
      ...(raw.server?.instructionsFile
        ? { instructionsFile: raw.server.instructionsFile }
        : {})
    },
    auth,
    nodes,
    instructions
  };
}

export function buildInitialHubConfigObject(): Record<string, unknown> {
  return {
    mode: "hub",
    readOnly: true,
    server: {
      host: "127.0.0.1",
      port: 8788,
      allowedHosts: ["127.0.0.1", "localhost"]
    },
    auth: {
      mode: "bearer",
      token: randomBytes(32).toString("hex")
    },
    // Routes are added explicitly after node configs/tokens are provisioned;
    // a Hub config with no nodes is intentionally not startable/valid.
    nodes: []
  };
}

export async function initHubConfig(options: {
  configPath: string;
  force?: boolean;
}): Promise<{ path: string; created: boolean }> {
  const configPath = resolve(options.configPath);
  let existingInfo: ReturnType<typeof lstatSync> | undefined;
  try {
    existingInfo = lstatSync(configPath);
  } catch (error) {
    const code =
      typeof error === "object" && error && "code" in error
        ? (error as { code?: unknown }).code
        : undefined;
    if (code !== "ENOENT") {
      throw new UserError(`Config path cannot be inspected safely: ${configPath}`);
    }
  }
  if (existingInfo?.isSymbolicLink()) {
    throw new UserError("Config file is not private: symbolic links are not allowed");
  }
  if (existingInfo && !existingInfo.isFile()) {
    throw new UserError("Config path is not a regular file");
  }
  const exists = Boolean(existingInfo);
  if (exists && !options.force) {
    throw new UserError(
      `Config already exists: ${configPath}. Use --force to overwrite a protected config explicitly.`
    );
  }
  if (exists) {
    await verifyProtectedFile(configPath);
  }

  const content = JSON.stringify(buildInitialHubConfigObject(), null, 2) + "\n";
  if (exists) {
    await replaceProtectedFile(configPath, content);
  } else {
    await createProtectedFile(configPath, content);
  }
  return { path: configPath, created: true };
}

export { HUB_INIT_CLI_OPTIONS };
