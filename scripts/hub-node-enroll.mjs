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
      --node-id <stable-id> --name <display-name> --endpoint <http://literal-loopback:port/mcp>
      --project <projectId=Display Name> [--project ...]
      (--token-file <protected-token-file> | --node-config <protected-node-config>)
      [--backup <protected-backup-file>] [--dry-run]

  node scripts/hub-node-enroll.mjs remove --hub-config <path>
      --node-id <stable-id> [--backup <protected-backup-file>] [--dry-run]

  node scripts/hub-node-enroll.mjs check --hub-config <path>
  node scripts/hub-node-enroll.mjs help

The helper only edits protected config files with strict per-command options,
exclusive config lock for read-modify-write, transactional token export cleanup,
no token printing, no silent overwrite and no tunnel/service/registration actions.
`;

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

function requireStringFlag(flags, name) {
  const value = flags[name];
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`Missing required option --${name}`);
  }
  return value;
}

async function loadModules() {
  try {
    const [secure, enroll, config] = await Promise.all([
      import("../dist/security/secure-file.js"),
      import("../dist/hub/enroll.js"),
      import("../dist/hub/config.js")
    ]);
    return { secure, enroll, config };
  } catch {
    throw new Error("Run `pnpm run build` before using this helper");
  }
}

async function main() {
  const argv = process.argv.slice(2);
  const command = argv[0];
  if (!command || command === "help" || command === "--help" || command === "-h") {
    console.log(HELP);
    return;
  }
  const modules = await loadModules();
  const { secure, enroll, config } = modules;
  const { flags, projects: projectSpecs } = enroll.parseEnrollmentCliArgs(
    command,
    argv.slice(1)
  );

  if (command === "init-node") {
    const configPath = resolve(requireStringFlag(flags, "config"));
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
      ...(typeof flags.port === "string" ? { port: Number(flags.port) } : {}),
      ...(allowedHosts ? { allowedHosts } : {})
    });
    const tokenOut =
      typeof flags["token-out"] === "string"
        ? resolve(flags["token-out"])
        : undefined;
    if (flags["dry-run"]) {
      const exists = await pathExists(configPath);
      if (exists && !flags.force) {
        throw new Error(
          `Config already exists: ${configPath}. Use --force to replace a protected config explicitly.`
        );
      }
      if (exists) await secure.verifyProtectedFile(configPath);
      if (tokenOut) {
        if (tokenOut === configPath) {
          throw new Error("--token-out must be a different file from --config");
        }
        if (await pathExists(tokenOut)) {
          throw new Error(`Token output already exists: ${tokenOut}`);
        }
      }
    }
    console.log(`Node config path: ${configPath}`);
    console.log(`Projects: ${raw.projects.map((project) => project.id).join(", ")}`);
    console.log(`OpenCode URL: ${raw.opencode.baseUrl}`);
    if (tokenOut) console.log(`Protected token output: ${tokenOut}`);
    if (flags["dry-run"]) {
      console.log("Dry run: no config or token file written");
      return;
    }
    await enroll.writeProtectedNodeConfig(configPath, raw, {
      ...(flags.force ? { force: true } : {}),
      ...(tokenOut ? { tokenOut } : {})
    });
    console.log("Protected node config written; token values were not printed.");
    return;
  }

  if (command === "add") {
    const hubConfigPath = resolve(requireStringFlag(flags, "hub-config"));
    const nodeId = requireStringFlag(flags, "node-id");
    const name = requireStringFlag(flags, "name");
    const endpoint = requireStringFlag(flags, "endpoint");
    if (projectSpecs.length === 0) {
      throw new Error("At least one --project projectId=DisplayName is required");
    }
    const hasTokenFile = typeof flags["token-file"] === "string";
    const hasNodeConfig = typeof flags["node-config"] === "string";
    if (hasTokenFile === hasNodeConfig) {
      throw new Error("Provide exactly one of --token-file or --node-config");
    }
    let token;
    if (hasTokenFile) {
      token = secure
        .readProtectedFileSync(resolve(String(flags["token-file"])))
        .trim();
    } else {
      const nodeConfig = JSON.parse(
        secure.readProtectedFileSync(resolve(String(flags["node-config"])))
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
    }
    const projects = projectSpecs.map((spec) => parseProjectSpec(spec, "hub"));
    const input = { nodeId, name, endpoint, token, projects };
    const printPlan = () => {
      console.log(`Node ID: ${nodeId}`);
      console.log(`Endpoint: ${endpoint}`);
      console.log(
        `Projects: ${projects.map((project) => project.projectId).join(", ")}`
      );
    };
    if (flags["dry-run"]) {
      const current = JSON.parse(secure.readProtectedFileSync(hubConfigPath));
      const result = enroll.addHubNode(current, input);
      if (!result.changed) {
        console.log(
          `Node ${nodeId} is already enrolled with identical settings (no-op).`
        );
        return;
      }
      printPlan();
      console.log("Dry run: no Hub config written");
      return;
    }
    const result = await enroll.updateProtectedHubConfig(
      hubConfigPath,
      (current) => enroll.addHubNode(current, input),
      typeof flags.backup === "string"
        ? { backupPath: resolve(flags.backup) }
        : {}
    );
    if (!result.changed) {
      console.log(
        `Node ${nodeId} is already enrolled with identical settings (no-op).`
      );
      return;
    }
    printPlan();
    console.log("Protected Hub config updated; token values were not printed.");
    return;
  }

  if (command === "remove") {
    const hubConfigPath = resolve(requireStringFlag(flags, "hub-config"));
    const nodeId = requireStringFlag(flags, "node-id");
    if (flags["dry-run"]) {
      const current = JSON.parse(secure.readProtectedFileSync(hubConfigPath));
      const result = enroll.removeHubNode(current, nodeId);
      if (!result.changed) {
        console.log(`Node ${nodeId} is not configured (no-op).`);
        return;
      }
      console.log(`Dry run: would remove node ${nodeId}`);
      return;
    }
    const result = await enroll.updateProtectedHubConfig(
      hubConfigPath,
      (current) => enroll.removeHubNode(current, nodeId),
      typeof flags.backup === "string"
        ? { backupPath: resolve(flags.backup) }
        : {}
    );
    if (!result.changed) {
      console.log(`Node ${nodeId} is not configured (no-op).`);
      return;
    }
    console.log(`Removed node ${nodeId} from protected Hub config.`);
    return;
  }

  if (command === "check") {
    const hubConfigPath = resolve(requireStringFlag(flags, "hub-config"));
    const raw = config.parseHubConfigObject(
      JSON.parse(secure.readProtectedFileSync(hubConfigPath))
    );
    const validated = config.validateHubConfigValue(raw);
    console.log("Hub configuration: OK");
    console.log(
      `Read-only staging mode: ${validated.readOnly ? "yes" : "no (explicit writable)"}`
    );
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
