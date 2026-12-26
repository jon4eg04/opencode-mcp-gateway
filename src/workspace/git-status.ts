import { spawn } from "node:child_process";
import { normalisePath } from "./path-utils.js";

export type GitFileState = {
  file: string;
  status: "added" | "deleted" | "modified";
  staged: boolean;
  unstaged: boolean;
  untracked: boolean;
};

export type GitStatusOutcome = {
  isGitRepo: boolean;
  branch: string | null;
  files: GitFileState[];
  truncated: boolean;
  limitations: string[];
};

type GitRunResult = {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  truncatedOutput: boolean;
  timedOut: boolean;
  spawnErrorCode: string | null;
};

const GIT_TIMEOUT_MS = 10_000;
const GIT_MAX_OUTPUT_BYTES = 256 * 1024;

function safeGitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (key.toUpperCase().startsWith("GIT_")) continue;
    env[key] = value;
  }
  env.GIT_TERMINAL_PROMPT = "0";
  return env;
}

function runGit(args: readonly string[], cwd: string): Promise<GitRunResult> {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let stdoutBytes = 0;
    let truncatedOutput = false;
    let timedOut = false;
    let spawnErrorCode: string | null = null;
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (exitCode: number | null): void => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      resolve({
        exitCode,
        stdout,
        stderr,
        truncatedOutput,
        timedOut,
        spawnErrorCode
      });
    };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn("git", args, {
        cwd,
        env: safeGitEnv(),
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true
      });
    } catch (error) {
      spawnErrorCode =
        typeof error === "object" && error && "code" in error
          ? String((error as { code?: unknown }).code)
          : "UNKNOWN";
      finish(null);
      return;
    }
    timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill();
      } catch {
        // ignore
      }
    }, GIT_TIMEOUT_MS);
    child.stdout?.on("data", (chunk: Buffer) => {
      if (stdoutBytes >= GIT_MAX_OUTPUT_BYTES) {
        truncatedOutput = true;
        return;
      }
      const remaining = GIT_MAX_OUTPUT_BYTES - stdoutBytes;
      const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
      stdout += slice.toString("utf8");
      stdoutBytes += slice.length;
      if (slice.length < chunk.length) {
        truncatedOutput = true;
        try {
          child.kill();
        } catch {
          // ignore
        }
      }
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderr.length < 4096) stderr += chunk.toString("utf8").slice(0, 4096 - stderr.length);
    });
    child.once("error", (error) => {
      const code =
        typeof error === "object" && error && "code" in error
          ? String((error as { code?: unknown }).code)
          : "UNKNOWN";
      spawnErrorCode = code;
      finish(null);
    });
    child.once("close", (code) => finish(code));
  });
}

function parsePorcelain(
  stdout: string,
  prefix: string
): { branch: string | null; files: GitFileState[]; renames: boolean } {
  const tokens = stdout.split("\0");
  let branch: string | null = null;
  const files: GitFileState[] = [];
  let renames = false;
  let index = 0;
  while (index < tokens.length) {
    const token = tokens[index]!;
    index += 1;
    if (token.length === 0) continue;
    if (token.startsWith("## ")) {
      const header = token.slice(3);
      if (header.startsWith("HEAD (no branch)")) branch = null;
      else if (header.startsWith("No commits yet on ")) {
        branch = header.slice("No commits yet on ".length).split(" ")[0] ?? null;
      } else {
        branch = header.split("...")[0]!.split(" ")[0] ?? null;
      }
      continue;
    }
    if (token.length < 4 || token[2] !== " ") continue;
    const x = token[0]!;
    const y = token[1]!;
    let path = token.slice(3);
    if (x === "R" || x === "C" || y === "R" || y === "C") {
      renames = true;
      // With -z, rename/copy entries carry the source path as the next token.
      index += 1;
    }
    if (prefix.length > 0) {
      const normalizedPath = normalisePath(path);
      if (!normalizedPath.startsWith(prefix)) continue;
      path = normalizedPath.slice(prefix.length);
    }
    const untracked = x === "?" && y === "?";
    const staged = !untracked && x !== " ";
    const unstaged = !untracked && y !== " ";
    const status: GitFileState["status"] =
      untracked || x === "A" || y === "A"
        ? "added"
        : x === "D" || y === "D"
          ? "deleted"
          : "modified";
    files.push({ file: path, status, staged, unstaged, untracked });
  }
  return { branch, files, renames };
}

export async function readGitStatus(cwd: string): Promise<GitStatusOutcome> {
  const statusArgs = [
    "--no-optional-locks",
    "-c",
    "core.fsmonitor=false",
    "-c",
    "core.untrackedCache=false",
    "status",
    "--porcelain=v1",
    "-z",
    "--branch",
    "--untracked-files=all"
  ];
  const result = await runGit(statusArgs, cwd);
  if (result.spawnErrorCode === "ENOENT") {
    throw Object.assign(new Error("Git executable is not available"), {
      toolCode: "UNSUPPORTED"
    });
  }
  if (result.timedOut) {
    throw Object.assign(new Error("Git status timed out"), {
      toolCode: "TIMEOUT_OR_UNKNOWN",
      retryable: true
    });
  }
  if (result.exitCode === 128) {
    return {
      isGitRepo: false,
      branch: null,
      files: [],
      truncated: false,
      limitations: ["not_a_git_repository"]
    };
  }
  if (result.exitCode !== 0 && !result.truncatedOutput) {
    throw Object.assign(new Error("Git status failed"), {
      toolCode: "UPSTREAM_UNAVAILABLE"
    });
  }
  const prefixResult = await runGit(
    [
      "--no-optional-locks",
      "-c",
      "core.fsmonitor=false",
      "rev-parse",
      "--show-prefix"
    ],
    cwd
  );
  if (prefixResult.exitCode !== 0) {
    throw Object.assign(new Error("Git repository inspection failed"), {
      toolCode: "UPSTREAM_UNAVAILABLE"
    });
  }
  const prefix = normalisePath(prefixResult.stdout.trim()).replace(/\/+$/, "");
  const normalizedPrefix = prefix.length > 0 ? `${prefix}/` : "";
  let statusOutput = result.stdout;
  if (result.truncatedOutput) {
    const lastNul = statusOutput.lastIndexOf("\0");
    statusOutput = lastNul >= 0 ? statusOutput.slice(0, lastNul + 1) : "";
  }
  const parsed = parsePorcelain(statusOutput, normalizedPrefix);
  const limitations: string[] = [];
  if (result.truncatedOutput) limitations.push("git_output_limit");
  if (parsed.renames) limitations.push("renames_reported_as_modified");
  return {
    isGitRepo: true,
    branch: parsed.branch,
    files: parsed.files,
    truncated: result.truncatedOutput,
    limitations
  };
}
