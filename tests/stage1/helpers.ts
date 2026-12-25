import { execFile, spawn } from "node:child_process";
import { createServer, request as httpRequest } from "node:http";
import type { Server as HttpServer } from "node:http";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import net from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createProtectedFile } from "../../src/security/secure-file.js";
import { startHttpServer } from "../../src/server/http.js";
import { fixturePath } from "../helpers/opencode-v2-mock.js";

export const repoRoot = fileURLToPath(new URL("../..", import.meta.url));
export const tsxCli = createRequire(import.meta.url).resolve("tsx/cli");
export const cliEntry = join(repoRoot, "src", "cli.ts");
export const VALID_TOKEN = "0123456789abcdef".repeat(4);
export const OTHER_TOKEN = "fedcba9876543210".repeat(4);
export const BACKEND_PASSWORD = "fixture-backend-password";
export const PROJECT_ID = "fixture-project";
export const PROJECT_NAME = "Fixture Project";

export type FixtureProject = {
  id: string;
  name: string;
  directory: string;
  allowedSessionIds?: string[];
  permissions?: Array<{ action: string; resource: string; effect: "allow" | "deny" | "ask" }>;
};

export type JsonConfig = {
  server: {
    host?: string;
    port?: number;
    allowedHosts?: string[];
    instructionsFile?: string;
  };
  opencode: { baseUrl?: string };
  auth?: { token?: string };
  projects?: unknown[];
};

export async function makeTempDir(prefix: string): Promise<string> {
  return await mkdtemp(join(tmpdir(), prefix));
}

export async function makeProjectDir(root: string, name = "project"): Promise<string> {
  const dir = join(root, name);
  await mkdir(dir, { recursive: true });
  return await realpath(dir);
}

export async function writeJson(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await rm(path, { force: true });
  await createProtectedFile(path, JSON.stringify(value, null, 2) + "\n");
}

export async function writeUnprotectedJson(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify(value, null, 2) + "\n", "utf8");
}

export async function readJsonFile<T = JsonConfig>(path: string): Promise<T> {
  return JSON.parse(await readFile(path, "utf8")) as T;
}

export async function readOptionalText(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8");
  } catch {
    return undefined;
  }
}

export function defaultInstructionsPath(): string {
  return join(repoRoot, "MCP-INSTRUCTIONS.md");
}

export async function loadResolvedInstructions(overridePath?: string): Promise<{
  source: "default" | "override";
  path: string;
  text: string;
  bytes: number;
}> {
  const path = overridePath ?? defaultInstructionsPath();
  const text = (await readOptionalText(path)) ?? "";
  return {
    source: overridePath ? "override" : "default",
    path,
    text,
    bytes: Buffer.byteLength(text, "utf8")
  };
}

export function validConfigObject(options: {
  projectDir: string;
  token?: string | null;
  backendUrl?: string;
  port?: number;
  allowedHosts?: string[];
  instructionsFile?: string;
}): JsonConfig {
  const config: JsonConfig = {
    server: {
      host: "127.0.0.1",
      port: options.port ?? 8787,
      allowedHosts: options.allowedHosts ?? ["127.0.0.1", "localhost"]
    },
    opencode: { baseUrl: options.backendUrl ?? "http://127.0.0.1:4096" },
    projects: [{ id: PROJECT_ID, name: PROJECT_NAME, directory: options.projectDir }]
  };
  if (options.token !== null) config.auth = { token: options.token ?? VALID_TOKEN };
  if (options.instructionsFile) config.server.instructionsFile = options.instructionsFile;
  return config;
}

export type CliResult = {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
};

export async function runCli(
  args: string[],
  options: { cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number } = {}
): Promise<CliResult> {
  const child = spawn(process.execPath, [tsxCli, cliEntry, ...args], {
    cwd: options.cwd ?? repoRoot,
    env: { ...process.env, ...options.env },
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true
  });
  let stdout = "";
  let stderr = "";
  let timedOut = false;
  child.stdout.on("data", (chunk: Buffer) => {
    stdout += chunk.toString("utf8");
  });
  child.stderr.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8");
  });

  return await new Promise<CliResult>((resolve) => {
    let settled = false;
    const finish = (value: CliResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, options.timeoutMs ?? 30_000);
    child.once("error", (error) => {
      finish({ code: -1, signal: null, stdout, stderr: `${stderr}${error.message}`, timedOut });
    });
    child.once("close", (code, signal) => {
      finish({ code, signal, stdout, stderr, timedOut });
    });
  });
}

export async function freePort(): Promise<number> {
  return await new Promise<number>((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

export type MockOpencode = {
  url: string;
  requests: string[];
  close: () => Promise<void>;
};

export async function startMockOpencode(): Promise<MockOpencode> {
  const info = JSON.parse(await readFile(fixturePath("responses/server-info.json"), "utf8")) as unknown;
  const requests: string[] = [];
  const server = createServer((req, res) => {
    requests.push(`${req.method ?? "GET"} ${(req.url ?? "/").split("?")[0]}`);
    if (req.method === "GET" && (req.url ?? "").split("?")[0] === "/api/info") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(info));
      return;
    }
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ _tag: "NotFoundError", message: "Not found" }));
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: async () => {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  };
}

export type TestGatewayConfig = {
  host: string;
  port: number;
  autoPort: boolean;
  allowedHosts: string[];
  allowedRoots: string[];
  bridgeToken?: string;
  opencodeBaseUrl: string;
  opencodeBin: string;
  opencodeHost: string;
  opencodePortStart: number;
  opencodeUsername: string;
  opencodePassword: string;
  stateDir: string;
  tunnel: "none";
  tailscaleBin: string;
  cloudflaredBin: string;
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
  auth: {
    mode?: "bearer" | "oauth2";
    token?: string;
    resource?: string;
    authorizationServers?: string[];
    audience?: string;
    requiredScopes?: string[];
    allowedSubjects?: Array<{ issuer: string; subject: string }>;
    jwksUri?: string;
  };
  projects: FixtureProject[];
  instructions: {
    source: "default" | "override";
    path: string;
    text: string;
    bytes: number;
  };
};

export async function makeTestGatewayConfig(options: {
  port: number;
  projectDir: string;
  stateDir: string;
  backendUrl: string;
  token?: string | null;
  host?: string;
  allowedHosts?: string[];
  instructionsFile?: string;
  instructionsText?: string;
  autoPort?: boolean;
}): Promise<TestGatewayConfig> {
  const host = options.host ?? "127.0.0.1";
  const allowedHosts = options.allowedHosts ?? ["127.0.0.1", "localhost"];
  const token = options.token === null ? undefined : (options.token ?? VALID_TOKEN);
  const resolvedInstructions = options.instructionsFile
    ? {
        source: "override" as const,
        path: options.instructionsFile,
        text: options.instructionsText ?? (await readOptionalText(options.instructionsFile)) ?? "",
        bytes: Buffer.byteLength(
          options.instructionsText ?? (await readOptionalText(options.instructionsFile)) ?? "",
          "utf8"
        )
      }
    : await loadResolvedInstructions();
  const project = { id: PROJECT_ID, name: PROJECT_NAME, directory: options.projectDir };
  return {
    host,
    port: options.port,
    autoPort: options.autoPort ?? false,
    allowedHosts,
    allowedRoots: [options.projectDir],
    ...(token === undefined ? {} : { bridgeToken: token }),
    opencodeBaseUrl: options.backendUrl,
    opencodeBin: "opencode",
    opencodeHost: "127.0.0.1",
    opencodePortStart: 4096,
    opencodeUsername: "opencode",
    opencodePassword: BACKEND_PASSWORD,
    stateDir: options.stateDir,
    tunnel: "none",
    tailscaleBin: "tailscale",
    cloudflaredBin: "cloudflared",
    server: {
      host,
      port: options.port,
      allowedHosts,
      ...(options.instructionsFile ? { instructionsFile: options.instructionsFile } : {})
    },
    opencode: { baseUrl: options.backendUrl, username: "opencode", password: BACKEND_PASSWORD },
    auth: token === undefined ? {} : { token },
    projects: [project],
    instructions: resolvedInstructions
  };
}

export type TestServer = {
  httpServer: HttpServer;
  port: number;
  close: () => Promise<void>;
};

export async function startTestServer(config: TestGatewayConfig): Promise<TestServer> {
  const runtime = { config } as unknown as Parameters<typeof startHttpServer>[0];
  const httpServer = await startHttpServer(runtime);
  const address = httpServer.address();
  const port = typeof address === "object" && address ? address.port : config.port;
  return {
    httpServer,
    port,
    close: async () => {
      httpServer.closeAllConnections?.();
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    }
  };
}

export type RawResponse = {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
};

export function rawHttpRequest(
  port: number,
  options: {
    method?: string;
    path?: string;
    headers?: Record<string, string>;
    body?: string;
  } = {}
): Promise<RawResponse> {
  return new Promise<RawResponse>((resolve, reject) => {
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port,
        method: options.method ?? "GET",
        path: options.path ?? "/",
        headers: options.headers,
        agent: false
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8")
          });
        });
      }
    );
    req.once("error", reject);
    if (options.body !== undefined) req.write(options.body);
    req.end();
  });
}

export function initializeBody(padding = 0): string {
  return JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2025-11-25",
      capabilities: {},
      clientInfo: { name: "stage1-test", version: "1.0.0" },
      ...(padding > 0 ? { _meta: { padding: "x".repeat(padding) } } : {})
    }
  });
}

export async function connectMcp(
  port: number,
  token: string
): Promise<{ client: Client; close: () => Promise<void> }> {
  const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } }
  });
  const client = new Client({ name: "stage1-test", version: "1.0.0" });
  await client.connect(transport);
  return {
    client,
    close: async () => {
      await client.close().catch(() => undefined);
    }
  };
}

const execFileAsync = promisify(execFile);

export async function currentWindowsUserSid(): Promise<string> {
  const script = "[System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value";
  const { stdout } = await execFileAsync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command", script],
    { timeout: 10_000 }
  );
  return stdout.trim();
}

export type WindowsAclRule = {
  type: string;
  sid: string;
  rights: string;
  inherited: boolean;
};

export type WindowsAcl = {
  protected: boolean;
  ownerSid: string;
  rules: WindowsAclRule[];
};

export async function readWindowsAcl(path: string): Promise<WindowsAcl> {
  const script = [
    "$ErrorActionPreference = 'Stop'",
    "$a = [System.IO.File]::GetAccessControl($env:ACL_PROBE_PATH)",
    "$rules = @($a.Access | ForEach-Object { $rule = $_; $sid = $rule.IdentityReference.Value; try { $sid = $rule.IdentityReference.Translate([System.Security.Principal.SecurityIdentifier]).Value } catch {}; [pscustomobject]@{ type = $rule.AccessControlType.ToString(); sid = $sid; rights = $rule.FileSystemRights.ToString(); inherited = $rule.IsInherited } })",
    "[pscustomobject]@{ protected = $a.AreAccessRulesProtected; ownerSid = $a.GetOwner([System.Security.Principal.SecurityIdentifier]).Value; rules = $rules } | ConvertTo-Json -Compress -Depth 5"
  ].join("; ");
  const env: NodeJS.ProcessEnv = { ...process.env, ACL_PROBE_PATH: path };
  delete env.PSModulePath;
  const { stdout } = await execFileAsync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command", script],
    {
      env,
      timeout: 10_000
    }
  );
  const parsed = JSON.parse(stdout.trim()) as Omit<WindowsAcl, "rules"> & {
    rules: WindowsAclRule | WindowsAclRule[] | null;
  };
  const rules = parsed.rules === null ? [] : Array.isArray(parsed.rules) ? parsed.rules : [parsed.rules];
  return { protected: parsed.protected, ownerSid: parsed.ownerSid, rules };
}
