import { spawn } from "node:child_process";
import {
  existsSync,
  lstatSync,
  readFileSync,
  realpathSync,
  statSync
} from "node:fs";
import { opendir } from "node:fs/promises";
import { delimiter, isAbsolute, join, relative, resolve, sep } from "node:path";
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

type GitSafetyInspection =
  | { isGitRepo: false }
  | { isGitRepo: true; safe: false; limitation: string }
  | {
      isGitRepo: true;
      safe: true;
      gitDir: string;
      commonDir: string;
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
const GIT_NULL_PATH = process.platform === "win32" ? "NUL" : "/dev/null";
const GIT_OUTPUT_BYTES = 256 * 1024;
const GIT_CONFIG_MAX_BYTES = 128 * 1024;
const GIT_ATTRIBUTES_MAX_BYTES = 64 * 1024;
const GIT_SAFETY_SCAN_MAX_VISITED = 10_000;
const GIT_SAFETY_SCAN_TIME_MS = 1_500;
const GIT_SAFETY_SCAN_MAX_DEPTH = 16;

const UNSAFE_CONFIG_SECTIONS = new Set([
  "filter",
  "include",
  "includeif",
  "diff",
  "difftool",
  "merge",
  "mergetool",
  "submodule",
  "alias",
  "credential",
  "gpg",
  "sendemail",
  "pager"
]);

const SAFE_CONFIG_SECTIONS = new Set([
  "user",
  "branch",
  "remote",
  "status",
  "gc",
  "pack",
  "index",
  "log",
  "rerere",
  "color",
  "advice",
  "column",
  "help",
  "init",
  "pull",
  "push",
  "fetch",
  "protocol",
  "safe",
  "fsck",
  "notes",
  "rebase",
  "am",
  "apply",
  "checkout",
  "commit",
  "tag",
  "format",
  "clone",
  "url",
  "http",
  "web",
  "gui",
  "sequence",
  "track",
  "transfer"
]);

const SAFE_CORE_KEYS = new Set([
  "repositoryformatversion",
  "filemode",
  "bare",
  "logallrefupdates",
  "ignorecase",
  "precomposeunicode",
  "autocrlf",
  "safecrlf",
  "eol",
  "symlinks",
  "longpaths",
  "protectntfs",
  "quotepath",
  "trustctime",
  "untrackedcache",
  "fscache",
  "bigfilethreshold",
  "ignorestat"
]);

const SAFE_EXTENSION_KEYS = new Set([
  "objectformat",
  "worktreeconfig",
  "refstorage"
]);

const UNSAFE_CONFIG_KEY_NAMES = new Set([
  "fsmonitor",
  "hookspath",
  "sshcommand",
  "askpass",
  "pager",
  "editor",
  "attributesfile",
  "excludesfile",
  "gitproxy",
  "worktree",
  "command",
  "external",
  "textconv",
  "uploadpack",
  "receivepack",
  "proxy",
  "promisor",
  "partialclonefilter",
  "submodulesummary",
  "clean",
  "smudge",
  "process",
  "driver",
  "helper",
  "gpgsign",
  "signingkey"
]);

const SAFE_ATTRIBUTE_TOKENS =
  /^[-!]?(filter|diff|merge|working-tree-encoding)(=|$)/i;

function pathKey(value: string): string {
  return process.platform === "win32" ? value.toLowerCase() : value;
}

function isInside(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function inspectCanonicalConfigKeys(keys: readonly string[]): string | null {
  for (const rawKey of keys) {
    const key = rawKey.trim().toLowerCase();
    if (key.length === 0) continue;
    const firstDot = key.indexOf(".");
    const lastDot = key.lastIndexOf(".");
    if (firstDot <= 0 || lastDot < firstDot || lastDot === key.length - 1) {
      return "unsafe_git_configuration";
    }
    const section = key.slice(0, firstDot);
    if (UNSAFE_CONFIG_SECTIONS.has(section)) return "unsafe_git_configuration";
    const keyName = key.slice(lastDot + 1);
    if (UNSAFE_CONFIG_KEY_NAMES.has(keyName)) return "unsafe_git_configuration";
    if (section === "core") {
      const coreKey = key.slice(firstDot + 1);
      if (coreKey.includes(".") || !SAFE_CORE_KEYS.has(coreKey)) {
        return "unsafe_git_configuration";
      }
      continue;
    }
    if (section === "extensions") {
      const extensionKey = key.slice(firstDot + 1);
      if (extensionKey.includes(".") || !SAFE_EXTENSION_KEYS.has(extensionKey)) {
        return "unsafe_git_configuration";
      }
      continue;
    }
    if (!SAFE_CONFIG_SECTIONS.has(section)) {
      return "unsafe_git_configuration";
    }
  }
  return null;
}

async function inspectConfigWithGit(
  executable: string,
  configFile: string,
  projectRoot: string
): Promise<string | null> {
  const result = await runGit(
    executable,
    [
      "--no-pager",
      "config",
      "--file",
      configFile,
      "--list",
      "--name-only",
      "--null",
      "--no-includes"
    ],
    projectRoot
  );
  if (
    result.spawnErrorCode ||
    result.timedOut ||
    result.truncatedOutput ||
    result.exitCode !== 0
  ) {
    return "unsafe_git_configuration";
  }
  const keys = result.stdout.split("\0").filter((key) => key.length > 0);
  return inspectCanonicalConfigKeys(keys);
}

async function inspectIndexMetadata(
  executable: string,
  gitDir: string,
  projectRoot: string
): Promise<string | null> {
  const listing = await runGit(
    executable,
    [
      "--no-optional-locks",
      "--no-pager",
      "--git-dir",
      gitDir,
      "--work-tree",
      projectRoot,
      "ls-files",
      "-z",
      "--cached",
      "--stage",
      "--",
      ".gitattributes",
      ".gitmodules",
      ":(glob)**/.gitattributes",
      ":(glob)**/.gitmodules"
    ],
    projectRoot
  );
  if (
    listing.spawnErrorCode ||
    listing.timedOut ||
    listing.truncatedOutput ||
    listing.exitCode !== 0
  ) {
    return "git_safety_scan_incomplete";
  }
  for (const record of listing.stdout.split("\0")) {
    if (record.length === 0) continue;
    const tab = record.indexOf("\t");
    if (tab < 0) return "git_safety_scan_incomplete";
    const meta = record.slice(0, tab).trim().split(/\s+/);
    const path = record.slice(tab + 1);
    const base = path.split("/").at(-1)?.toLowerCase() ?? "";
    if (base === ".gitmodules") return "submodules_not_supported";
    if (base !== ".gitattributes") continue;
    if (meta.length < 3) return "unsafe_git_attributes";
    const [mode, sha, stage] = meta;
    if (
      stage !== "0" ||
      (mode !== "100644" && mode !== "100755") ||
      !sha ||
      !/^[0-9a-f]{40,64}$/i.test(sha)
    ) {
      return "unsafe_git_attributes";
    }
    const blob = await runGit(
      executable,
      ["--no-pager", "--git-dir", gitDir, "cat-file", "blob", sha],
      projectRoot
    );
    if (
      blob.spawnErrorCode ||
      blob.timedOut ||
      blob.truncatedOutput ||
      blob.exitCode !== 0 ||
      Buffer.byteLength(blob.stdout, "utf8") > GIT_ATTRIBUTES_MAX_BYTES
    ) {
      return "unsafe_git_attributes";
    }
    if (inspectAttributesText(blob.stdout)) return "unsafe_git_attributes";
  }
  return null;
}

function inspectAttributesText(text: string): string | null {
  for (const rawLine of text.split(/\r?\n/)) {
    const withoutComment = rawLine.replace(/#.*$/, "").trim();
    if (withoutComment.length === 0) continue;
    const tokens = withoutComment.split(/\s+/);
    for (const token of tokens.slice(1)) {
      if (SAFE_ATTRIBUTE_TOKENS.test(token)) return "unsafe_git_attributes";
    }
  }
  return null;
}

function readSmallRegularFileSync(
  path: string,
  maxBytes: number
): { ok: true; text: string } | { ok: false; missing: boolean } {
  let info;
  try {
    info = lstatSync(path);
  } catch (error) {
    const code =
      typeof error === "object" && error && "code" in error
        ? (error as { code?: unknown }).code
        : undefined;
    if (code === "ENOENT") return { ok: false, missing: true };
    return { ok: false, missing: false };
  }
  if (info.isSymbolicLink() || !info.isFile() || info.size > maxBytes) {
    return { ok: false, missing: false };
  }
  try {
    return { ok: true, text: readFileSync(path, "utf8") };
  } catch {
    return { ok: false, missing: false };
  }
}

async function inspectGitSafety(projectDir: string): Promise<GitSafetyInspection> {
  let projectRoot: string;
  try {
    projectRoot = realpathSync(projectDir);
  } catch {
    return { isGitRepo: true, safe: false, limitation: "unsafe_git_metadata" };
  }
  const dotGit = join(projectRoot, ".git");
  let dotInfo;
  try {
    dotInfo = lstatSync(dotGit);
  } catch (error) {
    const code =
      typeof error === "object" && error && "code" in error
        ? (error as { code?: unknown }).code
        : undefined;
    if (code === "ENOENT") return { isGitRepo: false };
    return { isGitRepo: true, safe: false, limitation: "unsafe_git_metadata" };
  }
  let gitDir: string;
  if (dotInfo.isSymbolicLink()) {
    return { isGitRepo: true, safe: false, limitation: "unsafe_git_metadata" };
  }
  if (dotInfo.isDirectory()) {
    try {
      gitDir = realpathSync(dotGit);
    } catch {
      return { isGitRepo: true, safe: false, limitation: "unsafe_git_metadata" };
    }
  } else if (dotInfo.isFile()) {
    const pointer = readSmallRegularFileSync(dotGit, 4096);
    if (!pointer.ok) {
      return { isGitRepo: true, safe: false, limitation: "unsafe_git_metadata" };
    }
    const match = /^gitdir:\s*(.+?)\s*$/m.exec(pointer.text);
    if (!match) {
      return { isGitRepo: true, safe: false, limitation: "unsafe_git_metadata" };
    }
    const raw = match[1]!;
    const target = isAbsolute(raw) ? resolve(raw) : resolve(projectRoot, raw);
    try {
      if (!statSync(target).isDirectory()) {
        return { isGitRepo: true, safe: false, limitation: "unsafe_git_metadata" };
      }
      gitDir = realpathSync(target);
    } catch {
      return { isGitRepo: true, safe: false, limitation: "unsafe_git_metadata" };
    }
  } else {
    return { isGitRepo: true, safe: false, limitation: "unsafe_git_metadata" };
  }

  let commonDir = gitDir;
  const commonDirFile = join(gitDir, "commondir");
  if (existsSync(commonDirFile)) {
    const contents = readSmallRegularFileSync(commonDirFile, 4096);
    if (!contents.ok) {
      return { isGitRepo: true, safe: false, limitation: "unsafe_git_metadata" };
    }
    const raw = contents.text.trim();
    if (raw.length === 0) {
      return { isGitRepo: true, safe: false, limitation: "unsafe_git_metadata" };
    }
    const target = isAbsolute(raw) ? resolve(raw) : resolve(gitDir, raw);
    try {
      if (!statSync(target).isDirectory()) {
        return { isGitRepo: true, safe: false, limitation: "unsafe_git_metadata" };
      }
      commonDir = realpathSync(target);
    } catch {
      return { isGitRepo: true, safe: false, limitation: "unsafe_git_metadata" };
    }
  }

  const executable = resolveTrustedGitExecutable(projectRoot);
  if (!executable) {
    return {
      isGitRepo: true,
      safe: false,
      limitation: "trusted_git_executable_unavailable"
    };
  }

  const configFiles = [
    { path: join(commonDir, "config"), required: true },
    { path: join(gitDir, "config.worktree"), required: false }
  ];
  for (const configFile of configFiles) {
    const config = readSmallRegularFileSync(configFile.path, GIT_CONFIG_MAX_BYTES);
    if (!config.ok) {
      if (config.missing && !configFile.required) continue;
      return { isGitRepo: true, safe: false, limitation: "unsafe_git_configuration" };
    }
    const reason = await inspectConfigWithGit(executable, configFile.path, projectRoot);
    if (reason) return { isGitRepo: true, safe: false, limitation: reason };
  }

  const indexLimitation = await inspectIndexMetadata(executable, gitDir, projectRoot);
  if (indexLimitation) {
    return { isGitRepo: true, safe: false, limitation: indexLimitation };
  }

  const explicitAttributeFiles = [
    join(projectRoot, ".gitattributes"),
    join(gitDir, "info", "attributes"),
    join(commonDir, "info", "attributes")
  ];
  for (const attributeFile of explicitAttributeFiles) {
    const result = readSmallRegularFileSync(attributeFile, GIT_ATTRIBUTES_MAX_BYTES);
    if (!result.ok) {
      if (result.missing) continue;
      return { isGitRepo: true, safe: false, limitation: "unsafe_git_attributes" };
    }
    const reason = inspectAttributesText(result.text);
    if (reason) return { isGitRepo: true, safe: false, limitation: reason };
  }

  const startedAt = Date.now();
  let visited = 0;
  let scanIncomplete = false;
  let safetyFailure: string | null = null;
  async function scanTree(relativeDir: string, depth: number): Promise<void> {
    if (scanIncomplete || safetyFailure) return;
    if (depth > GIT_SAFETY_SCAN_MAX_DEPTH) {
      scanIncomplete = true;
      return;
    }
    let directory;
    try {
      directory = await opendir(
        relativeDir.length === 0 ? projectRoot : join(projectRoot, relativeDir)
      );
    } catch {
      scanIncomplete = true;
      return;
    }
    try {
      for await (const entry of directory) {
        if (Date.now() - startedAt > GIT_SAFETY_SCAN_TIME_MS) {
          scanIncomplete = true;
          break;
        }
        if (visited >= GIT_SAFETY_SCAN_MAX_VISITED) {
          scanIncomplete = true;
          break;
        }
        visited += 1;
        const relativePath =
          relativeDir.length === 0 ? entry.name : `${relativeDir}/${entry.name}`;
        if (entry.name === ".git") {
          if (relativeDir.length > 0) {
            safetyFailure = "nested_git_repository_unsupported";
            return;
          }
          continue;
        }
        if (entry.isSymbolicLink()) {
          if (entry.name === ".gitattributes" || entry.name === ".gitmodules") {
            safetyFailure = "unsafe_git_attributes";
            return;
          }
          continue;
        }
        if (entry.name === ".gitmodules") {
          safetyFailure = "submodules_not_supported";
          return;
        }
        if (entry.isFile() && entry.name === ".gitattributes") {
          const result = readSmallRegularFileSync(
            join(projectRoot, relativePath),
            GIT_ATTRIBUTES_MAX_BYTES
          );
          if (!result.ok) {
            safetyFailure = "unsafe_git_attributes";
            return;
          }
          if (inspectAttributesText(result.text)) {
            safetyFailure = "unsafe_git_attributes";
            return;
          }
        }
        if (entry.isDirectory()) {
          await scanTree(relativePath, depth + 1);
          if (scanIncomplete || safetyFailure) return;
        }
      }
    } catch {
      scanIncomplete = true;
    } finally {
      await directory.close().catch(() => undefined);
    }
  }
  await scanTree("", 0);
  if (safetyFailure) {
    return { isGitRepo: true, safe: false, limitation: safetyFailure };
  }
  if (scanIncomplete) {
    return {
      isGitRepo: true,
      safe: false,
      limitation: "git_safety_scan_incomplete"
    };
  }
  return { isGitRepo: true, safe: true, gitDir, commonDir };
}

function resolveTrustedGitExecutable(projectDir: string): string | null {
  let projectRoot: string;
  try {
    projectRoot = realpathSync(projectDir);
  } catch {
    projectRoot = resolve(projectDir);
  }
  const candidates: string[] = [];
  const addCandidate = (candidate: string): void => {
    if (!candidate || !isAbsolute(candidate)) return;
    candidates.push(candidate);
  };
  if (process.platform === "win32") {
    const programFiles = process.env.ProgramFiles ?? "C:\\Program Files";
    const programFilesX86 = process.env["ProgramFiles(x86)"] ?? "C:\\Program Files (x86)";
    const localAppData = process.env.LOCALAPPDATA;
    addCandidate(join(programFiles, "Git", "cmd", "git.exe"));
    addCandidate(join(programFiles, "Git", "bin", "git.exe"));
    addCandidate(join(programFilesX86, "Git", "cmd", "git.exe"));
    if (localAppData) addCandidate(join(localAppData, "Programs", "Git", "cmd", "git.exe"));
  } else {
    addCandidate("/usr/bin/git");
    addCandidate("/usr/local/bin/git");
    addCandidate("/bin/git");
  }
  for (const entry of (process.env.PATH ?? "").split(delimiter)) {
    const trimmed = entry.trim().replace(/^"|"$/g, "");
    if (!trimmed || !isAbsolute(trimmed)) continue;
    const directory = resolve(trimmed);
    if (isInside(projectRoot, directory)) continue;
    addCandidate(join(directory, process.platform === "win32" ? "git.exe" : "git"));
  }
  const seen = new Set<string>();
  for (const candidate of candidates) {
    const key = pathKey(candidate);
    if (seen.has(key)) continue;
    seen.add(key);
    try {
      if (!statSync(candidate).isFile()) continue;
      const resolved = realpathSync(candidate);
      if (isInside(projectRoot, resolved)) continue;
      return resolved;
    } catch {
      continue;
    }
  }
  return null;
}

function safeGitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (key.toUpperCase().startsWith("GIT_")) continue;
    env[key] = value;
  }
  env.GIT_TERMINAL_PROMPT = "0";
  env.GIT_CONFIG_NOSYSTEM = "1";
  env.GIT_CONFIG_SYSTEM = GIT_NULL_PATH;
  env.GIT_CONFIG_GLOBAL = GIT_NULL_PATH;
  env.GIT_ATTR_NOSYSTEM = "1";
  env.GIT_OPTIONAL_LOCKS = "0";
  env.LC_ALL = "C";
  return env;
}

function runGit(
  executable: string,
  args: readonly string[],
  cwd: string
): Promise<GitRunResult> {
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
      child = spawn(executable, args, {
        cwd,
        env: safeGitEnv(),
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
        shell: false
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
      if (stdoutBytes >= GIT_OUTPUT_BYTES) {
        truncatedOutput = true;
        return;
      }
      const remaining = GIT_OUTPUT_BYTES - stdoutBytes;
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
  const safety = await inspectGitSafety(cwd);
  if (!safety.isGitRepo) {
    return {
      isGitRepo: false,
      branch: null,
      files: [],
      truncated: false,
      limitations: ["not_a_git_repository"]
    };
  }
  if (!safety.safe) {
    return {
      isGitRepo: true,
      branch: null,
      files: [],
      truncated: true,
      limitations: [safety.limitation]
    };
  }
  const executable = resolveTrustedGitExecutable(cwd);
  if (!executable) {
    return {
      isGitRepo: true,
      branch: null,
      files: [],
      truncated: true,
      limitations: ["trusted_git_executable_unavailable"]
    };
  }
  const statusArgs = [
    "--no-optional-locks",
    "-c",
    "core.fsmonitor=false",
    "-c",
    "core.untrackedCache=false",
    "-c",
    "submodule.recurse=false",
    "-c",
    `core.attributesFile=${GIT_NULL_PATH}`,
    "status",
    "--porcelain=v1",
    "-z",
    "--branch",
    "--untracked-files=all",
    "--ignore-submodules=all"
  ];
  const result = await runGit(executable, statusArgs, cwd);
  if (result.spawnErrorCode) {
    return {
      isGitRepo: true,
      branch: null,
      files: [],
      truncated: true,
      limitations: ["trusted_git_executable_unavailable"]
    };
  }
  if (result.timedOut) {
    return {
      isGitRepo: true,
      branch: null,
      files: [],
      truncated: true,
      limitations: ["git_status_timeout"]
    };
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
    return {
      isGitRepo: true,
      branch: null,
      files: [],
      truncated: true,
      limitations: ["git_status_failed"]
    };
  }
  const prefixResult = await runGit(
    executable,
    [
      "--no-optional-locks",
      "-c",
      "core.fsmonitor=false",
      "-c",
      `core.attributesFile=${GIT_NULL_PATH}`,
      "rev-parse",
      "--show-prefix"
    ],
    cwd
  );
  if (prefixResult.exitCode !== 0 || prefixResult.spawnErrorCode || prefixResult.timedOut) {
    return {
      isGitRepo: true,
      branch: null,
      files: [],
      truncated: true,
      limitations: ["git_status_failed"]
    };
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
