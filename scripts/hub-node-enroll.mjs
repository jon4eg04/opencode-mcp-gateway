#!/usr/bin/env node
import process from "node:process";
import { lstat } from "node:fs/promises";
import { resolve } from "node:path";

const HELP = `Hub/node enrollment helper (run pnpm run build first)

Usage:
  node scripts/hub-node-enroll.mjs init-node --config <path>
      --project <id=Name=/absolute/project/dir> [--project ...]
      [--opencode-url <loopback-http-url>] [--host <loopback-host>]
      [--port <port>] [--allowed-hosts a,b] [--token-out <protected-file>]
      [--force] [--dry-run]

  node scripts/hub-node-enroll.mjs add --hub-config <path>
      --node-id <stable-id> --name <display-name> --endpoint <http://loopback:port/mcp>
      --project <projectId=Display Name> [--project ...]
      (--token-file <protected-token-file> | --node-config <protected-node-config>)
      [--backup <protected-backup-file>] [--dry-run]

  node scripts/hub-node-enroll.mjs remove --hub-config <path>
      --node-id <stable-id> [--backup <protected-backup-file>] [--dry-run]

  node scripts/hub-node-enroll.mjs check --hub-config <path>
  node scripts/hub-node-enroll.mjs help

The helper only edits protected config files; it never prints tokens, auto-registers
nodes, discovers secrets, creates tunnels, or installs OS services.
`;

function parseArgs(argv) {
  const flags = {};
  const repeatable = { project: [] };
  for (let index = 0; index < argv.length; index += 1) {
    const raw = argv[index];
    if (!raw || !raw.startsWith("--")) {
      throw new Error(`Unexpected argument: ${raw ?? ""}`);
    }
    const key = raw.slice(2);
    if (key === "force" || key === "dry-run") {
      flags[key] = true;
      continue;
    }
    const next = argv[index + 1];
    if (next === undefined || next.startsWith("--")) {
      throw new Error(`Option --${key} requires a value`);
    }
    index += 1;
    if (key === "project") repeatable.project.push(next);
    else if (Object.prototype.hasOwnProperty.call(flags, key)) {
      throw new Error(`Option --${key} may only be specified once`);
    } else flags[key] = next;
  }
  return { flags, projects: repeatable.project };
}

async function pathExists(path) {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if (error && typeof error === "object" && error.code === "ENOENT") return false;
    throw error;
  }
}

function parseProjectSpec(spec, mode) {
  if (mode === "node") {
    const first = spec.indexOf("=");
    const second = spec.indexOf("=", first + 1);
    if (first <= 0 || second <= first + 1 || second === spec.length - 1) {
      throw new Error("Node --project must use id=Name=/absolute/project/dir");
    }
    return {
      id: spec.slice(0, first),
      name: spec.slice(first + 1, second),
      directory: spec.slice(second + 1)
    };
  }
  const equals = spec.indexOf("=");
  if (equals <= 0 || equals === spec.length - 1) {
    throw new Error("Hub --project must use projectId=Display Name");
  }
  return {
    projectId: spec.slice(0, equals),
    name: spec.slice(equals + 1)
  };
}

function requireFlag(flags, name) {
  const value = flags[name];
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`Missing required option --${name}`);
  }
  return value;
}

async function loadModules() {
  try {
    const [secure, enroll, config, gateway] = await Promise.all([
      import("../dist/security/secure-file.js"),
      import("../dist/hub/enroll.js"),
      import("../dist/hub/config.js"),
      import("../dist/config/gateway.js")
    ]);
    return { secure, enroll, config, gateway };
  } catch {
    throw new Error("Run `pnpm run build` before using this helper");
  }
}

async function backupProtected(secure, sourceText, backupPath) {
  if (await pathExists(backupPath)) {
    throw new Error(`Backup path already exists: ${backupPath}`);
  }
  await secure.createProtectedFile(backupPath, sourceText);
}

async function main() {
  const argv = process.argv.slice(2);
  const command = argv[0];
  if (!command || command === "help" || command === "--help" || command === "-h") {
    console.log(HELP);
    return;
  }
  const { flags, projects: projectSpecs } = parseArgs(argv.slice(1));
  const modules = await loadModules();
  const { secure, enroll, config } = modules;

  if (command === "init-node") {
    const configPath = resolve(requireFlag(flags, "config"));
    const existing = await pathExists(configPath);
    if (existing && !flags.force) {
      throw new Error(
        `Config already exists: ${configPath}. Use --force to replace a protected config explicitly.`
      );
    }
    if (existing) await secure.verifyProtectedFile(configPath);
    if (projectSpecs.length === 0) {
      throw new Error("At least one --project id=Name=/absolute/dir is required");
    }
    const allowedHosts =
      typeof flags["allowed-hosts"] === "string"
        ? flags["allowed-hosts"]
            .split(",")
            .map((value) => value.trim())
            .filter(Boolean)
        : undefined;
    const raw = enroll.buildNodeConfigObject({
      projects: projectSpecs.map((spec) => parseProjectSpec(spec, "node")),
      ...(typeof flags["opencode-url"] === "string"
        ? { opencodeBaseUrl: flags["opencode-url"] }
        : {}),
      ...(typeof flags.host === "string" ? { host: flags.host } : {}),
      ...(typeof flags.port === "string"
        ? { port: Number(flags.port) }
        : {}),
      ...(allowedHosts ? { allowedHosts } : {})
    });
    const token = raw.auth.token;
    const tokenOut =
      typeof flags["token-out"] === "string" ? resolve(flags["token-out"]) : undefined;
    if (tokenOut === configPath) {
      throw new Error("--token-out must be a different file from --config");
    }
    if (tokenOut && (await pathExists(tokenOut))) {
      throw new Error(`Token output already exists: ${tokenOut}`);
    }
    console.log(`Node config path: ${configPath}`);
    console.log(`Projects: ${raw.projects.map((project) => project.id).join(", ")}`);
    console.log(`OpenCode URL: ${raw.opencode.baseUrl}`);
    if (tokenOut) console.log(`Protected token output: ${tokenOut}`);
    if (flags["dry-run"]) {
      console.log("Dry run: no config or token file written");
      return;
    }
    const content = JSON.stringify(raw, null, 2) + "\n";
    if (existing) await secure.replaceProtectedFile(configPath, content);
    else await secure.createProtectedFile(configPath, content);
    if (tokenOut) {
      await secure.createProtectedFile(tokenOut, `${token}\n`);
    }
    console.log("Protected node config written; token values were not printed.");
    return;
  }

  if (command === "add") {
    const hubConfigPath = resolve(requireFlag(flags, "hub-config"));
    const nodeId = requireFlag(flags, "node-id");
    const name = requireFlag(flags, "name");
    const endpoint = requireFlag(flags, "endpoint");
    if (projectSpecs.length === 0) {
      throw new Error("At least one --project projectId=DisplayName is required");
    }
    const projects = projectSpecs.map((spec) => parseProjectSpec(spec, "hub"));
    let token;
    if (typeof flags["token-file"] === "string") {
      token = secure.readProtectedFileSync(resolve(flags["token-file"])).trim();
    } else if (typeof flags["node-config"] === "string") {
      const nodeConfig = JSON.parse(
        secure.readProtectedFileSync(resolve(flags["node-config"]))
      );
      if (
        !nodeConfig ||
        typeof nodeConfig !== "object" ||
        nodeConfig.auth?.mode !== "bearer" ||
        typeof nodeConfig.auth?.token !== "string"
      ) {
        throw new Error("Node config must contain a bearer auth.token");
      }
      token = nodeConfig.auth.token;
    } else {
      throw new Error("Provide --token-file or --node-config");
    }
    const currentText = secure.readProtectedFileSync(hubConfigPath);
    const result = enroll.addHubNode(JSON.parse(currentText), {
      nodeId,
      name,
      endpoint,
      token,
      projects
    });
    if (!result.changed) {
      console.log(`Node ${nodeId} is already enrolled with identical settings (no-op).`);
      return;
    }
    console.log(`Node ID: ${nodeId}`);
    console.log(`Endpoint: ${endpoint}`);
    console.log(`Projects: ${projects.map((project) => project.projectId).join(", ")}`);
    if (flags["dry-run"]) {
      console.log("Dry run: no Hub config written");
      return;
    }
    if (typeof flags.backup === "string") {
      await backupProtected(secure, currentText, resolve(flags.backup));
    }
    await secure.replaceProtectedFile(
      hubConfigPath,
      JSON.stringify(result.value, null, 2) + "\n"
    );
    console.log("Protected Hub config updated; token values were not printed.");
    return;
  }

  if (command === "remove") {
    const hubConfigPath = resolve(requireFlag(flags, "hub-config"));
    const nodeId = requireFlag(flags, "node-id");
    const currentText = secure.readProtectedFileSync(hubConfigPath);
    const result = enroll.removeHubNode(JSON.parse(currentText), nodeId);
    if (!result.changed) {
      console.log(`Node ${nodeId} is not configured (no-op).`);
      return;
    }
    if (flags["dry-run"]) {
      console.log(`Dry run: would remove node ${nodeId}`);
      return;
    }
    if (typeof flags.backup === "string") {
      await backupProtected(secure, currentText, resolve(flags.backup));
    }
    await secure.replaceProtectedFile(
      hubConfigPath,
      JSON.stringify(result.value, null, 2) + "\n"
    );
    console.log(`Removed node ${nodeId} from protected Hub config.`);
    return;
  }

  if (command === "check") {
    const hubConfigPath = resolve(requireFlag(flags, "hub-config"));
    const raw = config.parseHubConfigObject(
      JSON.parse(secure.readProtectedFileSync(hubConfigPath))
    );
    const validated = config.validateHubConfigValue(raw);
    console.log("Hub configuration: OK");
    console.log(`Nodes: ${validated.nodes.length}`);
    for (const node of validated.nodes) {
      console.log(
        `  - ${node.nodeId} ${node.endpoint} projects=${node.projects
          .map((project) => project.projectId)
          .join(",")}`
      );
    }
    return;
  }

  throw new Error(`Unknown command: ${command}`);
}

main().catch((error) => {
  const message =
    error instanceof Error && error.message
      ? error.message
      : "Enrollment helper failed";
  console.error(message);
  process.exitCode = 1;
});
