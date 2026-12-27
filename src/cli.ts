#!/usr/bin/env node
import process from "node:process";
import { initConfig } from "./config/bootstrap.js";
import { formatUserError, UserError } from "./errors.js";
import { loadConfig, parseCliOptions, type GatewayConfig } from "./config/gateway.js";
import { initHubConfig, loadHubConfig } from "./hub/config.js";
import { startHubHttpServer } from "./hub/http.js";
import { HubRuntime } from "./hub/runtime.js";
import { OpencodeClient, OpencodeClientError } from "./opencode/client.js";
import { createRuntime, startHttpServer } from "./server/http.js";

const CONFIG_OPTIONS = new Set([
  "config",
  "host",
  "port",
  "allowed-host",
  "instructions-file",
  "opencode-url"
]);

function printHelp(): void {
  console.log(`opencode-mcp-gateway

Usage:
  opencode-chatgpt-bridge init [--config <path>] [--force]
  opencode-chatgpt-bridge doctor [--config <path>] [options]
  opencode-chatgpt-bridge start [--config <path>] [options]
  opencode-chatgpt-bridge hub-init [--config <path>] [--force]
  opencode-chatgpt-bridge hub-doctor [--config <path>] [options]
  opencode-chatgpt-bridge hub-start [--config <path>] [options]
  opencode-chatgpt-bridge help

Options:
  --config <path>             JSON gateway or Hub configuration file
  --host <host>               Bridge/Hub bind host, default 127.0.0.1
  --port <port>               Bridge port default 8787; Hub port default 8788
  --allowed-host <host>       Allowed Host header (repeatable)
  --instructions-file <path>  Trusted MCP Server Instructions override
  --opencode-url <url>        Existing loopback OpenCode v2 backend URL (node only)
  --force                     Explicitly replace a protected config in init

Node configuration is loaded from --config or OPENCODE_GATEWAY_CONFIG.
Hub configuration is loaded from --config or OPENCODE_HUB_CONFIG and never
requires an OpenCode URL or backend password.
Tunnel and OS service management are outside the Gateway/Hub; configure the
network route externally. Legacy service commands return an unsupported error.
`);
}

async function probeBackend(config: GatewayConfig): Promise<string> {
  const client = new OpencodeClient({
    baseUrl: config.opencode.baseUrl,
    username: config.opencode.username,
    password: config.opencode.password
  });
  try {
    const info = await client.getInfo();
    return info.version;
  } catch (error) {
    if (error instanceof OpencodeClientError) {
      if (error.code === "UNSUPPORTED") {
        throw new UserError(`Backend ${config.opencode.baseUrl} is not supported: ${error.message}`);
      }
      throw new UserError(`Backend ${config.opencode.baseUrl} is unavailable: ${error.message}`);
    }
    throw new UserError(`Backend ${config.opencode.baseUrl} is unavailable: backend request failed`);
  }
}

function printDoctorReport(config: GatewayConfig, backendVersion: string): void {
  console.log("Gateway configuration: OK");
  console.log(`Projects: ${config.projects.length}`);
  for (const project of config.projects) {
    console.log(`  - ${project.id}: ${project.name} (${project.directory})`);
  }
  console.log(`Auth mode: ${config.auth.mode}`);
  console.log(`Backend: OpenCode ${backendVersion}`);
  console.log(
    `MCP instructions: ${config.instructions.text.length} chars (${config.instructions.source})`
  );
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const first = argv[0];
  const command = first === undefined || first.startsWith("--") ? "start" : first;
  const rest = first === undefined || first.startsWith("--") ? argv : argv.slice(1);

  if (command === "help" || rest.includes("--help") || rest.includes("-h")) {
    printHelp();
    return;
  }

  if (
    command === "install-service" ||
    command === "uninstall-service" ||
    command === "service-status"
  ) {
    throw new UserError(
      `Unsupported legacy command "${command}". Tunnel and OS service management are not part of the Gateway; configure the network route and service externally.`
    );
  }

  if (command === "init") {
    const options = parseCliOptions(rest, new Set(["config", "force"]));
    const configPath = options.configPath ?? "gateway.config.json";
    const result = await initConfig({ configPath, force: options.force });
    console.log(`Created protected gateway config: ${result.path}`);
    return;
  }

  if (command === "hub-init") {
    const options = parseCliOptions(rest, new Set(["config", "force"]));
    const configPath = options.configPath ?? "hub.config.json";
    const result = await initHubConfig({ configPath, force: options.force });
    console.log(`Created protected Hub config: ${result.path}`);
    return;
  }

  if (command === "hub-doctor") {
    const config = loadHubConfig(rest);
    const runtime = new HubRuntime(config);
    try {
      const report = await runtime.getStatus();
      const { health, projects } = report;
      console.log("Hub configuration: OK");
      console.log("Mode: hub");
      console.log(`Auth mode: ${config.auth.mode}`);
      console.log(
        `Read-only staging mode: ${config.readOnly ? "yes (mutation tools disabled)" : "no (explicit writable)"}`
      );
      console.log(`Nodes: ${health.nodes.length}`);
      for (const node of health.nodes) {
        const details = [
          node.status,
          node.version ? `gateway ${node.version}` : undefined,
          node.backend?.version ? `backend ${node.backend.version}` : undefined,
          node.failureCategory ? `issue ${node.failureCategory}` : undefined
        ].filter((value): value is string => value !== undefined);
        console.log(`  - ${node.nodeId}: ${details.join(", ")}`);
      }
      console.log(
        `Projects: ${projects.projects.filter((project) => project.available).length}/${projects.projects.length} available`
      );
      for (const project of projects.projects) {
        console.log(
          `  - ${project.id}: ${project.status}${project.issue ? ` (${project.issue})` : ""} [node ${project.nodeId}]`
        );
      }
      console.log(`Aggregate status: ${health.status}`);
      console.log(
        `MCP instructions: ${config.instructions.text.length} chars (${config.instructions.source})`
      );
      if (health.status !== "ok" || projects.partial) {
        process.exitCode = 1;
      }
    } finally {
      runtime.close();
    }
    return;
  }

  if (command === "hub-start") {
    const config = loadHubConfig(rest);
    const runtime = new HubRuntime(config);
    const server = await startHubHttpServer(runtime);
    let closing = false;
    const shutdown = (): void => {
      if (closing) return;
      closing = true;
      runtime.close();
      server.closeAllConnections?.();
      server.close(() => process.exit(0));
      setTimeout(() => process.exit(0), 5_000).unref();
    };
    process.once("SIGINT", shutdown);
    process.once("SIGTERM", shutdown);
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : config.server.port;
    console.log(
      `Hub listening on http://${config.server.host}:${port}/mcp (${config.readOnly ? "read-only staging" : "explicit writable"})`
    );
    return;
  }

  if (command === "doctor") {
    parseCliOptions(rest, CONFIG_OPTIONS);
    const config = loadConfig(rest);
    const version = await probeBackend(config);
    printDoctorReport(config, version);
    return;
  }

  if (command === "start") {
    parseCliOptions(rest, CONFIG_OPTIONS);
    const config = loadConfig(rest);
    const runtime = createRuntime(config);
    const server = await startHttpServer(runtime);
    let closing = false;
    const shutdown = (): void => {
      if (closing) return;
      closing = true;
      server.closeAllConnections?.();
      server.close(() => process.exit(0));
      setTimeout(() => process.exit(0), 5_000).unref();
    };
    process.once("SIGINT", shutdown);
    process.once("SIGTERM", shutdown);
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : config.server.port;
    console.log(`Gateway listening on http://${config.server.host}:${port}/mcp`);
    return;
  }

  throw new UserError(`Unknown command: ${command}`);
}

main().catch((error) => {
  console.error(formatUserError(error));
  process.exitCode = 1;
});
