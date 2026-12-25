#!/usr/bin/env node
import process from "node:process";
import { initConfig } from "./config/bootstrap.js";
import { loadConfig, parseCliOptions, type GatewayConfig } from "./config/gateway.js";
import { fetchWithTimeout } from "./server/fetch.js";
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
  const basic = Buffer.from(
    `${config.opencode.username}:${config.opencode.password}`,
    "utf8"
  ).toString("base64");
  let response: Response;
  try {
    response = await fetchWithTimeout(
      `${config.opencode.baseUrl.replace(/\/$/, "")}/api/info`,
      {
        method: "GET",
        headers: { Accept: "application/json", Authorization: `Basic ${basic}` }
      },
      15_000
    );
  } catch (error) {
    throw new Error(
      `Backend ${config.opencode.baseUrl} is unavailable: ${
        error instanceof Error ? error.message : String(error)
      }`
    );
  }
  if (!response.ok) {
    throw new Error(`Backend health check failed: HTTP ${response.status}`);
  }
  const contentType = response.headers.get("content-type") ?? "";
  if (!contentType.toLowerCase().includes("application/json")) {
    throw new Error("Backend health check returned a non-JSON response; expected OpenCode v2 API");
  }
  const text = await response.text();
  if (Buffer.byteLength(text, "utf8") > 128 * 1024) {
    throw new Error("Backend health response is too large");
  }
  let info: unknown;
  try {
    info = JSON.parse(text);
  } catch {
    throw new Error("Backend health response is not valid JSON");
  }
  const version =
    typeof info === "object" && info !== null && "version" in info
      ? (info as { version?: unknown }).version
      : undefined;
  if (typeof version !== "string" || version.length === 0) {
    throw new Error("Backend health response is missing OpenCode version");
  }
  return version;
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
    throw new Error(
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

  throw new Error(`Unknown command: ${command}`);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
