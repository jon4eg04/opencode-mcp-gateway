import { lstat, opendir } from "node:fs/promises";
import type { Dirent } from "node:fs";
import { normalizeProjectRelativePath } from "../security/file-policy.js";
import type { ProjectConfig, ProjectRegistry } from "../security/projects.js";

const MAX_FIND_RESULT_SERIALIZED_BYTES = 48 * 1024;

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

export type FindDirectoryHandle = AsyncIterable<Dirent> & {
  close: () => Promise<void>;
};

export type FindFilesOptions = {
  query: string;
  type?: FindEntryType;
  limit: number;
  maxDepth?: number;
  maxVisited?: number;
  maxTimeMs?: number;
  now?: () => number;
  openDirectory?: (path: string) => Promise<FindDirectoryHandle>;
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
  let resultBytes = 0;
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
    let absoluteDir: string;
    if (relativeDir.length === 0) {
      absoluteDir = project.directory;
    } else {
      try {
        const resolved = registry.resolveRelativePathDetailed(project.id, relativeDir);
        if (resolved.blockedByPolicy) {
          omittedSensitive += 1;
          markTruncated("sensitive_entries_omitted");
          return;
        }
        absoluteDir = resolved.canonical;
      } catch {
        omittedUnsafe += 1;
        markTruncated("unsafe_entries_omitted");
        return;
      }
    }

    let directory: FindDirectoryHandle;
    try {
      directory = options.openDirectory
        ? await options.openDirectory(absoluteDir)
        : await opendir(absoluteDir);
    } catch {
      markTruncated("directory_unreadable");
      return;
    }
    try {
      for await (const entry of directory) {
        if (stop) break;
        if (now() - startedAt > maxTimeMs) {
          markTruncated("time_limit");
          stop = true;
          break;
        }
        if (visited >= maxVisited) {
          markTruncated("traversal_budget");
          stop = true;
          break;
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
          // Never follow links during discovery. Still classify a link to a
          // sensitive canonical target as sensitive rather than exposing it.
          try {
            const resolved = registry.resolveRelativePathDetailed(project.id, normalized);
            if (resolved.blockedByPolicy) {
              omittedSensitive += 1;
              markTruncated("sensitive_entries_omitted");
            } else {
              omittedUnsafe += 1;
              markTruncated("unsafe_entries_omitted");
            }
          } catch {
            omittedUnsafe += 1;
            markTruncated("unsafe_entries_omitted");
          }
          continue;
        }
        if (!entry.isFile() && !entry.isDirectory()) {
          omittedUnsafe += 1;
          markTruncated("unsafe_entries_omitted");
          continue;
        }
        if (registry.isReadDenied(project.id, normalized)) {
          omittedSensitive += 1;
          markTruncated("sensitive_entries_omitted");
          continue;
        }

        const type: FindEntryType = entry.isDirectory() ? "directory" : "file";
        let resolved: ReturnType<ProjectRegistry["resolveRelativePathDetailed"]> | null = null;
        if (entry.isDirectory() || (options.type === undefined || options.type === type) && normalized.toLowerCase().includes(query)) {
          try {
            resolved = registry.resolveRelativePathDetailed(project.id, normalized);
          } catch {
            omittedUnsafe += 1;
            markTruncated("unsafe_entries_omitted");
            continue;
          }
          if (resolved.blockedByPolicy) {
            omittedSensitive += 1;
            markTruncated("sensitive_entries_omitted");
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
            break;
          }
          if (entry.isFile()) {
            try {
              const info = await lstat(resolved!.canonical);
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
          const entryResult = { path: normalized, type };
          const serializedBytes =
            Buffer.byteLength(JSON.stringify(entryResult), "utf8") + 1;
          if (
            resultBytes + serializedBytes >
            MAX_FIND_RESULT_SERIALIZED_BYTES
          ) {
            markTruncated("result_size_limit");
            stop = true;
            break;
          }
          resultBytes += serializedBytes;
          results.push(entryResult);
        }
        if (entry.isDirectory()) {
          await walk(normalized, depth + 1);
          if (stop) break;
        }
      }
    } catch {
      markTruncated("directory_unreadable");
    } finally {
      await directory.close().catch(() => undefined);
    }
  }

  await walk("", 0);
  results.sort((left, right) =>
    left.path === right.path
      ? left.type.localeCompare(right.type)
      : left.path.localeCompare(right.path)
  );
  return {
    results,
    truncated,
    limitations: [...limitations],
    omittedSensitive,
    omittedUnsafe,
    visited
  };
}
