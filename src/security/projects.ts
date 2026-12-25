import { existsSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";

export type ProjectInput = {
  id: string;
  name: string;
  directory: string;
};

export type ProjectConfig = {
  id: string;
  name: string;
  directory: string;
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
    throw new Error("At least one project must be explicitly configured");
  }

  const seenIds = new Set<string>();
  const seenDirectories = new Map<string, string>();
  const projects: ProjectConfig[] = [];

  for (const input of inputs) {
    if (!input || typeof input !== "object") {
      throw new Error("Invalid project entry");
    }
    const id = typeof input.id === "string" ? input.id.trim() : "";
    if (!PROJECT_ID_PATTERN.test(id)) {
      throw new Error(
        "Project id must start with an alphanumeric character and contain only letters, digits, '.', '_' or '-'"
      );
    }
    if (seenIds.has(id)) {
      throw new Error(`Duplicate project id: ${id}`);
    }

    const name = typeof input.name === "string" ? input.name.trim() : "";
    if (!name) throw new Error(`Project ${id} must have a non-empty name`);

    const rawDirectory = typeof input.directory === "string" ? input.directory : "";
    if (!rawDirectory || rawDirectory.includes("\0")) {
      throw new Error(`Project ${id} has an invalid directory`);
    }
    if (!isAbsolute(rawDirectory)) {
      throw new Error(`Project ${id} directory must be an absolute path`);
    }

    let info;
    try {
      info = statSync(rawDirectory);
    } catch {
      throw new Error(`Project ${id} directory does not exist: ${rawDirectory}`);
    }
    if (!info.isDirectory()) {
      throw new Error(`Project ${id} directory is not a directory: ${rawDirectory}`);
    }

    let canonical: string;
    try {
      canonical = realpathSync(rawDirectory);
    } catch {
      throw new Error(`Project ${id} directory cannot be resolved`);
    }

    const key = pathKey(canonical);
    const duplicateOf = seenDirectories.get(key);
    if (duplicateOf) {
      throw new Error(
        `Duplicate canonical project directory for ${id} and ${duplicateOf}: ${canonical}`
      );
    }
    seenIds.add(id);
    seenDirectories.set(key, id);
    projects.push({ id, name, directory: canonical });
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
    if (!project) throw new Error(`Unknown projectId: ${projectId}`);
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

  resolveRelativePath(projectId: string, relativePath: string): string {
    const project = this.get(projectId);
    if (typeof relativePath !== "string" || relativePath.length === 0 || relativePath.includes("\0")) {
      throw new Error("File path must be a non-empty project-relative path");
    }
    if (
      isAbsolute(relativePath) ||
      /^[A-Za-z]:/.test(relativePath) ||
      relativePath.startsWith("\\\\") ||
      relativePath.startsWith("//") ||
      relativePath.startsWith("\\")
    ) {
      throw new Error("Absolute, drive-qualified or device paths are not allowed");
    }
    const segments = relativePath.split(/[\\/]/);
    if (segments.some((segment) => segment === ".." || segment === "")) {
      throw new Error("Path traversal or empty path segments are not allowed");
    }
    if (process.platform === "win32" && segments.some((segment) => segment.includes(":"))) {
      throw new Error("Windows alternate data stream paths are not allowed");
    }

    const candidate = resolve(project.directory, ...segments);
    if (!isInside(project.directory, candidate)) {
      throw new Error("Resolved path escapes the selected project");
    }

    let existing = candidate;
    const missing: string[] = [];
    while (!existsSync(existing)) {
      const parent = resolve(existing, "..");
      if (parent === existing) break;
      missing.unshift(existing.slice(parent.length).replace(/^[\\/]+/, ""));
      existing = parent;
    }
    let canonicalParent: string;
    try {
      canonicalParent = realpathSync(existing);
    } catch {
      throw new Error("Resolved path cannot be canonicalized");
    }
    if (!isInside(project.directory, canonicalParent)) {
      throw new Error("Resolved path escapes the selected project through a link");
    }
    return resolve(canonicalParent, ...missing);
  }
}

export function projectPathKey(path: string): string {
  return pathKey(path);
}
