import { randomBytes } from "node:crypto";
import { lstat, open, unlink } from "node:fs/promises";
import { resolve } from "node:path";
import { parseGatewayConfigObject, validateLoopbackBackendUrl } from "../config/gateway.js";
import { UserError } from "../errors.js";
import { isLoopbackHostname } from "../security/loopback.js";
import { validateProjects } from "../security/projects.js";
import {
  createProtectedFile,
  readProtectedFileSync,
  replaceProtectedFile,
  verifyProtectedFile
} from "../security/secure-file.js";
import {
  parseHubConfigObject,
  validateHubConfigValue,
  type HubNodeConfig,
  type HubProjectAllowlistEntry
} from "./config.js";

export type NodeProjectEnrollmentInput = {
  id: string;
  name: string;
  directory: string;
  allowAllSessions?: boolean;
  readDenyPatterns?: string[];
};

export type NodeEnrollmentInput = {
  projects: NodeProjectEnrollmentInput[];
  opencodeBaseUrl?: string;
  host?: string;
  port?: number;
  allowedHosts?: string[];
};

export type HubNodeEnrollmentInput = {
  nodeId: string;
  name: string;
  endpoint: string;
  token: string;
  projects: HubProjectAllowlistEntry[];
};

function normalizedNodeMatches(existing: HubNodeConfig, candidate: HubNodeConfig): boolean {
  return (
    existing.nodeId === candidate.nodeId &&
    existing.name === candidate.name &&
    existing.endpoint === candidate.endpoint &&
    existing.token === candidate.token &&
    existing.projects.length === candidate.projects.length &&
    existing.projects.every(
      (project, index) =>
        project.projectId === candidate.projects[index]?.projectId &&
        project.name === candidate.projects[index]?.name
    )
  );
}

export function buildNodeConfigObject(
  input: NodeEnrollmentInput
): Record<string, unknown> {
  const host = input.host ?? "127.0.0.1";
  if (!isLoopbackHostname(host)) {
    throw new UserError("Node server.host must be a literal loopback address");
  }
  const port = input.port ?? 8787;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new UserError("Node server.port must be between 1 and 65535");
  }
  const allowedHosts = [
    ...new Set(
      (input.allowedHosts ?? ["127.0.0.1", "localhost"]).map((value) =>
        value.trim().toLowerCase()
      )
    )
  ];
  if (
    allowedHosts.length === 0 ||
    allowedHosts.some(
      (value) =>
        value.length === 0 ||
        value.length > 255 ||
        /[\s\u0000-\u001f\u007f]/.test(value)
    )
  ) {
    throw new UserError("Node server.allowedHosts contains an invalid host");
  }
  const baseUrl = validateLoopbackBackendUrl(
    input.opencodeBaseUrl ?? "http://127.0.0.1:4096"
  );
  const projects = validateProjects(input.projects);
  const raw = {
    server: {
      host,
      port,
      allowedHosts
    },
    opencode: { baseUrl },
    auth: {
      mode: "bearer",
      token: randomBytes(32).toString("hex")
    },
    projects
  };
  parseGatewayConfigObject(raw);
  return raw;
}

export function addHubNode(
  configValue: unknown,
  enrollment: HubNodeEnrollmentInput
): { changed: boolean; value: Record<string, unknown> } {
  const current = parseHubConfigObject(configValue);
  const candidateNode: HubNodeConfig = {
    nodeId: enrollment.nodeId,
    name: enrollment.name,
    endpoint: enrollment.endpoint,
    token: enrollment.token,
    projects: enrollment.projects
  };
  const existingIndex = current.nodes.findIndex(
    (node) => node.nodeId === enrollment.nodeId
  );
  if (existingIndex >= 0) {
    const currentValidated = validateHubConfigValue(current);
    const next = {
      ...current,
      nodes: current.nodes.map((node, index) =>
        index === existingIndex ? candidateNode : node
      )
    };
    const validatedNext = validateHubConfigValue(next);
    const normalizedCandidate = validatedNext.nodes[existingIndex];
    const normalizedExisting = currentValidated.nodes[existingIndex];
    if (
      normalizedCandidate &&
      normalizedExisting &&
      normalizedNodeMatches(normalizedExisting, normalizedCandidate)
    ) {
      return { changed: false, value: current as Record<string, unknown> };
    }
    throw new UserError(
      `Node ${enrollment.nodeId} already exists with different settings; remove it explicitly before re-enrolling`
    );
  }
  const next = { ...current, nodes: [...current.nodes, candidateNode] };
  validateHubConfigValue(next);
  return {
    changed: true,
    value: parseHubConfigObject(next) as Record<string, unknown>
  };
}

export function removeHubNode(
  configValue: unknown,
  nodeId: string
): { changed: boolean; value: Record<string, unknown> } {
  const current = parseHubConfigObject(configValue);
  const exists = current.nodes.some((node) => node.nodeId === nodeId);
  if (!exists) {
    return { changed: false, value: current as Record<string, unknown> };
  }
  const remaining = current.nodes.filter((node) => node.nodeId !== nodeId);
  if (remaining.length === 0) {
    throw new UserError(
      "Refusing to remove the last Hub node; configure or decommission the Hub explicitly"
    );
  }
  const next = { ...current, nodes: remaining };
  validateHubConfigValue(next);
  return {
    changed: true,
    value: parseHubConfigObject(next) as Record<string, unknown>
  };
}

export type EnrollmentCommand = "init-node" | "add" | "remove" | "check";

type EnrollmentCommandSpec = {
  values: readonly string[];
  repeatable: readonly string[];
  booleans: readonly string[];
  required: readonly string[];
};

const ENROLLMENT_COMMANDS: Record<EnrollmentCommand, EnrollmentCommandSpec> = {
  "init-node": {
    values: [
      "config",
      "opencode-url",
      "host",
      "port",
      "allowed-hosts",
      "token-out"
    ],
    repeatable: ["project"],
    booleans: ["force", "dry-run"],
    required: ["config"]
  },
  add: {
    values: [
      "hub-config",
      "node-id",
      "name",
      "endpoint",
      "token-file",
      "node-config",
      "backup"
    ],
    repeatable: ["project"],
    booleans: ["dry-run"],
    required: ["hub-config", "node-id", "name", "endpoint"]
  },
  remove: {
    values: ["hub-config", "node-id", "backup"],
    repeatable: [],
    booleans: ["dry-run"],
    required: ["hub-config", "node-id"]
  },
  check: {
    values: ["hub-config"],
    repeatable: [],
    booleans: [],
    required: ["hub-config"]
  }
};

export function parseEnrollmentCliArgs(
  command: string,
  argv: string[]
): { flags: Record<string, string | boolean>; projects: string[] } {
  if (!Object.prototype.hasOwnProperty.call(ENROLLMENT_COMMANDS, command)) {
    throw new UserError(`Unknown enrollment command: ${command}`);
  }
  const spec = ENROLLMENT_COMMANDS[command as EnrollmentCommand];
  const flags: Record<string, string | boolean> = {};
  const projects: string[] = [];

  for (let index = 0; index < argv.length; index += 1) {
    const raw = argv[index];
    if (raw === undefined) continue;
    if (!raw.startsWith("--")) {
      throw new UserError(`Unexpected positional argument: ${raw}`);
    }
    const key = raw.slice(2);
    if (key.length === 0 || key.includes("=")) {
      throw new UserError(`Invalid enrollment option: ${raw}`);
    }
    if (spec.booleans.includes(key)) {
      if (Object.prototype.hasOwnProperty.call(flags, key)) {
        throw new UserError(`Option --${key} may only be specified once`);
      }
      flags[key] = true;
      continue;
    }
    const repeatable = spec.repeatable.includes(key);
    const valueFlag = spec.values.includes(key);
    if (!repeatable && !valueFlag) {
      throw new UserError(`Unknown or disallowed option for ${command}: --${key}`);
    }
    const next = argv[index + 1];
    if (next === undefined || next.startsWith("--")) {
      throw new UserError(`Option --${key} requires a value`);
    }
    index += 1;
    if (repeatable) {
      projects.push(next);
    } else {
      if (Object.prototype.hasOwnProperty.call(flags, key)) {
        throw new UserError(`Option --${key} may only be specified once`);
      }
      flags[key] = next;
    }
  }

  if (
    command === "add" &&
    typeof flags["token-file"] === "string" &&
    typeof flags["node-config"] === "string"
  ) {
    throw new UserError("Options --token-file and --node-config are mutually exclusive");
  }
  for (const required of spec.required) {
    if (!Object.prototype.hasOwnProperty.call(flags, required)) {
      throw new UserError(`Missing required option --${required}`);
    }
  }
  return { flags, projects };
}

async function protectedPathExists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if (
      error &&
      typeof error === "object" &&
      "code" in error &&
      (error as { code?: unknown }).code === "ENOENT"
    ) {
      return false;
    }
    throw new UserError("Protected path could not be inspected safely");
  }
}

export async function withExclusiveConfigLock<T>(
  configPath: string,
  action: () => Promise<T>
): Promise<T> {
  const lockPath = `${resolve(configPath)}.lock`;
  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await open(lockPath, "wx", 0o600);
    await handle.writeFile(`${process.pid}\n`, "utf8");
  } catch (error) {
    const code =
      error && typeof error === "object" && "code" in error
        ? (error as { code?: unknown }).code
        : undefined;
    if (code === "EEXIST") {
      throw new UserError(
        "Config update is locked by another enrollment operation; if a previous helper crashed, inspect/remove the stale lock file next to the config after confirming no update is running"
      );
    }
    throw new UserError("Config update lock could not be created safely");
  }
  try {
    return await action();
  } finally {
    await handle.close().catch(() => undefined);
    await unlink(lockPath).catch(() => undefined);
  }
}

export async function updateProtectedHubConfig(
  configPath: string,
  transform: (
    current: unknown,
    currentText: string
  ) => { changed: boolean; value: Record<string, unknown> },
  options: { backupPath?: string } = {}
): Promise<{ changed: boolean }> {
  const target = resolve(configPath);
  return await withExclusiveConfigLock(target, async () => {
    const currentText = readProtectedFileSync(target);
    let current: unknown;
    try {
      current = JSON.parse(currentText);
    } catch {
      throw new UserError("Hub configuration file is not valid JSON");
    }
    const result = transform(current, currentText);
    if (!result.changed) return { changed: false };
    if (options.backupPath) {
      const backup = resolve(options.backupPath);
      if (await protectedPathExists(backup)) {
        throw new UserError(`Backup path already exists: ${backup}`);
      }
      await createProtectedFile(backup, currentText);
    }
    await replaceProtectedFile(target, JSON.stringify(result.value, null, 2) + "\n");
    return { changed: true };
  });
}

export async function writeProtectedNodeConfig(
  configPath: string,
  raw: Record<string, unknown>,
  options: { force?: boolean; tokenOut?: string } = {}
): Promise<void> {
  const target = resolve(configPath);
  const token = (raw.auth as { token?: unknown } | undefined)?.token;
  if (typeof token !== "string" || token.length === 0) {
    throw new UserError("Node auth.token is required for protected config creation");
  }
  let existingInfo: Awaited<ReturnType<typeof lstat>> | undefined;
  try {
    existingInfo = await lstat(target);
  } catch (error) {
    const code =
      error && typeof error === "object" && "code" in error
        ? (error as { code?: unknown }).code
        : undefined;
    if (code !== "ENOENT") {
      throw new UserError("Node config path could not be inspected safely");
    }
  }
  if (existingInfo?.isSymbolicLink()) {
    throw new UserError("Config file is not private: symbolic links are not allowed");
  }
  if (existingInfo && !existingInfo.isFile()) {
    throw new UserError("Config path is not a regular file");
  }
  if (existingInfo && !options.force) {
    throw new UserError(
      `Config already exists: ${target}. Use --force to replace a protected config explicitly.`
    );
  }
  if (existingInfo) await verifyProtectedFile(target);

  let tokenOutTarget: string | undefined;
  if (options.tokenOut) {
    tokenOutTarget = resolve(options.tokenOut);
    if (tokenOutTarget === target) {
      throw new UserError("--token-out must be a different file from --config");
    }
    if (await protectedPathExists(tokenOutTarget)) {
      throw new UserError(`Token output already exists: ${tokenOutTarget}`);
    }
  }

  const content = JSON.stringify(raw, null, 2) + "\n";
  const writeConfig = async (): Promise<void> => {
    if (existingInfo) await replaceProtectedFile(target, content);
    else await createProtectedFile(target, content);
  };
  if (!tokenOutTarget) {
    await writeConfig();
    return;
  }
  await createProtectedFile(tokenOutTarget, `${token}\n`);
  try {
    await writeConfig();
  } catch (error) {
    try {
      await unlink(tokenOutTarget);
    } catch {
      throw new UserError(
        "Node config could not be written and token output cleanup failed; remove the protected token output manually"
      );
    }
    if (error instanceof UserError) throw error;
    throw new UserError("Node config could not be written; token output was removed");
  }
}
