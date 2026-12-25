import { execFile, execFileSync } from "node:child_process";
import {
  closeSync,
  constants,
  fsyncSync,
  mkdirSync,
  openSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync
} from "node:fs";
import { dirname, resolve } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export type WindowsAclRule = {
  type: string;
  sid: string;
  rights: string;
  inherited: boolean;
};

export type WindowsAcl = {
  protected: boolean;
  ownerSid: string;
  rules: WindowsAclRule[];
};

export type WindowsAclOps = {
  getCurrentUserSid: () => Promise<string>;
  restrictToUser: (filePath: string, sid: string) => Promise<void>;
  readEffectiveAcl: (filePath: string) => Promise<WindowsAcl>;
};

export type ProtectedFileOptions = {
  platform?: NodeJS.Platform;
  aclOps?: WindowsAclOps;
};

function windowsPowerShellEnv(filePath: string, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, ...extra, ACL_PROBE_PATH: filePath };
  // GitHub's pwsh shell exports a PSModulePath that can make Windows PowerShell
  // 5.1 fail to load its modules. Let powershell.exe use its own module path.
  delete env.PSModulePath;
  return env;
}

function defaultWindowsAclOps(): WindowsAclOps {
  return {
    getCurrentUserSid: async () => {
      const { stdout } = await execFileAsync(
        "whoami.exe",
        ["/user", "/fo", "csv", "/nh"],
        { timeout: 10_000, windowsHide: true }
      );
      const match = stdout.match(/S-1-\d+(?:-\d+)+/);
      if (!match) throw new Error("Unable to determine the current Windows user SID");
      return match[0];
    },
    restrictToUser: async (filePath, sid) => {
      const script = [
        "$ErrorActionPreference = 'Stop'",
        "$sid = [System.Security.Principal.SecurityIdentifier]::new($env:ACL_TARGET_SID)",
        "$acl = [System.Security.AccessControl.FileSecurity]::new()",
        "$acl.SetAccessRuleProtection($true, $false)",
        "$rule = [System.Security.AccessControl.FileSystemAccessRule]::new($sid, [System.Security.AccessControl.FileSystemRights]::FullControl, [System.Security.AccessControl.AccessControlType]::Allow)",
        "$acl.AddAccessRule($rule)",
        "$acl.SetOwner($sid)",
        "[System.IO.File]::SetAccessControl($env:ACL_PROBE_PATH, $acl)"
      ].join("; ");
      await execFileAsync(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-Command", script],
        {
          env: windowsPowerShellEnv(filePath, { ACL_TARGET_SID: sid }),
          timeout: 10_000,
          windowsHide: true
        }
      );
    },
    readEffectiveAcl: async (filePath) => {
      const script = [
        "$ErrorActionPreference = 'Stop'",
        "$acl = [System.IO.File]::GetAccessControl($env:ACL_PROBE_PATH)",
        "$rules = @($acl.Access | ForEach-Object { $rule = $_; $sid = $rule.IdentityReference.Value; try { $sid = $rule.IdentityReference.Translate([System.Security.Principal.SecurityIdentifier]).Value } catch {}; [pscustomobject]@{ type = $rule.AccessControlType.ToString(); sid = $sid; rights = $rule.FileSystemRights.ToString(); inherited = $rule.IsInherited } })",
        "[pscustomobject]@{ protected = $acl.AreAccessRulesProtected; ownerSid = $acl.GetOwner([System.Security.Principal.SecurityIdentifier]).Value; rules = $rules } | ConvertTo-Json -Compress -Depth 5"
      ].join("; ");
      const { stdout } = await execFileAsync(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-Command", script],
        {
          env: windowsPowerShellEnv(filePath),
          timeout: 10_000,
          windowsHide: true
        }
      );
      const parsed = JSON.parse(stdout.trim()) as {
        protected?: unknown;
        ownerSid?: unknown;
        rules?: WindowsAclRule | WindowsAclRule[] | null;
      };
      const rules =
        parsed.rules === null || parsed.rules === undefined
          ? []
          : Array.isArray(parsed.rules)
            ? parsed.rules
            : [parsed.rules];
      return {
        protected: parsed.protected === true,
        ownerSid: typeof parsed.ownerSid === "string" ? parsed.ownerSid : "",
        rules
      };
    }
  };
}

function windowsAclPrivacyReasons(acl: WindowsAcl, expectedSid: string): string[] {
  const reasons: string[] = [];
  if (!acl.protected) reasons.push("inheritance-not-disabled");
  if (acl.ownerSid !== expectedSid) reasons.push("owner-mismatch");
  if (acl.rules.length !== 1) {
    reasons.push(`unexpected-rule-count:${acl.rules.length}`);
  } else {
    const rule = acl.rules[0];
    if (!rule || rule.type.toLowerCase() !== "allow") reasons.push("unexpected-rule-type");
    if (rule?.sid !== expectedSid) reasons.push("rule-sid-mismatch");
    if (rule?.inherited) reasons.push("rule-inherited");
    if (!rule?.rights.includes("FullControl")) reasons.push("insufficient-rights");
  }
  return reasons;
}

function isWindowsAclPrivateWithReasons(acl: WindowsAcl, expectedSid: string): {
  ok: boolean;
  reasons: string[];
} {
  const reasons = windowsAclPrivacyReasons(acl, expectedSid);
  return { ok: reasons.length === 0, reasons };
}

export function isWindowsAclPrivate(acl: WindowsAcl, expectedSid: string): boolean {
  return isWindowsAclPrivateWithReasons(acl, expectedSid).ok;
}

function removeQuietly(path: string): void {
  try {
    unlinkSync(path);
  } catch {
    // best effort cleanup; the original failure is more useful
  }
}

async function verifyWindowsFile(
  filePath: string,
  aclOps: WindowsAclOps
): Promise<string> {
  const sid = await aclOps.getCurrentUserSid();
  const acl = await aclOps.readEffectiveAcl(filePath);
  const verified = isWindowsAclPrivateWithReasons(acl, sid);
  if (!verified.ok) {
    throw new Error(
      `Config file is not private: effective Windows ACL must be protected, owned by the current user, and allow only that user FullControl (${verified.reasons.join(", ")})`
    );
  }
  return sid;
}

function verifyPosixFile(filePath: string): void {
  const info = statSync(filePath);
  if ((info.mode & 0o077) !== 0) {
    throw new Error(
      "Config file is not private: POSIX permissions must not grant access to group or other users"
    );
  }
  if (typeof process.getuid === "function" && info.uid !== process.getuid()) {
    throw new Error("Config file is not private: it must be owned by the current user");
  }
}

export async function createProtectedFile(
  filePath: string,
  content: string,
  options: ProtectedFileOptions = {}
): Promise<void> {
  const platform = options.platform ?? process.platform;
  const target = resolve(filePath);
  mkdirSync(dirname(target), { recursive: true, mode: 0o700 });

  if (platform === "win32") {
    const aclOps = options.aclOps ?? defaultWindowsAclOps();
    // Create an empty file first: no secret is ever written before its DACL is verified.
    const fd = openSync(target, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
    closeSync(fd);
    try {
      const sid = await aclOps.getCurrentUserSid();
      await aclOps.restrictToUser(target, sid);
      const acl = await aclOps.readEffectiveAcl(target);
      const verified = isWindowsAclPrivateWithReasons(acl, sid);
      if (!verified.ok) {
        throw new Error(
          `Config file is not private: effective Windows ACL verification failed after restriction (${verified.reasons.join(", ")})`
        );
      }
      const contentFd = openSync(target, "r+");
      try {
        writeSync(contentFd, content, 0, "utf8");
        fsyncSync(contentFd);
      } finally {
        closeSync(contentFd);
      }
    } catch (error) {
      removeQuietly(target);
      throw error;
    }
    return;
  }

  const fd = openSync(target, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
  try {
    const mode = statSync(target).mode & 0o777;
    if ((mode & 0o077) !== 0) {
      throw new Error("Created config file does not have private POSIX permissions");
    }
    writeSync(fd, content, 0, "utf8");
    fsyncSync(fd);
  } catch (error) {
    try {
      closeSync(fd);
    } catch {
      // ignore close failure during cleanup
    }
    removeQuietly(target);
    throw error;
  }
  closeSync(fd);
}

export async function verifyProtectedFile(
  filePath: string,
  options: ProtectedFileOptions = {}
): Promise<void> {
  const platform = options.platform ?? process.platform;
  const target = resolve(filePath);
  if (platform === "win32") {
    await verifyWindowsFile(target, options.aclOps ?? defaultWindowsAclOps());
    return;
  }
  verifyPosixFile(target);
}

function currentUserSidSync(): string {
  const stdout = execFileSync("whoami.exe", ["/user", "/fo", "csv", "/nh"], {
    encoding: "utf8",
    timeout: 10_000,
    windowsHide: true
  });
  const match = stdout.match(/S-1-\d+(?:-\d+)+/);
  if (!match) throw new Error("Unable to determine the current Windows user SID");
  return match[0];
}

function readEffectiveAclSync(filePath: string): WindowsAcl {
  const script = [
    "$ErrorActionPreference = 'Stop'",
    "$acl = [System.IO.File]::GetAccessControl($env:ACL_PROBE_PATH)",
    "$rules = @($acl.Access | ForEach-Object { $rule = $_; $sid = $rule.IdentityReference.Value; try { $sid = $rule.IdentityReference.Translate([System.Security.Principal.SecurityIdentifier]).Value } catch {}; [pscustomobject]@{ type = $rule.AccessControlType.ToString(); sid = $sid; rights = $rule.FileSystemRights.ToString(); inherited = $rule.IsInherited } })",
    "[pscustomobject]@{ protected = $acl.AreAccessRulesProtected; ownerSid = $acl.GetOwner([System.Security.Principal.SecurityIdentifier]).Value; rules = $rules } | ConvertTo-Json -Compress -Depth 5"
  ].join("; ");
  const stdout = execFileSync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command", script],
    {
      env: windowsPowerShellEnv(filePath),
      encoding: "utf8",
      timeout: 10_000,
      windowsHide: true
    }
  );
  const parsed = JSON.parse(stdout.trim()) as {
    protected?: unknown;
    ownerSid?: unknown;
    rules?: WindowsAclRule | WindowsAclRule[] | null;
  };
  const rules =
    parsed.rules === null || parsed.rules === undefined
      ? []
      : Array.isArray(parsed.rules)
        ? parsed.rules
        : [parsed.rules];
  return {
    protected: parsed.protected === true,
    ownerSid: typeof parsed.ownerSid === "string" ? parsed.ownerSid : "",
    rules
  };
}

export function verifyProtectedFileSync(filePath: string): void {
  const target = resolve(filePath);
  if (process.platform === "win32") {
    const sid = currentUserSidSync();
    const acl = readEffectiveAclSync(target);
    const verified = isWindowsAclPrivateWithReasons(acl, sid);
    if (!verified.ok) {
      throw new Error(
        `Config file is not private: effective Windows ACL must be protected, owned by the current user, and allow only that user FullControl (${verified.reasons.join(", ")})`
      );
    }
    return;
  }
  verifyPosixFile(target);
}

export async function replaceProtectedFile(
  filePath: string,
  content: string,
  options: ProtectedFileOptions = {}
): Promise<void> {
  const target = resolve(filePath);
  await verifyProtectedFile(target, options);
  const tempPath = `${target}.tmp-${process.pid}-${Date.now()}-${Math.random()
    .toString(16)
    .slice(2)}`;
  try {
    await createProtectedFile(tempPath, content, options);
    await verifyProtectedFile(tempPath, options);
    renameSync(tempPath, target);
  } catch (error) {
    removeQuietly(tempPath);
    throw error;
  }
}

