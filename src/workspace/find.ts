import { lstat, readdir } from "node:fs/promises";
import { join } from "node:path";
import { normalizeProjectRelativePath } from "../security/file-policy.js";
import type { ProjectConfig, ProjectRegistry } from "../security/projects.js";

export type FindEntryType = "file" | "directory";
export type FindResultEntry = { path: string; type: FindEntryType };
export type FindFilesOutcome = {
  results: FindResultEntry[];
  truncated: boolean;
  limitations: string[];
  omittedSensitive: number;
  omittedUnsafe: number;
  visited: number;
};

export type FindFilesOptions = {
  query: string;
  type?: FindEntryType;
  limit: number;
  maxDepth?: number;
  maxVisited?: number;
  maxTimeMs?: number;
  now?: () => number;
};

export async function findProjectFiles(
  registry: ProjectRegistry,
  project: ProjectConfig,
  options: FindFilesOptions
): Promise<FindFilesOutcome> {
  const now = options.now ?? (() => Date.now());
  const startedAt = now();
  const maxDepth = options.maxDepth ?? 12;
  const maxVisited = options.maxVisited ?? 5000;
  const maxTimeMs = options.maxTimeMs ?? 2000;
  const query = options.query.toLowerCase();
  const results: FindResultEntry[] = [];
  const limitations = new Set<string>();
  let omittedSensitive = 0;
  let omittedUnsafe = 0;
  let visited = 0;
  let truncated = false;
  let stop = false;

  const markTruncated = (reason: string): void => {
    truncated = true;
    limitations.add(reason);
  };

  async function walk(relativeDir: string, depth: number): Promise<void> {
    if (stop) return;
    if (depth > maxDepth) {
      markTruncated("depth_limit");
      return;
    }
    const absoluteDir =
      relativeDir.length === 0
        ? project.directory
        : registry.resolveRelativePath(project.id, relativeDir);
    let entries;
    try {
      entries = await readdir(absoluteDir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      if (stop) return;
      if (now() - startedAt > maxTimeMs) {
        markTruncated("time_limit");
        stop = true;
        return;
      }
      if (visited >= maxVisited) {
        markTruncated("traversal_budget");
        stop = true;
        return;
      }
      visited += 1;
      const relativePath =
        relativeDir.length === 0 ? entry.name : `${relativeDir}/${entry.name}`;
      let normalized: string;
      try {
        normalized = normalizeProjectRelativePath(relativePath);
      } catch {
        omittedUnsafe += 1;
        markTruncated("unsafe_entries_omitted");
        continue;
      }
      if (entry.isSymbolicLink()) {
        omittedUnsafe += 1;
        markTruncated("unsafe_entries_omitted");
        continue;
      }
      if (!entry.isFile() && !entry.isDirectory()) {
        omittedUnsafe += 1;
        markTruncated("unsafe_entries_omitted");
        continue;
      }
      const type: FindEntryType = entry.isDirectory() ? "directory" : "file";
      if (registry.isReadDenied(project.id, normalized)) {
        omittedSensitive += 1;
        markTruncated("sensitive_entries_omitted");
        continue;
      }
      if (entry.isDirectory()) {
        // Revalidate scope/nesting before descending; this also skips
        // registered projects nested inside the selected project.
        try {
          registry.resolveRelativePath(project.id, normalized);
        } catch {
          omittedUnsafe += 1;
          markTruncated("unsafe_entries_omitted");
          continue;
        }
      }
      if (
        (options.type === undefined || options.type === type) &&
        normalized.toLowerCase().includes(query)
      ) {
        if (results.length >= options.limit) {
          markTruncated("result_limit");
          stop = true;
          return;
        }
        if (entry.isFile()) {
          try {
            const canonical = registry.resolveRelativePath(project.id, normalized);
            const info = await lstat(canonical);
            if (!info.isFile()) {
              omittedUnsafe += 1;
              markTruncated("unsafe_entries_omitted");
              continue;
            }
          } catch {
            omittedUnsafe += 1;
            markTruncated("unsafe_entries_omitted");
            continue;
          }
        }
        results.push({ path: normalized, type });
      }
      if (entry.isDirectory()) {
        await walk(`${relativeDir.length === 0 ? "" : `${relativeDir}/`}${entry.name}`, depth + 1);
      }
    }
  }

  await walk("", 0);
  return {
    results,
    truncated,
    limitations: [...limitations],
    omittedSensitive,
    omittedUnsafe,
    visited
  };
}
