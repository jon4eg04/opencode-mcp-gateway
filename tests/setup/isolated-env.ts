import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll } from "vitest";

// Stage 1 transport tests start several in-process HTTP servers; the legacy server
// registers a pair of process signal listeners per instance until it is refactored.
process.setMaxListeners(30);

const isolatedKeys = [
  "HOME",
  "USERPROFILE",
  "APPDATA",
  "LOCALAPPDATA",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_CACHE_HOME",
  "XDG_STATE_HOME",
  "OPENCODE_BRIDGE_HOST",
  "OPENCODE_BRIDGE_PORT",
  "OPENCODE_BRIDGE_AUTO_PORT",
  "OPENCODE_BRIDGE_ALLOWED_HOSTS",
  "OPENCODE_BRIDGE_ALLOWED_ROOTS",
  "OPENCODE_BRIDGE_TOKEN",
  "OPENCODE_BASE_URL",
  "OPENCODE_SERVER_USERNAME",
  "OPENCODE_SERVER_PASSWORD",
  "OPENCODE_BIN",
  "OPENCODE_BRIDGE_OPENCODE_HOST",
  "OPENCODE_BRIDGE_OPENCODE_PORT_START",
  "OPENCODE_BRIDGE_STATE_DIR",
  "OPENCODE_BRIDGE_TUNNEL",
  "TAILSCALE_BIN",
  "CLOUDFLARED_BIN",
  "OPENCODE_GATEWAY_CONFIG",
  "OPENCODE_GATEWAY_HOST",
  "OPENCODE_GATEWAY_PORT",
  "OPENCODE_GATEWAY_ALLOWED_HOSTS",
  "OPENCODE_GATEWAY_TOKEN",
  "OPENCODE_GATEWAY_INSTRUCTIONS_FILE"
] as const;

const saved = new Map<string, string | undefined>();
for (const key of isolatedKeys) {
  saved.set(key, process.env[key]);
  delete process.env[key];
}

const testRoot = mkdtempSync(join(tmpdir(), "opencode-mcp-gateway-test-"));
const home = join(testRoot, "home");
const appData = join(testRoot, "appdata");
const localAppData = join(testRoot, "local-appdata");
for (const dir of [home, appData, localAppData]) mkdirSync(dir, { recursive: true });

process.env.HOME = home;
process.env.USERPROFILE = home;
process.env.APPDATA = appData;
process.env.LOCALAPPDATA = localAppData;
process.env.XDG_CONFIG_HOME = join(testRoot, "xdg-config");
process.env.XDG_DATA_HOME = join(testRoot, "xdg-data");
process.env.XDG_CACHE_HOME = join(testRoot, "xdg-cache");
process.env.XDG_STATE_HOME = join(testRoot, "xdg-state");
process.env.OPENCODE_BRIDGE_STATE_DIR = join(testRoot, "state");

afterAll(() => {
  for (const [key, value] of saved) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(testRoot, { recursive: true, force: true });
});
