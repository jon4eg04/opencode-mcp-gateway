import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile, rename } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createProtectedFile } from "../../src/security/secure-file.js";
import { startSessionBackend } from "../helpers/opencode-v2-session-server.js";
import {
  VALID_TOKEN,
  cliEntry,
  freePort,
  makeProjectDir,
  makeTempDir,
  rawHttpRequest,
  readWindowsAcl,
  repoRoot,
  runCli,
  tsxCli,
  validConfigObject,
  writeJson,
  writeUnprotectedJson
} from "../stage1/helpers.js";
import {
  HUB_TEST_TOKEN,
  NODE_A_TOKEN,
  makeHubConfigObject,
  startNodeGatewayForTest
} from "./helpers.js";
import {
  jsonRpcSuccess,
  startFakeNode,
  toolSuccessBody,
  VALID_INITIALIZE_RESULT
} from "./fake-node.js";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

async function tempRoot(): Promise<string> {
  const root = await makeTempDir("hub-cli-");
  cleanups.push(async () => {
    const { rm } = await import("node:fs/promises");
    await rm(root, { recursive: true, force: true }).catch(() => undefined);
  });
  return root;
}

describe("Hub CLI configuration, doctor and start wiring", () => {
  it("hub-init writes a protected Hub skeleton with a generated Hub secret, no node tokens and no token output", async () => {
    const root = await tempRoot();
    const configPath = join(root, "hub.config.json");
    const result = await runCli(["hub-init", "--config", configPath], {
      cwd: root,
      timeoutMs: 20_000
    });
    expect(result.timedOut).toBe(false);
    expect(result.code).toBe(0);
    expect(existsSync(configPath)).toBe(true);
    const parsed = JSON.parse(await readFile(configPath, "utf8")) as {
      mode: string;
      auth: { mode: string; token: string };
      nodes: unknown[];
    };
    expect(parsed.mode).toBe("hub");
    expect(parsed.auth.mode).toBe("bearer");
    expect(parsed.auth.token).toMatch(/^[0-9a-f]{64}$/);
    expect(parsed.nodes).toEqual([]);
    expect(result.stdout + result.stderr).not.toContain(parsed.auth.token);
    if (process.platform === "win32") {
      const acl = await readWindowsAcl(configPath);
      expect(acl.protected).toBe(true);
      expect(acl.rules).toHaveLength(1);
    }

    const again = await runCli(["hub-init", "--config", configPath], {
      cwd: root,
      timeoutMs: 20_000
    });
    expect(again.code).not.toBe(0);
    expect(again.stdout + again.stderr).toMatch(/exists|force|overwrite/i);
    const firstToken = parsed.auth.token;
    const forced = await runCli(["hub-init", "--config", configPath, "--force"], {
      cwd: root,
      timeoutMs: 20_000
    });
    expect(forced.code).toBe(0);
    const replaced = JSON.parse(await readFile(configPath, "utf8")) as {
      auth: { token: string };
    };
    expect(replaced.auth.token).toMatch(/^[0-9a-f]{64}$/);
    expect(replaced.auth.token).not.toBe(firstToken);

    const unprotected = join(root, "unprotected.json");
    await writeUnprotectedJson(unprotected, { sentinel: true });
    const refused = await runCli(["hub-init", "--config", unprotected, "--force"], {
      cwd: root,
      timeoutMs: 20_000
    });
    expect(refused.code).not.toBe(0);
  }, 60_000);

  it("hub-doctor validates config, prints safe node evidence and exits nonzero on incompatible/unreachable nodes", async () => {
    const root = await tempRoot();
    const projectDir = await makeProjectDir(root);
    const backend = await startSessionBackend();
    cleanups.push(() => backend.close());
    const node = await startNodeGatewayForTest({
      root,
      backendUrl: backend.url,
      token: NODE_A_TOKEN,
      projects: [{ id: "project-alpha", name: "Alpha", directory: projectDir }]
    });
    cleanups.push(() => node.gateway.close());

    const configPath = join(root, "hub.config.json");
    await writeJson(
      configPath,
      makeHubConfigObject({
        nodes: [
          {
            nodeId: "node-alpha",
            name: "Alpha Host",
            endpoint: node.url,
            token: NODE_A_TOKEN,
            projects: [{ projectId: "project-alpha", name: "Alpha Hub" }]
          }
        ]
      })
    );
    const ok = await runCli(["hub-doctor", "--config", configPath], {
      cwd: root,
      timeoutMs: 20_000
    });
    expect(ok.timedOut).toBe(false);
    expect(ok.code, ok.stderr).toBe(0);
    const output = ok.stdout + ok.stderr;
    expect(output).toContain("Hub configuration: OK");
    expect(output).toContain("Mode: hub");
    expect(output).toContain("node-alpha");
    expect(output).toContain("Aggregate status: ok");
    expect(output).toContain("2.6.7");
    expect(output).toContain("project-alpha");
    expect(output).toMatch(/read.?only.*(no|off|writable)/i);
    expect(output).not.toContain(HUB_TEST_TOKEN);
    expect(output).not.toContain(NODE_A_TOKEN);
    expect(output).not.toContain(node.url);
    expect(output).not.toContain(projectDir);
    expect(output).not.toContain(configPath);

    backend.behavior.failInfoStatus = 503;
    const backendDown = await runCli(["hub-doctor", "--config", configPath], {
      cwd: root,
      timeoutMs: 20_000
    });
    expect(backendDown.code).not.toBe(0);
    const backendDownOutput = backendDown.stdout + backendDown.stderr;
    expect(backendDownOutput).toMatch(/backend_unavailable|degraded|unavailable/i);
    expect(backendDownOutput).toContain("project-alpha");
    expect(backendDownOutput).not.toContain(NODE_A_TOKEN);
    backend.behavior.failInfoStatus = undefined;

    const movedProject = `${projectDir}-moved`;
    await rename(projectDir, movedProject);
    try {
      const missingDir = await runCli(["hub-doctor", "--config", configPath], {
        cwd: root,
        timeoutMs: 20_000
      });
      expect(missingDir.code).not.toBe(0);
      const missingOutput = missingDir.stdout + missingDir.stderr;
      expect(missingOutput).toMatch(/project_unavailable|missing|limited/i);
      expect(missingOutput).not.toContain(projectDir);
      expect(missingOutput).not.toContain(NODE_A_TOKEN);
    } finally {
      await rename(movedProject, projectDir);
    }

    const incompatibleNode = await startFakeNode({
      token: NODE_A_TOKEN,
      initialize: (body) => ({
        body: jsonRpcSuccess(body.id, {
          ...VALID_INITIALIZE_RESULT,
          serverInfo: { name: "opencode-chatgpt-bridge", version: "9.9.9" }
        })
      })
    });
    cleanups.push(() => incompatibleNode.close());
    const incompatiblePath = join(root, "incompatible.config.json");
    await writeJson(
      incompatiblePath,
      makeHubConfigObject({
        nodes: [
          {
            nodeId: "node-incompatible",
            name: "Incompatible Host",
            endpoint: incompatibleNode.url,
            token: NODE_A_TOKEN,
            projects: [{ projectId: "project-incompatible", name: "Incompatible" }]
          }
        ]
      })
    );
    const incompatible = await runCli(
      ["hub-doctor", "--config", incompatiblePath],
      { cwd: root, timeoutMs: 20_000 }
    );
    expect(incompatible.code).not.toBe(0);
    const incompatibleOutput = incompatible.stdout + incompatible.stderr;
    expect(incompatibleOutput).toMatch(/node_incompatible|unavailable/i);
    expect(incompatibleOutput).not.toContain(NODE_A_TOKEN);
    expect(incompatibleOutput).not.toContain(incompatibleNode.url);
    expect(incompatibleOutput).not.toContain("fixture node instructions");

    const closedPort = await freePort();
    const unreachablePath = join(root, "unreachable.config.json");
    await writeJson(
      unreachablePath,
      makeHubConfigObject({
        nodes: [
          {
            nodeId: "node-unreachable",
            name: "Unreachable Host",
            endpoint: `http://127.0.0.1:${closedPort}/mcp`,
            token: NODE_A_TOKEN,
            projects: [{ projectId: "project-unreachable", name: "Unreachable" }]
          }
        ]
      })
    );
    const unreachable = await runCli(
      ["hub-doctor", "--config", unreachablePath],
      { cwd: root, timeoutMs: 20_000 }
    );
    expect(unreachable.code).not.toBe(0);
    expect(unreachable.stdout + unreachable.stderr).toMatch(
      /node_unreachable|unavailable/i
    );
    expect(unreachable.stdout + unreachable.stderr).not.toContain(
      `127.0.0.1:${closedPort}`
    );

    const invalidJsonPath = join(root, "invalid.json");
    await createProtectedFile(invalidJsonPath, "{not-json\n");
    const invalid = await runCli(["hub-doctor", "--config", invalidJsonPath], {
      cwd: root,
      timeoutMs: 20_000
    });
    expect(invalid.code).not.toBe(0);
    expect(invalid.stdout + invalid.stderr).toMatch(/not valid JSON/i);
    expect(invalid.stdout + invalid.stderr).not.toContain(invalidJsonPath);
  }, 60_000);

  it("hub-doctor exits nonzero for missing, duplicate and incompatible project/backend readiness", async () => {
    const root = await tempRoot();
    let mode: "ok" | "missing" | "duplicate" | "incompatible" = "ok";
    const fake = await startFakeNode({
      token: NODE_A_TOKEN,
      toolCall: (body) => {
        const params = (body.params ?? {}) as { name?: string };
        if (params.name === "bridge_health") {
          return {
            body: jsonRpcSuccess(
              body.id,
              toolSuccessBody({
                ok: true,
                gateway: { name: "opencode-mcp-gateway", version: "0.1.0" },
                authMode: "bearer",
                backend: {
                  available: true,
                  compatible: mode !== "incompatible",
                  version: "2.6.7"
                },
                capabilities: [],
                verification: { windowsLive: [], ciOnly: [], pending: [] },
                limitations: [],
                projectCount: 2
              })
            )
          };
        }
        if (params.name === "list_projects") {
          const projects =
            mode === "missing"
              ? [{ id: "project-one", name: "One", available: true }]
              : mode === "duplicate"
                ? [
                    { id: "project-one", name: "One", available: true },
                    { id: "project-one", name: "One duplicate", available: true }
                  ]
                : [
                    { id: "project-one", name: "One", available: true },
                    { id: "project-two", name: "Two", available: true }
                  ];
          return {
            body: jsonRpcSuccess(body.id, toolSuccessBody({ projects }))
          };
        }
        return { body: jsonRpcSuccess(body.id, toolSuccessBody({ ok: true })) };
      }
    });
    cleanups.push(() => fake.close());
    const configPath = join(root, "hub.config.json");
    await writeJson(
      configPath,
      makeHubConfigObject({
        nodes: [
          {
            nodeId: "node-readiness",
            name: "Readiness Node",
            endpoint: fake.url,
            token: NODE_A_TOKEN,
            projects: [
              { projectId: "project-one", name: "One" },
              { projectId: "project-two", name: "Two" }
            ]
          }
        ]
      })
    );
    const ok = await runCli(["hub-doctor", "--config", configPath], {
      cwd: root,
      timeoutMs: 20_000
    });
    expect(ok.code, ok.stderr).toBe(0);
    const cases: Array<{
      value: "ok" | "missing" | "duplicate" | "incompatible";
      pattern: RegExp;
    }> = [
      { value: "missing", pattern: /project_missing/ },
      { value: "duplicate", pattern: /duplicate_project_entry/ },
      { value: "incompatible", pattern: /backend_incompatible/ }
    ];
    for (const testCase of cases) {
      mode = testCase.value;
      const result = await runCli(["hub-doctor", "--config", configPath], {
        cwd: root,
        timeoutMs: 20_000
      });
      expect(result.code, testCase.value).not.toBe(0);
      const output = result.stdout + result.stderr;
      expect(output, testCase.value).toMatch(testCase.pattern);
      expect(output).not.toContain(NODE_A_TOKEN);
      expect(output).not.toContain(fake.url);
    }
  }, 90_000);

  it("rejects node configs in Hub commands, conflicting flags and lists Hub commands in help", async () => {
    const root = await tempRoot();
    const projectDir = await makeProjectDir(root);
    const nodeConfigPath = join(root, "gateway.config.json");
    await writeJson(nodeConfigPath, validConfigObject({ projectDir }));
    const started = await runCli(["hub-start", "--config", nodeConfigPath], {
      cwd: root,
      timeoutMs: 10_000
    });
    expect(started.timedOut).toBe(false);
    expect(started.code).not.toBe(0);
    expect(started.stdout + started.stderr).toMatch(/hub|mode|invalid/i);

    const hubInit = await runCli(["hub-init", "--config", join(root, "hub.json")], {
      cwd: root,
      timeoutMs: 20_000
    });
    expect(hubInit.code).toBe(0);
    const hubConfigPath = join(root, "hub.json");
    const conflict = await runCli(
      ["hub-doctor", "--config", hubConfigPath, "--opencode-url", "http://127.0.0.1:4096"],
      { cwd: root, timeoutMs: 20_000 }
    );
    expect(conflict.code).not.toBe(0);
    expect(conflict.stdout + conflict.stderr).toMatch(/disallowed|unknown|opencode-url/i);

    const help = await runCli(["help"], { cwd: root, timeoutMs: 5_000 });
    expect(help.code).toBe(0);
    expect(help.stdout).toMatch(/hub-init/);
    expect(help.stdout).toMatch(/hub-doctor/);
    expect(help.stdout).toMatch(/hub-start/);
    expect(help.stdout).toMatch(/OPENCODE_HUB_CONFIG/);
  }, 60_000);

  it("hub-start binds loopback and serves minimal liveness/auth without contacting nodes", async () => {
    const root = await tempRoot();
    const hubPort = await freePort();
    const unusedNodePort = await freePort();
    const configPath = join(root, "hub.config.json");
    await writeJson(
      configPath,
      makeHubConfigObject({
        port: hubPort,
        nodes: [
          {
            nodeId: "node-unused",
            name: "Unused Node",
            endpoint: `http://127.0.0.1:${unusedNodePort}/mcp`,
            token: NODE_A_TOKEN,
            projects: [{ projectId: "project-unused", name: "Unused" }]
          }
        ]
      })
    );
    const child = spawn(
      process.execPath,
      [tsxCli, cliEntry, "hub-start", "--config", configPath],
      {
        cwd: repoRoot,
        env: process.env,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true
      }
    );
    cleanups.push(async () => {
      if (child.exitCode === null) {
        child.kill();
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 3_000);
          child.once("close", () => {
            clearTimeout(timer);
            resolve();
          });
        });
      }
    });
    let stdout = "";
    let stderr = "";
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error("hub-start did not report listening in time")),
        12_000
      );
      child.stdout?.on("data", (chunk: Buffer) => {
        stdout += chunk.toString("utf8");
        if (stdout.includes(`Hub listening on http://127.0.0.1:${hubPort}/mcp`)) {
          clearTimeout(timer);
          resolve();
        }
      });
      child.stderr?.on("data", (chunk: Buffer) => {
        stderr += chunk.toString("utf8");
      });
      child.once("exit", (code) => {
        clearTimeout(timer);
        reject(new Error(`hub-start exited early (${String(code)}): ${stderr}`));
      });
    });

    const health = await rawHttpRequest(hubPort, { path: "/health" });
    expect(health.status).toBe(200);
    expect(JSON.parse(health.body)).toEqual({ ok: true });
    const missingAuth = await rawHttpRequest(hubPort, { path: "/mcp" });
    expect(missingAuth.status).toBe(401);
    const wrongNodeToken = await rawHttpRequest(hubPort, {
      path: "/mcp",
      headers: { authorization: `Bearer ${NODE_A_TOKEN}` }
    });
    expect(wrongNodeToken.status).toBe(401);
    expect(stdout).not.toContain(HUB_TEST_TOKEN);
    expect(stdout).not.toContain(NODE_A_TOKEN);
  }, 60_000);
});
