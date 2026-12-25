import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import {
  createProtectedFile,
  replaceProtectedFile,
  verifyProtectedFile
} from "../security/secure-file.js";

export type InitConfigOptions = {
  configPath: string;
  force?: boolean;
};

export type InitConfigResult = {
  path: string;
  created: boolean;
};

export function buildInitialConfigObject(): Record<string, unknown> {
  return {
    server: {
      host: "127.0.0.1",
      port: 8787,
      allowedHosts: ["127.0.0.1", "localhost"]
    },
    opencode: {
      baseUrl: "http://127.0.0.1:4096"
    },
    auth: {
      mode: "bearer",
      token: randomBytes(32).toString("hex")
    },
    projects: [
      {
        id: "replace-me",
        name: "Replace with your project",
        directory: "REPLACE_WITH_ABSOLUTE_PROJECT_PATH"
      }
    ]
  };
}

export async function initConfig(options: InitConfigOptions): Promise<InitConfigResult> {
  const configPath = resolve(options.configPath);
  const exists = existsSync(configPath);
  if (exists && !options.force) {
    throw new Error(
      `Config already exists: ${configPath}. Use --force to overwrite a protected config explicitly.`
    );
  }
  if (exists) {
    // Never overwrite an existing unprotected config, even with --force.
    await verifyProtectedFile(configPath);
  }

  const content = JSON.stringify(buildInitialConfigObject(), null, 2) + "\n";
  if (exists) {
    await replaceProtectedFile(configPath, content);
  } else {
    await createProtectedFile(configPath, content);
  }
  return { path: configPath, created: true };
}
