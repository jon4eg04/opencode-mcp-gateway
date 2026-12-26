import { rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../../src/config/env.js";
import {
  BACKEND_PASSWORD,
  OTHER_TOKEN,
  PROJECT_ID,
  PROJECT_NAME,
  VALID_TOKEN,
  makeProjectDir,
  makeTempDir,
  validConfigObject,
  writeJson,
  writeUnprotectedJson,
  type FixtureProject
} from "./helpers.js";

type ExpectedRuntimeConfig = {
  server?: { host: string; port: number; allowedHosts: string[] };
  auth?: {
    mode?: "bearer" | "oauth2";
    token?: string;
    resource?: string;
    authorizationServers?: string[];
    audience?: string;
    requiredScopes?: string[];
  };
  projects?: FixtureProject[];
  opencode?: { baseUrl: string; username: string; password: string };
  instructions?: { text: string; source: "default" | "override" };
};

const tempDirs: string[] = [];

async function tempDir(): Promise<string> {
  const dir = await makeTempDir("stage1-config-");
  tempDirs.push(dir);
  return dir;
}

function actualConfig(value: unknown): ExpectedRuntimeConfig {
  return value as ExpectedRuntimeConfig;
}

beforeEach(() => {
  vi.stubEnv("OPENCODE_SERVER_PASSWORD", BACKEND_PASSWORD);
});

afterEach(() => {
  vi.unstubAllEnvs();
});

afterAll(async () => {
  await Promise.all(tempDirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("stage 1 configuration", () => {
  it("loads server, backend, auth, projects and instructions from an explicit JSON config", async () => {
    const root = await tempDir();
    const projectDir = await makeProjectDir(root);
    const configPath = join(root, "gateway.config.json");
    await writeJson(configPath, validConfigObject({ projectDir }));

    const config = actualConfig(loadConfig(["--config", configPath]));

    expect(config.server).toMatchObject({
      host: "127.0.0.1",
      port: 8787,
      allowedHosts: ["127.0.0.1", "localhost"]
    });
    expect(config.auth?.token).toBe(VALID_TOKEN);
    expect(config.projects).toEqual([
      { id: PROJECT_ID, name: PROJECT_NAME, directory: projectDir }
    ]);
    expect(config.opencode).toMatchObject({
      baseUrl: "http://127.0.0.1:4096",
      username: "opencode",
      password: BACKEND_PASSWORD
    });
    expect(typeof config.instructions?.text).toBe("string");
    expect(config.instructions?.source).toBe("default");
  });

  it("applies CLI > env > config > defaults precedence", async () => {
    const root = await tempDir();
    const projectDir = await makeProjectDir(root);
    const configPath = join(root, "gateway.config.json");
    await writeJson(configPath, validConfigObject({ projectDir, port: 8100 }));

    vi.stubEnv("OPENCODE_GATEWAY_PORT", "8200");
    expect(actualConfig(loadConfig(["--config", configPath, "--port", "8300"])).server?.port).toBe(
      8300
    );
    expect(actualConfig(loadConfig(["--config", configPath])).server?.port).toBe(8200);

    vi.unstubAllEnvs();
    vi.stubEnv("OPENCODE_SERVER_PASSWORD", BACKEND_PASSWORD);
    expect(actualConfig(loadConfig(["--config", configPath])).server?.port).toBe(8100);
  });

  it("fails clearly when the configured file is missing or is not valid JSON", async () => {
    const root = await tempDir();
    expect(() => loadConfig(["--config", join(root, "missing.json")])).toThrow(/config|file/i);

    const invalidPath = join(root, "invalid.json");
    await writeFile(invalidPath, "{not-json", "utf8");
    expect(() => loadConfig(["--config", invalidPath])).toThrow();
  });

  it("lets OPENCODE_GATEWAY_TOKEN override auth.token from the JSON config", async () => {
    const root = await tempDir();
    const projectDir = await makeProjectDir(root);
    const configPath = join(root, "gateway.config.json");
    await writeJson(configPath, validConfigObject({ projectDir, token: VALID_TOKEN }));

    vi.stubEnv("OPENCODE_GATEWAY_TOKEN", OTHER_TOKEN);
    const config = actualConfig(loadConfig(["--config", configPath]));
    expect(config.auth?.mode).toBe("bearer");
    expect(config.auth?.token).toBe(OTHER_TOKEN);
  });

  it("accepts OAuth 2.1 Resource Server mode without a static bearer token", async () => {
    const root = await tempDir();
    const projectDir = await makeProjectDir(root);
    const configPath = join(root, "oauth.config.json");
    await writeJson(configPath, {
      ...validConfigObject({ projectDir, token: null }),
      auth: {
        mode: "oauth2",
        resource: "http://127.0.0.1:8787/mcp",
        authorizationServers: ["https://auth.example"],
        audience: "http://127.0.0.1:8787/mcp",
        requiredScopes: ["gateway.use"],
        allowedSubjects: [{ issuer: "https://auth.example", subject: "owner-1" }],
        jwksUri: "http://127.0.0.1:8787/.well-known/jwks.json"
      }
    });

    const config = actualConfig(loadConfig(["--config", configPath]));
    expect(config.auth).toMatchObject({
      mode: "oauth2",
      resource: "http://127.0.0.1:8787/mcp",
      authorizationServers: ["https://auth.example"],
      audience: "http://127.0.0.1:8787/mcp",
      requiredScopes: ["gateway.use"],
      allowedSubjects: [{ issuer: "https://auth.example", subject: "owner-1" }]
    });
    expect(config.auth?.token).toBeUndefined();
  });

  it("rejects incomplete OAuth mode config and insecure non-loopback resource identifiers", async () => {
    const root = await tempDir();
    const projectDir = await makeProjectDir(root);
    const base = validConfigObject({ projectDir, token: null });

    const missingServersPath = join(root, "oauth-missing-servers.json");
    await writeJson(missingServersPath, {
      ...base,
      auth: { mode: "oauth2", resource: "https://gateway.example/mcp" }
    });
    expect(() => loadConfig(["--config", missingServersPath])).toThrow(
      /oauth|authorization|server/i
    );

    const missingResourcePath = join(root, "oauth-missing-resource.json");
    await writeJson(missingResourcePath, {
      ...base,
      auth: { mode: "oauth2", authorizationServers: ["https://auth.example"] }
    });
    expect(() => loadConfig(["--config", missingResourcePath])).toThrow(/oauth|resource/i);

    const insecureResourcePath = join(root, "oauth-insecure-resource.json");
    await writeJson(insecureResourcePath, {
      ...base,
      auth: {
        mode: "oauth2",
        resource: "http://gateway.example/mcp",
        authorizationServers: ["https://auth.example"],
        allowedSubjects: [{ issuer: "https://auth.example", subject: "owner-1" }]
      }
    });
    expect(() => loadConfig(["--config", insecureResourcePath])).toThrow(/https|resource|oauth/i);

    const missingIdentityPath = join(root, "oauth-missing-identity.json");
    await writeJson(missingIdentityPath, {
      ...base,
      auth: {
        mode: "oauth2",
        resource: "http://127.0.0.1:8787/mcp",
        authorizationServers: ["https://auth.example"]
      }
    });
    expect(() => loadConfig(["--config", missingIdentityPath])).toThrow(/identity|subject|allowed/i);
  }, 30_000);

  it("rejects using a config file that is not privately protected", async () => {
    const root = await tempDir();
    const projectDir = await makeProjectDir(root);
    const configPath = join(root, "gateway.config.json");
    await writeUnprotectedJson(configPath, validConfigObject({ projectDir }));
    // Default file creation leaves inherited/unprotected permissions on both supported platforms.

    expect(() => loadConfig(["--config", configPath])).toThrow(/permission|acl|private|protect/i);
  });

  it("accepts strict IPv4/IPv6 loopback and rejects DNS names beginning with 127", async () => {
    const root = await tempDir();
    const projectDir = await makeProjectDir(root);
    const validPath = join(root, "loopback-ipv6.json");
    await writeJson(validPath, validConfigObject({ projectDir, backendUrl: "http://[::1]:4096" }));
    expect(() => loadConfig(["--config", validPath])).not.toThrow();

    for (const badUrl of [
      "http://127.evil.example:4096",
      "http://127.0.0.1.evil.example:4096",
      "http://localhost.evil.example:4096"
    ]) {
      const badPath = join(root, `bad-${Math.random().toString(16).slice(2)}.json`);
      await writeJson(badPath, validConfigObject({ projectDir, backendUrl: badUrl }));
      expect(() => loadConfig(["--config", badPath]), badUrl).toThrow(/loopback|backend/i);
    }

    const badOAuthPath = join(root, "bad-oauth-resource.json");
    await writeJson(badOAuthPath, {
      ...validConfigObject({ projectDir, token: null }),
      auth: {
        mode: "oauth2",
        resource: "http://127.evil.example/mcp",
        authorizationServers: ["https://auth.example"],
        allowedSubjects: [{ issuer: "https://auth.example", subject: "owner-1" }]
      }
    });
    expect(() => loadConfig(["--config", badOAuthPath])).toThrow(/loopback|https|resource/i);
  }, 30_000);

  it("rejects multiple OAuth authorization servers in R1", async () => {
    const root = await tempDir();
    const projectDir = await makeProjectDir(root);
    const configPath = join(root, "oauth-multiple-servers.json");
    await writeJson(configPath, {
      ...validConfigObject({ projectDir, token: null }),
      auth: {
        mode: "oauth2",
        resource: "http://127.0.0.1:8787/mcp",
        authorizationServers: ["https://auth-a.example", "https://auth-b.example"],
        allowedSubjects: [{ issuer: "https://auth-a.example", subject: "owner-1" }]
      }
    });
    expect(() => loadConfig(["--config", configPath])).toThrow(
      /one|single|authorization server/i
    );
  });

  it("rejects a config path that is a symlink on POSIX", async () => {
    if (process.platform === "win32") return;
    const root = await tempDir();
    const projectDir = await makeProjectDir(root);
    const realPath = join(root, "real-config.json");
    await writeJson(realPath, validConfigObject({ projectDir }));
    const linkPath = join(root, "config-link.json");
    await symlink(realPath, linkPath);
    expect(() => loadConfig(["--config", linkPath])).toThrow(/private|symlink|link/i);
  });

  it("rejects a config with no projects", async () => {
    const root = await tempDir();
    const configPath = join(root, "gateway.config.json");
    const projectDir = await makeProjectDir(root);
    await writeJson(configPath, {
      ...validConfigObject({ projectDir }),
      projects: []
    });
    expect(() => loadConfig(["--config", configPath])).toThrow(/project/i);
  });

  it("rejects duplicate project IDs and duplicate canonical directories", async () => {
    const root = await tempDir();
    const firstDir = await makeProjectDir(root, "first");
    const secondDir = await makeProjectDir(root, "second");

    const duplicateIdPath = join(root, "duplicate-id.json");
    await writeJson(duplicateIdPath, {
      ...validConfigObject({ projectDir: firstDir }),
      projects: [
        { id: "same-id", name: "First", directory: firstDir },
        { id: "same-id", name: "Second", directory: secondDir }
      ]
    });
    expect(() => loadConfig(["--config", duplicateIdPath])).toThrow(/duplicate|project/i);

    const duplicateDirectoryPath = join(root, "duplicate-directory.json");
    await writeJson(duplicateDirectoryPath, {
      ...validConfigObject({ projectDir: firstDir }),
      projects: [
        { id: "first-id", name: "First", directory: firstDir },
        { id: "second-id", name: "Second", directory: firstDir }
      ]
    });
    expect(() => loadConfig(["--config", duplicateDirectoryPath])).toThrow(
      /duplicate|canonical|directory|project/i
    );
  });

  it("rejects relative and nonexistent project directories", async () => {
    const root = await tempDir();
    const relativePath = join(root, "relative.json");
    await writeJson(relativePath, {
      ...validConfigObject({ projectDir: root }),
      projects: [{ id: "relative", name: "Relative", directory: "relative/project" }]
    });
    expect(() => loadConfig(["--config", relativePath])).toThrow(/absolute|directory|project/i);

    const missingPath = join(root, "missing-project.json");
    await writeJson(missingPath, {
      ...validConfigObject({ projectDir: root }),
      projects: [{ id: "missing", name: "Missing", directory: join(root, "does-not-exist") }]
    });
    expect(() => loadConfig(["--config", missingPath])).toThrow(/exist|directory|project/i);
  });

  it("rejects non-loopback backend URLs", async () => {
    const root = await tempDir();
    const projectDir = await makeProjectDir(root);
    const configPath = join(root, "remote-backend.json");
    await writeJson(configPath, validConfigObject({ projectDir, backendUrl: "http://example.com:4096" }));
    expect(() => loadConfig(["--config", configPath])).toThrow(/loopback|backend|url/i);
  });

  it("requires a strong MCP token and backend password without echoing secrets", async () => {
    const root = await tempDir();
    const projectDir = await makeProjectDir(root);

    const missingTokenPath = join(root, "missing-token.json");
    await writeJson(missingTokenPath, validConfigObject({ projectDir, token: null }));
    expect(() => loadConfig(["--config", missingTokenPath])).toThrow(/token|auth/i);

    const weakSentinel = "SHORT_SECRET_SENTINEL";
    const weakTokenPath = join(root, "weak-token.json");
    await writeJson(weakTokenPath, validConfigObject({ projectDir, token: weakSentinel }));
    let message = "";
    try {
      loadConfig(["--config", weakTokenPath]);
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toMatch(/token|32|length/i);
    expect(message).not.toContain(weakSentinel);
    expect(message).not.toContain(BACKEND_PASSWORD);

    vi.stubEnv("OPENCODE_SERVER_PASSWORD", "");
    const passwordPath = join(root, "missing-password.json");
    await writeJson(passwordPath, validConfigObject({ projectDir }));
    expect(() => loadConfig(["--config", passwordPath])).toThrow(/password|auth/i);
  });

  it("rejects legacy v1 env, legacy CLI options and CLI secrets with migration guidance", async () => {
    const root = await tempDir();
    const projectDir = await makeProjectDir(root);
    const configPath = join(root, "gateway.config.json");
    await writeJson(configPath, validConfigObject({ projectDir }));

    vi.stubEnv("OPENCODE_BRIDGE_TOKEN", "legacy-token-sentinel");
    expect(() => loadConfig(["--config", configPath])).toThrow(/migrat|legacy|OPENCODE_BRIDGE/i);
    vi.stubEnv("OPENCODE_BRIDGE_TOKEN", "");
    vi.stubEnv("OPENCODE_BRIDGE_STATE_DIR", join(root, "legacy-state"));
    expect(() => loadConfig(["--config", configPath])).toThrow(/migrat|legacy|OPENCODE_BRIDGE/i);
    vi.unstubAllEnvs();
    vi.stubEnv("OPENCODE_SERVER_PASSWORD", BACKEND_PASSWORD);

    expect(() => loadConfig(["--config", configPath, "--token", VALID_TOKEN])).toThrow(
      /token|cli|secret/i
    );
    expect(() => loadConfig(["--config", configPath, "--allowed-roots", root])).toThrow(
      /migrat|legacy|allowed-roots/i
    );
  });
});
