import { lstatSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { UserError } from "../errors.js";
import {
  isReadDeniedPath,
  normalizeProjectRelativePath,
  validateReadDenyPatterns
} from "./file-policy.js";
import {
  validateConfiguredPermissionRules,
  type PermissionRule
} from "./permissions.js";

export type ProjectInput = {
  id: string;
  name: string;
  directory: string;
  allowedSessionIds?: string[];
  permissions?: PermissionRule[];
  readDenyPatterns?: string[];
};

export type ProjectConfig = {
  id: string;
  name: string;
  directory: string;
  allowedSessionIds?: string[];
  permissions?: PermissionRule[];
  readDenyPatterns?: string[];
};

export type ProjectSummary = {
  id: string;
  name: string;
  available: boolean;
};

const PROJECT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

function pathKey(path: string): string {
  return (process.platform === "win32" ? path.toLowerCase() : path);
}

function isInside(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel === "" || (!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel));
}

export function validateProjects(inputs: ProjectInput[]): ProjectConfig[] {
  if (!Array.isArray(inputs) || inputs.length === 0) {
    throw new UserError("At least one project must be explicitly configured");
  }

  const seenIds = new Set<string>();
  const seenDirectories = new Map<string, string>();
  const projects: ProjectConfig[] = [];

  for (const input of inputs) {
    if (!input || typeof input !== "object") {
      throw new UserError("Invalid project entry");
    }
    const id = typeof input.id === "string" ? input.id.trim() : "";
    if (!PROJECT_ID_PATTERN.test(id)) {
      throw new UserError(
        "Project id must start with an alphanumeric character and contain only letters, digits, '.', '_' or '-'"
      );
    }
    if (seenIds.has(id)) {
      throw new UserError(`Duplicate project id: ${id}`);
    }

    const name = typeof input.name === "string" ? input.name.trim() : "";
    if (!name) throw new UserError(`Project ${id} must have a non-empty name`);

    const rawDirectory = typeof input.directory === "string" ? input.directory : "";
    if (!rawDirectory || rawDirectory.includes("\0")) {
      throw new UserError(`Project ${id} has an invalid directory`);
    }
    if (!isAbsolute(rawDirectory)) {
      throw new UserError(`Project ${id} directory must be an absolute path`);
    }

    let info;
    try {
      info = statSync(rawDirectory);
    } catch {
      throw new UserError(`Project ${id} directory does not exist: ${rawDirectory}`);
    }
    if (!info.isDirectory()) {
      throw new UserError(`Project ${id} directory is not a directory: ${rawDirectory}`);
    }

    let canonical: string;
    try {
      canonical = realpathSync(rawDirectory);
    } catch {
      throw new UserError(`Project ${id} directory cannot be resolved`);
    }

    const key = pathKey(canonical);
    const duplicateOf = seenDirectories.get(key);
    if (duplicateOf) {
      throw new UserError(
        `Duplicate canonical project directory for ${id} and ${duplicateOf}: ${canonical}`
      );
    }
    seenIds.add(id);
    seenDirectories.set(key, id);
    let allowedSessionIds: string[] | undefined;
    if (input.allowedSessionIds !== undefined) {
      if (
        !Array.isArray(input.allowedSessionIds) ||
        input.allowedSessionIds.some(
          (sessionId) =>
            typeof sessionId !== "string" ||
            sessionId.length === 0 ||
            sessionId.length > 128 ||
            !/^ses[A-Za-z0-9._-]*$/.test(sessionId)
        )
      ) {
        throw new UserError(`Project ${id} has an invalid allowedSessionIds entry`);
      }
      allowedSessionIds = [...new Set(input.allowedSessionIds)];
    }
    const permissions = validateConfiguredPermissionRules(input.permissions);
    const readDenyPatterns = validateReadDenyPatterns(input.readDenyPatterns);
    projects.push({
      id,
      name,
      directory: canonical,
      ...(allowedSessionIds ? { allowedSessionIds } : {}),
      ...(permissions !== undefined ? { permissions } : {}),
      ...(readDenyPatterns !== undefined ? { readDenyPatterns } : {})
    });
  }

  return projects;
}

export class ProjectRegistry {
  private readonly projects: ProjectConfig[];
  private readonly byId: Map<string, ProjectConfig>;

  constructor(projects: ProjectConfig[]) {
    this.projects = projects;
    this.byId = new Map(projects.map((project) => [project.id, project]));
  }

  get(projectId: string): ProjectConfig {
    const project = this.byId.get(projectId);
    if (!project) throw new UserError(`Unknown projectId: ${projectId}`);
    return project;
  }

  getVerified(projectId: string): ProjectConfig {
    const project = this.get(projectId);
    let canonical: string;
    let info: ReturnType<typeof statSync>;
    try {
      canonical = realpathSync(project.directory);
      info = statSync(canonical);
    } catch {
      throw new UserError(`Project ${projectId} directory is no longer available`);
    }
    if (!info.isDirectory()) {
      throw new UserError(`Project ${projectId} directory is not a directory`);
    }
    if (pathKey(canonical) !== pathKey(project.directory)) {
      throw new UserError(
        `Project ${projectId} directory no longer resolves to its configured canonical location`
      );
    }
    return project;
  }

  list(): ProjectSummary[] {
    return this.projects.map((project) => {
      let available = false;
      try {
        const info = statSync(project.directory);
        available =
          info.isDirectory() &&
          pathKey(realpathSync(project.directory)) === pathKey(project.directory);
      } catch {
        available = false;
      }
      return { id: project.id, name: project.name, available };
    });
  }

  isReadDenied(projectId: string, relativePath: string): boolean {
    const project = this.get(projectId);
    return isReadDeniedPath(
      normalizeProjectRelativePath(relativePath),
      project.readDenyPatterns
    );
  }

  resolveRelativePath(projectId: string, relativePath: string): string {
    const project = this.getVerified(projectId);
    const normalizedPath = normalizeProjectRelativePath(relativePath);
    const segments = normalizedPath.split("/");

    let projectRoot: string;
    try {
      projectRoot = realpathSync(project.directory);
    } catch {
      throw new UserError("Project directory can no longer be resolved");
    }
    if (pathKey(projectRoot) !== pathKey(project.directory)) {
      throw new UserError("Project directory no longer resolves to its configured canonical location");
    }

    const nestedRoots: string[] = [];
    for (const other of this.projects) {
      if (other.id === project.id) continue;
      try {
        const otherCanonical = realpathSync(other.directory);
        if (
          pathKey(otherCanonical) !== pathKey(projectRoot) &&
          isInside(projectRoot, otherCanonical)
        ) {
          nestedRoots.push(otherCanonical);
        }
      } catch {
        // Unavailable sibling projects cannot register a usable nested root.
      }
    }
    const assertOwnedTarget = (target: string): void => {
      if (!isInside(projectRoot, target)) {
        throw new UserError("Resolved path escapes the selected project");
      }
      for (const nestedRoot of nestedRoots) {
        if (isInside(nestedRoot, target)) {
          throw new UserError("Resolved path enters another registered project");
        }
      }
    };

    let current = projectRoot;
    const missing: string[] = [];
    let missingStarted = false;

    for (const segment of segments) {
      if (missingStarted) {
        missing.push(segment);
        continue;
      }
      const next = resolve(current, segment);
      assertOwnedTarget(next);
      let info;
      try {
        info = lstatSync(next);
      } catch (error) {
        const code =
          typeof error === "object" && error && "code" in error
            ? (error as { code?: unknown }).code
            : undefined;
        if (code === "ENOENT") {
          missingStarted = true;
          missing.push(segment);
          continue;
        }
        throw new UserError("Path component cannot be inspected safely");
      }

      if (info.isSymbolicLink()) {
        let resolved: string;
        try {
          resolved = realpathSync(next);
        } catch {
          throw new UserError("Path contains an unresolvable link");
        }
        assertOwnedTarget(resolved);
        current = resolved;
      } else {
        current = next;
      }
    }

    if (missingStarted) {
      let canonicalParent: string;
      try {
        canonicalParent = realpathSync(current);
      } catch {
        throw new UserError("Resolved path cannot be canonicalized");
      }
      assertOwnedTarget(canonicalParent);
      const target = resolve(canonicalParent, ...missing);
      assertOwnedTarget(target);
      return target;
    }

    let canonicalTarget: string;
    try {
      canonicalTarget = realpathSync(current);
    } catch {
      throw new UserError("Resolved path cannot be canonicalized");
    }
    assertOwnedTarget(canonicalTarget);
    return canonicalTarget;
  }
}

export function projectPathKey(path: string): string {
  return pathKey(path);
}
