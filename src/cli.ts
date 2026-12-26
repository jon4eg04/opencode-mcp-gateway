#!/usr/bin/env node
import process from "node:process";
import { initConfig } from "./config/bootstrap.js";
import { formatUserError, UserError } from "./errors.js";
import { loadConfig, parseCliOptions, type GatewayConfig } from "./config/gateway.js";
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
  opencode-chatgpt-bridge help

Options:
  --config <path>             JSON gateway configuration file
  --host <host>               Bridge bind host, default 127.0.0.1
  --port <port>               Bridge port, default 8787
  --allowed-host <host>       Allowed Host header (repeatable)
  --instructions-file <path>  Trusted MCP Server Instructions override
  --opencode-url <url>        Existing loopback OpenCode v2 backend URL
  --force                     Explicitly replace a protected config in init

Configuration is loaded from --config or OPENCODE_GATEWAY_CONFIG.
Tunnel and OS service management are outside the Gateway; configure the network
route externally. Legacy service commands return an unsupported error.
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
