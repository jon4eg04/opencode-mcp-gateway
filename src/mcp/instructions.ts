import { readFileSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { UserError } from "../errors.js";

export const MAX_INSTRUCTIONS_BYTES = 16 * 1024;
export const DEFAULT_INSTRUCTIONS_PATH = fileURLToPath(
  new URL("../../MCP-INSTRUCTIONS.md", import.meta.url)
);
export const DEFAULT_HUB_INSTRUCTIONS_PATH = fileURLToPath(
  new URL("../../MCP-HUB-INSTRUCTIONS.md", import.meta.url)
);

export type LoadedInstructions = {
  source: "default" | "override";
  path: string;
  text: string;
  bytes: number;
};

export function loadInstructions(
  overridePath?: string,
  baseDirectory?: string,
  defaultPath: string = DEFAULT_INSTRUCTIONS_PATH
): LoadedInstructions {
  const source: "default" | "override" = overridePath ? "override" : "default";
  const path = overridePath
    ? isAbsolute(overridePath)
      ? resolve(overridePath)
      : resolve(baseDirectory ?? process.cwd(), overridePath)
    : defaultPath;

  let buffer: Buffer;
  try {
    buffer = readFileSync(path);
  } catch {
    throw new UserError(`Unable to read MCP instructions file: ${path}`);
  }
  if (buffer.length > MAX_INSTRUCTIONS_BYTES) {
    throw new UserError(
      `MCP instructions file exceeds the ${MAX_INSTRUCTIONS_BYTES} byte size limit`
    );
  }

  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(buffer);
  } catch {
    throw new UserError("MCP instructions file is not valid UTF-8");
  }
  if (text.trim().length === 0) {
    throw new UserError("MCP instructions file must not be empty");
  }
  return { source, path, text, bytes: buffer.length };
}
