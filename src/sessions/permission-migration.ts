import { realpathSync, statSync } from "node:fs";
import { isAbsolute } from "node:path";
import type { LegacyMigrationConfig, LegacyMigrationProject } from "../config/gateway.js";
import { UserError } from "../errors.js";
import {
  OpencodeClient,
  OpencodeClientError,
  type OpencodePermissionRule,
  type OpencodeSession
} from "../opencode/client.js";
import {
  legacyPermissionRulesEqual,
  legacyPolicyPrefixLength
} from "../security/legacy-permissions.js";
import { projectPathKey, type ProjectConfig } from "../security/projects.js";

const SESSION_PAGE_SIZE = 50;
const MAX_SESSION_PAGES = 100;
const MAX_PROVENANCE_PAGES = 10;
const PROVENANCE_PAGE_SIZE = 50;
const GATEWAY_METADATA_KEY = "opencode-mcp-gateway";
const SESSION_ID_PATTERN = /^ses[A-Za-z0-9._-]*$/;

export type MigrationPreview = {
  sessionId: string;
  removeRuleCount: number;
  keepRuleCount: number;
};

export type MigrationProjectReport = {
  projectId: string;
  scanned: number;
  migrated: number;
  reconciled: number;
  skipped: number;
  previews: MigrationPreview[];
};

export type MigrationReport = {
  dryRun: boolean;
  projects: MigrationProjectReport[];
  migrated: number;
  reconciled: number;
  skipped: number;
};

function isGatewayManagedSession(metadata: unknown): boolean {
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) return false;
  const marker = (metadata as Record<string, unknown>)[GATEWAY_METADATA_KEY];
  if (!marker || typeof marker !== "object" || Array.isArray(marker)) return false;
  const record = marker as Record<string, unknown>;
  return record.managed === true && record.version === 1;
}

function isInsideProject(project: ProjectConfig, directory: string): boolean {
  if (
    typeof directory !== "string" ||
    directory.length === 0 ||
    directory.includes("\0") ||
    !isAbsolute(directory)
  ) {
    return false;
  }
  try {
    const canonical = realpathSync(directory);
    if (!statSync(canonical).isDirectory()) return false;
    return projectPathKey(canonical) === projectPathKey(project.directory);
  } catch {
    return false;
  }
}

function safeBackendFailure(action: string, error: unknown): UserError {
  if (error instanceof OpencodeClientError) {
    const detail =
      error.code === "AUTH"
        ? "OpenCode backend authentication failed"
        : error.code === "UNSUPPORTED"
          ? "OpenCode backend version is not supported"
          : error.code === "NOT_FOUND"
            ? "OpenCode backend resource was not found"
            : error.code === "PROTOCOL"
              ? "OpenCode backend response did not match the expected contract"
              : "OpenCode backend request failed";
    return new UserError(`${action}: ${detail} (${error.code})`);
  }
  return new UserError(`${action}: OpenCode backend request failed`);
}

async function listProjectSessions(
  client: OpencodeClient,
  project: ProjectConfig
): Promise<OpencodeSession[]> {
  const sessions: OpencodeSession[] = [];
  const seen = new Set<string>();
  let cursor: string | undefined;
  for (let pageNumber = 0; pageNumber < MAX_SESSION_PAGES; pageNumber += 1) {
    const page = await client.listSessions({
      directory: project.directory,
      limit: SESSION_PAGE_SIZE,
      ...(cursor ? { cursor } : {})
    });
    for (const session of page.sessions) {
      if (seen.has(session.id)) continue;
      seen.add(session.id);
      sessions.push(session);
    }
    if (!page.cursor.next) return sessions;
    cursor = page.cursor.next;
  }
  throw new UserError(
    `Permission migration failed for project ${project.id}: session listing exceeded bounded pagination`
  );
}

async function hasVerifiedProvenance(
  client: OpencodeClient,
  project: ProjectConfig,
  session: OpencodeSession
): Promise<boolean> {
  if (session.parentID !== undefined || session.fork !== undefined) return false;
  if (!isInsideProject(project, session.location.directory)) return false;
  let cursor: string | undefined;
  for (let pageNumber = 0; pageNumber < MAX_PROVENANCE_PAGES; pageNumber += 1) {
    const page = await client.listLocationSwitchedEvents(
      session.id,
      {
        limit: PROVENANCE_PAGE_SIZE,
        ...(cursor ? { cursor } : {})
      }
    );
    for (const event of page.events) {
      if (!isInsideProject(project, event.location.directory)) return false;
      if (event.previous === null) return false;
      if (!isInsideProject(project, event.previous.location.directory)) return false;
    }
    if (!page.cursor.next) return true;
    cursor = page.cursor.next;
  }
  return false;
}

async function applySessionPermissions(
  client: OpencodeClient,
  sessionId: string,
  target: OpencodePermissionRule[]
): Promise<{ reconciled: boolean }> {
  let patchFailure: OpencodeClientError | null = null;
  try {
    await client.updateSessionPermissions(sessionId, target);
  } catch (error) {
    if (
      error instanceof OpencodeClientError &&
      (error.code === "TIMEOUT_OR_UNKNOWN" || error.code === "UPSTREAM_UNAVAILABLE")
    ) {
      patchFailure = error;
    } else {
      throw safeBackendFailure(
        `Permission migration apply failed for session ${sessionId}`,
        error
      );
    }
  }

  let after: OpencodeSession;
  try {
    after = await client.getSession(sessionId);
  } catch (error) {
    if (patchFailure) {
      throw new UserError(
        `Permission migration apply failed for session ${sessionId}: uncertain PATCH could not be verified`
      );
    }
    throw safeBackendFailure(
      `Permission migration apply failed for session ${sessionId}`,
      error
    );
  }
  if (after.id !== sessionId || !legacyPermissionRulesEqual(after.permissions, target)) {
    throw new UserError(
      `Permission migration apply failed for session ${sessionId}: PATCH verification mismatch; backend did not apply the expected permissions`
    );
  }
  return { reconciled: patchFailure !== null };
}

async function migrateProject(
  client: OpencodeClient,
  config: LegacyMigrationProject,
  apply: boolean
): Promise<MigrationProjectReport> {
  const project = config.project;
  const sessions = await listProjectSessions(client, project);
  const report: MigrationProjectReport = {
    projectId: project.id,
    scanned: 0,
    migrated: 0,
    reconciled: 0,
    skipped: 0,
    previews: []
  };

  for (const session of sessions) {
    report.scanned += 1;
    if (!SESSION_ID_PATTERN.test(session.id)) {
      report.skipped += 1;
      continue;
    }
    if (!isGatewayManagedSession(session.metadata)) {
      report.skipped += 1;
      continue;
    }
    if (!(await hasVerifiedProvenance(client, project, session))) {
      report.skipped += 1;
      continue;
    }
    const prefixLength = legacyPolicyPrefixLength(
      session.permissions,
      config.legacyPermissions
    );
    if (prefixLength === null) {
      report.skipped += 1;
      continue;
    }
    const target = (session.permissions ?? []).slice(prefixLength).map((rule) => ({
      action: rule.action,
      resource: rule.resource,
      effect: rule.effect
    }));
    report.previews.push({
      sessionId: session.id,
      removeRuleCount: prefixLength,
      keepRuleCount: target.length
    });
    if (!apply) continue;
    const outcome = await applySessionPermissions(client, session.id, target);
    report.migrated += 1;
    if (outcome.reconciled) report.reconciled += 1;
  }

  return report;
}

export async function migrateLegacyPermissions(
  config: LegacyMigrationConfig
): Promise<MigrationReport> {
  const client = new OpencodeClient({
    baseUrl: config.opencode.baseUrl,
    username: config.opencode.username,
    password: config.opencode.password
  });
  try {
    await client.getInfo();
  } catch (error) {
    throw safeBackendFailure("Permission migration backend check failed", error);
  }

  const projects: MigrationProjectReport[] = [];
  for (const project of config.projects) {
    projects.push(await migrateProject(client, project, config.apply));
  }
  return {
    dryRun: !config.apply,
    projects,
    migrated: projects.reduce((total, item) => total + item.migrated, 0),
    reconciled: projects.reduce((total, item) => total + item.reconciled, 0),
    skipped: projects.reduce((total, item) => total + item.skipped, 0)
  };
}
