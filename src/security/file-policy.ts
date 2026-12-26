import { UserError } from "../errors.js";

const MAX_RELATIVE_PATH_LENGTH = 1024;
const MAX_SEGMENT_BYTES = 255;
const MAX_READ_DENY_PATTERNS = 50;
const MAX_DENY_PATTERN_LENGTH = 256;

const WINDOWS_RESERVED = new Set([
  "CON",
  "PRN",
  "AUX",
  "NUL",
  "COM1",
  "COM2",
  "COM3",
  "COM4",
  "COM5",
  "COM6",
  "COM7",
  "COM8",
  "COM9",
  "LPT1",
  "LPT2",
  "LPT3",
  "LPT4",
  "LPT5",
  "LPT6",
  "LPT7",
  "LPT8",
  "LPT9"
]);

const DEMONSTRATION_ENV_PATTERN = /(^|\.)env\.(example|sample|template|dist)$/;
const PRIVATE_KEY_FILENAMES = new Set([
  "id_rsa",
  "id_dsa",
  "id_ecdsa",
  "id_ed25519"
]);
const PRIVATE_KEY_EXTENSIONS = [
  ".pem",
  ".key",
  ".p8",
  ".p12",
  ".pfx",
  ".jks",
  ".keystore",
  ".ppk",
  ".kdbx"
];
const CREDENTIAL_BASENAMES = new Set([
  "credentials",
  "credentials.json",
  "credentials.yaml",
  "credentials.yml",
  "secrets",
  "secrets.json",
  "secrets.yaml",
  "secrets.yml",
  "secret.json",
  "secret.yaml",
  "secret.yml",
  ".netrc",
  ".npmrc",
  ".pypirc",
  ".git-credentials",
  ".htpasswd",
  "service-account.json",
  "service_account.json"
]);
const CREDENTIAL_DIRECTORIES = new Set([
  ".ssh",
  ".aws",
  ".gnupg",
  ".docker",
  ".kube"
]);

function hasUnpairedSurrogate(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      index += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function validateSegment(segment: string): void {
  if (
    segment.length === 0 ||
    segment === "." ||
    segment === ".." ||
    segment.includes(":") ||
    segment.endsWith(".") ||
    segment.endsWith(" ") ||
    /[\u0000-\u001f\u007f-\u009f]/.test(segment) ||
    /[\u202a-\u202e\u2066-\u2069\u200b-\u200f\u2028\u2029\ufeff\ufffd]/.test(segment) ||
    /[<>:"|?*]/.test(segment)
  ) {
    throw new UserError("Path contains an unsafe or ambiguous segment");
  }
  const stem = segment.split(".")[0]!.toUpperCase();
  if (WINDOWS_RESERVED.has(stem)) {
    throw new UserError("Path uses a reserved platform name");
  }
  if (Buffer.byteLength(segment, "utf8") > MAX_SEGMENT_BYTES) {
    throw new UserError("Path segment is too long");
  }
}

/**
 * Lexically validates a project-relative path. Filesystem resolution still
 * must be performed by ProjectRegistry.resolveRelativePath().
 */
export function normalizeProjectRelativePath(input: unknown): string {
  if (typeof input !== "string" || input.length === 0) {
    throw new UserError("Path must be a non-empty project-relative path");
  }
  if (input.length > MAX_RELATIVE_PATH_LENGTH) {
    throw new UserError("Path is too long");
  }
  if (input.includes("\\")) {
    throw new UserError("Path must use '/' separators");
  }
  if (
    input.includes("\0") ||
    input.includes("\r") ||
    input.includes("\n") ||
    hasUnpairedSurrogate(input) ||
    input !== input.normalize("NFC") ||
    /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069\u200b-\u200f\u2028\u2029\ufeff\ufffd]/.test(
      input
    )
  ) {
    throw new UserError("Path contains unsupported characters or ambiguous encoding");
  }
  if (
    input.startsWith("/") ||
    input.endsWith("/") ||
    /^[A-Za-z]:/.test(input) ||
    input.startsWith("//") ||
    input.includes("%")
  ) {
    throw new UserError("Absolute, device, or encoded paths are not allowed");
  }
  const segments = input.split("/");
  for (const segment of segments) validateSegment(segment);
  return segments.join("/");
}

function validateDenyPattern(input: unknown, index: number): string {
  if (
    typeof input !== "string" ||
    input.length === 0 ||
    input.length > MAX_DENY_PATTERN_LENGTH ||
    input.includes("\\") ||
    input.startsWith("/") ||
    input.endsWith("/") ||
    input.includes("//") ||
    /^[A-Za-z]:/.test(input) ||
    /[\u0000-\u001f\u007f-\u009f]/.test(input)
  ) {
    throw new UserError(`Read deny pattern ${index} is invalid`);
  }
  const segments = input.split("/");
  if (segments.some((segment) => segment.length === 0 || segment === "." || segment === "..")) {
    throw new UserError(`Read deny pattern ${index} contains an unsafe segment`);
  }
  return input;
}

export function validateReadDenyPatterns(input: unknown): string[] | undefined {
  if (input === undefined) return undefined;
  if (!Array.isArray(input)) {
    throw new UserError("Project readDenyPatterns must be an array of path patterns");
  }
  if (input.length > MAX_READ_DENY_PATTERNS) {
    throw new UserError(
      `Project readDenyPatterns may contain at most ${MAX_READ_DENY_PATTERNS} patterns`
    );
  }
  return input.map((pattern, index) => validateDenyPattern(pattern, index));
}

function globToRegExp(pattern: string): RegExp {
  let source = "^";
  const matchesDirectoryTree = pattern.endsWith("/**");
  const effective = matchesDirectoryTree ? pattern.slice(0, -3) : pattern;
  for (let index = 0; index < effective.length; index += 1) {
    const char = effective[index]!;
    if (char === "*") {
      if (effective[index + 1] === "*") {
        index += 1;
        if (effective[index + 1] === "/") {
          index += 1;
          source += "(?:.*/)?";
        } else {
          source += ".*";
        }
      } else {
        source += "[^/]*";
      }
    } else if (char === "?") {
      source += "[^/]";
    } else if ("\\^$+?.()|{}[]".includes(char)) {
      source += `\\${char}`;
    } else {
      source += char;
    }
  }
  if (matchesDirectoryTree) source += "(?:/.*)?";
  source += "$";
  return new RegExp(source, "i");
}

function isDefaultSensitivePath(relativePath: string): boolean {
  const segments = relativePath.toLowerCase().split("/");
  const basename = segments.at(-1)!;
  if (segments.includes(".git")) return true;
  if (
    CREDENTIAL_DIRECTORIES.has(basename) ||
    segments.slice(0, -1).some((segment) => CREDENTIAL_DIRECTORIES.has(segment))
  ) {
    return true;
  }
  if (
    (basename === ".env" ||
      basename.startsWith(".env.") ||
      basename.endsWith(".env") ||
      basename.includes(".env.")) &&
    !DEMONSTRATION_ENV_PATTERN.test(basename)
  ) {
    return true;
  }
  if (PRIVATE_KEY_FILENAMES.has(basename)) return true;
  if (PRIVATE_KEY_EXTENSIONS.some((extension) => basename.endsWith(extension))) return true;
  if (CREDENTIAL_BASENAMES.has(basename)) return true;
  return false;
}

export function isReadDeniedPath(
  relativePath: string,
  customPatterns: readonly string[] = []
): boolean {
  if (isDefaultSensitivePath(relativePath)) return true;
  if (customPatterns.length === 0) return false;
  const lower = relativePath.toLowerCase();
  return customPatterns.some((pattern) => globToRegExp(pattern.toLowerCase()).test(lower));
}

export const DEFAULT_READ_DENY_DESCRIPTION =
  "default sensitive-path deny policy (.env secrets, private keys, credential files, .git internals)";
