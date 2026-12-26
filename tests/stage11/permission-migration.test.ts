import { rm } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "../../src/config/env.js";
import {
  BACKEND_PASSWORD,
  makeProjectDir,
  makeTempDir,
  runCli,
  validConfigObject,
  writeJson
} from "../stage1/helpers.js";
import {
  startSessionBackend,
  type SessionBackend
} from "../helpers/opencode-v2-session-server.js";

const DENY_ALL = { action: "*", resource: "*", effect: "deny" as const };
const EDIT_ASK = { action: "edit", resource: "*", effect: "ask" as const };
const SHELL_ASK = { action: "shell", resource: "*", effect: "ask" as const };
const BASH_ASK = { action: "bash", resource: "*", effect: "ask" as const };
const BROWSER_ALLOW = { action: "browser", resource: "*", effect: "allow" as const };
const SKILL_BROWSER_ALLOW = { action: "skill", resource: "browser", effect: "allow" as const };
const MANAGED_MARKER = {
  "opencode-mcp-gateway": {
    managed: true,
    version: 1,
    fingerprint: "fixture-fingerprint"
  }
};

type MigrationFixture = {
  root: string;
  projectA: string;
  projectB: string;
  backend: SessionBackend;
  configPath: string;
};
const cleanup: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanup.length > 0) {
    await cleanup.pop()!().catch(() => undefined);
  }
});

async function setupMigrationFixture(
  options: {
    legacyA?: unknown;
    includeLegacyA?: boolean;
    legacyB?: unknown;
    includeLegacyB?: boolean;
    behavior?: NonNullable<Parameters<typeof startSessionBackend>[0]>["behavior"];
  } = {}
): Promise<MigrationFixture> {
  const root = await makeTempDir("stage11-migrate-");
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  const projectA = await makeProjectDir(root, "project-a");
  const projectB = await makeProjectDir(root, "project-b");
  const backend = await startSessionBackend(options.behavior ? { behavior: options.behavior } : {});
  cleanup.push(() => backend.close());
  const configPath = join(root, "gateway.config.json");
  await writeJson(configPath, {
    ...validConfigObject({ projectDir: projectA, backendUrl: backend.url }),
    projects: [
      {
        id: "project-a",
        name: "Project A",
        directory: projectA,
        ...(options.includeLegacyA === false ? {} : { permissions: options.legacyA ?? [EDIT_ASK, SHELL_ASK] })
      },
      {
        id: "project-b",
        name: "Project B",
        directory: projectB,
        ...(options.includeLegacyB === false ? {} : { permissions: options.legacyB ?? [] })
      }
    ]
  });
  return { root, projectA, projectB, backend, configPath };
}

function patchRequests(backend: SessionBackend): Array<Record<string, any>> {
  return backend.requests.filter(
    (request) => request.method === "PATCH" && /^\/api\/session\/[^/]+$/.test(request.pathname)
  );
}
function patchFor(backend: SessionBackend, sessionId: string): Record<string, any> | undefined {
  return patchRequests(backend).find(
    (request) => request.pathname === `/api/session/${sessionId}`
  );
}
function sessionById(backend: SessionBackend, id: string): Record<string, any> {
  return backend.sessions.find((session) => session.id === id) as Record<string, any>;
}
function migrationEnv(): NodeJS.ProcessEnv {
  return { OPENCODE_SERVER_PASSWORD: BACKEND_PASSWORD };
}

describe("legacy Gateway permission migration", () => {
  it("previews then removes only exact Gateway legacy policy prefixes while preserving plugin rules", async () => {
    const fixture = await setupMigrationFixture();
    const { backend, projectA, projectB, configPath } = fixture;

    backend.seedSession({
      id: "ses_managed_bash",
      directory: projectA,
      title: "Managed bash",
      metadata: structuredClone(MANAGED_MARKER),
      permissions: [DENY_ALL, EDIT_ASK, BASH_ASK]
    });
    backend.seedSession({
      id: "ses_managed_plugin_tail",
      directory: projectA,
      title: "Managed plugin tail",
      metadata: structuredClone(MANAGED_MARKER),
      permissions: [DENY_ALL, EDIT_ASK, SHELL_ASK, BROWSER_ALLOW, SKILL_BROWSER_ALLOW]
    });
    backend.seedSession({
      id: "ses_managed_incompatible",
      directory: projectA,
      title: "Managed incompatible",
      metadata: structuredClone(MANAGED_MARKER),
      permissions: [DENY_ALL, { action: "edit", resource: "*", effect: "allow" }]
    });
    backend.seedSession({
      id: "ses_managed_native",
      directory: projectA,
      title: "Managed native",
      metadata: structuredClone(MANAGED_MARKER),
      permissions: []
    });
    backend.seedSession({
      id: "ses_desktop_same_rules",
      directory: projectA,
      title: "Desktop session",
      permissions: [DENY_ALL, EDIT_ASK, SHELL_ASK]
    });
    backend.seedSession({
      id: "ses_managed_moved",
      directory: projectA,
      title: "Moved managed",
      metadata: structuredClone(MANAGED_MARKER),
      permissions: [DENY_ALL, EDIT_ASK, SHELL_ASK]
    });
    backend.seedLocationSwitches("ses_managed_moved", [
      {
        id: "msg_switch_foreign",
        type: "location-switched",
        time: { created: 1000 },
        location: { directory: projectA },
        previous: { location: { directory: projectB } }
      }
    ]);
    backend.seedSession({
      id: "ses_managed_baseline_b",
      directory: projectB,
      title: "Managed baseline B",
      metadata: structuredClone(MANAGED_MARKER),
      permissions: [DENY_ALL]
    });

    const preview = await runCli(["migrate-permissions", "--config", configPath], {
      env: migrationEnv()
    });
    expect(preview.timedOut).toBe(false);
    expect(preview.code).toBe(0);
    expect(preview.stdout + preview.stderr).toMatch(/dry.?run|preview/i);
    expect(preview.stdout).toContain("project-a");
    expect(patchRequests(backend)).toHaveLength(0);
    expect(sessionById(backend, "ses_managed_bash").permissions).toEqual([
      DENY_ALL,
      EDIT_ASK,
      BASH_ASK
    ]);

    const applied = await runCli(
      ["migrate-permissions", "--config", configPath, "--apply"],
      { env: migrationEnv() }
    );
    expect(applied.timedOut).toBe(false);
    expect(applied.code).toBe(0);
    expect(applied.stdout).toMatch(/migrat/i);
    const patches = patchRequests(backend);
    expect(patches).toHaveLength(3);
    expect(patchFor(backend, "ses_managed_bash")?.body).toEqual({ permissions: [] });
    expect(patchFor(backend, "ses_managed_plugin_tail")?.body).toEqual({
      permissions: [BROWSER_ALLOW, SKILL_BROWSER_ALLOW]
    });
    expect(patchFor(backend, "ses_managed_baseline_b")?.body).toEqual({ permissions: [] });
    expect(patchFor(backend, "ses_desktop_same_rules")).toBeUndefined();
    expect(patchFor(backend, "ses_managed_incompatible")).toBeUndefined();
    expect(patchFor(backend, "ses_managed_native")).toBeUndefined();
    expect(patchFor(backend, "ses_managed_moved")).toBeUndefined();

    expect(sessionById(backend, "ses_managed_bash").permissions).toEqual([]);
    expect(sessionById(backend, "ses_managed_bash").metadata).toEqual(MANAGED_MARKER);
    expect(sessionById(backend, "ses_managed_plugin_tail").permissions).toEqual([
      BROWSER_ALLOW,
      SKILL_BROWSER_ALLOW
    ]);
    expect(sessionById(backend, "ses_managed_incompatible").permissions).toEqual([
      DENY_ALL,
      { action: "edit", resource: "*", effect: "allow" }
    ]);
    expect(sessionById(backend, "ses_managed_native").permissions).toEqual([]);
    expect(sessionById(backend, "ses_desktop_same_rules").permissions).toEqual([
      DENY_ALL,
      EDIT_ASK,
      SHELL_ASK
    ]);
    expect(sessionById(backend, "ses_managed_moved").permissions).toEqual([
      DENY_ALL,
      EDIT_ASK,
      SHELL_ASK
    ]);
    expect(sessionById(backend, "ses_managed_baseline_b").permissions).toEqual([]);

    const beforeRerun = patchRequests(backend).length;
    const rerun = await runCli(
      ["migrate-permissions", "--config", configPath, "--apply"],
      { env: migrationEnv() }
    );
    expect(rerun.timedOut).toBe(false);
    expect(rerun.code).toBe(0);
    expect(patchRequests(backend)).toHaveLength(beforeRerun);
  });

  it("rejects legacy config in normal commands and validates legacy rules before connecting", async () => {
    const fixture = await setupMigrationFixture({
      legacyA: [{ action: "*", resource: "*", effect: "allow" }]
    });
    expect(() => loadConfig(["--config", fixture.configPath])).toThrow(
      /migrate-permissions|legacy|remove.*permissions/i
    );
    const doctor = await runCli(["doctor", "--config", fixture.configPath], {
      env: migrationEnv()
    });
    expect(doctor.timedOut).toBe(false);
    expect(doctor.code).not.toBe(0);
    expect(doctor.stdout + doctor.stderr).toMatch(/migrate-permissions|legacy|permissions/i);
    expect(fixture.backend.requests).toHaveLength(0);

    const migration = await runCli(
      ["migrate-permissions", "--config", fixture.configPath, "--apply"],
      { env: migrationEnv() }
    );
    expect(migration.timedOut).toBe(false);
    expect(migration.code).not.toBe(0);
    expect(migration.stdout + migration.stderr).toMatch(/legacy|permission|allow|invalid/i);
    expect(patchRequests(fixture.backend)).toHaveLength(0);

    const root = await makeTempDir("stage11-empty-legacy-");
    cleanup.push(() => rm(root, { recursive: true, force: true }));
    const projectDir = await makeProjectDir(root);
    const emptyLegacyPath = join(root, "empty-legacy.json");
    await writeJson(emptyLegacyPath, {
      ...validConfigObject({ projectDir }),
      projects: [
        { id: "project-a", name: "Project A", directory: projectDir, permissions: [] }
      ]
    });
    expect(() => loadConfig(["--config", emptyLegacyPath])).toThrow(
      /migrate-permissions|legacy|remove.*permissions/i
    );
  }, 45_000);

  it("reconciles a committed PATCH after an uncertain response and fails closed on readback mismatch", async () => {
    const committed = await setupMigrationFixture({
      behavior: { commitThenFailPatchPermissionsStatus: 503 }
    });
    committed.backend.seedSession({
      id: "ses_managed_uncertain",
      directory: committed.projectA,
      title: "Managed uncertain",
      metadata: structuredClone(MANAGED_MARKER),
      permissions: [DENY_ALL, EDIT_ASK, SHELL_ASK]
    });
    const applied = await runCli(
      ["migrate-permissions", "--config", committed.configPath, "--apply"],
      { env: migrationEnv() }
    );
    expect(applied.timedOut).toBe(false);
    expect(applied.code).toBe(0);
    expect(patchRequests(committed.backend)).toHaveLength(1);
    expect(sessionById(committed.backend, "ses_managed_uncertain").permissions).toEqual([]);

    const ignored = await setupMigrationFixture({
      behavior: { ignorePatchPermissions: true }
    });
    ignored.backend.seedSession({
      id: "ses_managed_mismatch",
      directory: ignored.projectA,
      title: "Managed mismatch",
      metadata: structuredClone(MANAGED_MARKER),
      permissions: [DENY_ALL, EDIT_ASK, SHELL_ASK]
    });
    const failed = await runCli(
      ["migrate-permissions", "--config", ignored.configPath, "--apply"],
      { env: migrationEnv() }
    );
    expect(failed.timedOut).toBe(false);
    expect(failed.code).not.toBe(0);
    expect(failed.stdout + failed.stderr).toMatch(/permission|apply|mismatch|verify|protocol/i);
    expect(patchRequests(ignored.backend)).toHaveLength(1);
    expect(sessionById(ignored.backend, "ses_managed_mismatch").permissions).toEqual([
      DENY_ALL,
      EDIT_ASK,
      SHELL_ASK
    ]);
  }, 45_000);
});
