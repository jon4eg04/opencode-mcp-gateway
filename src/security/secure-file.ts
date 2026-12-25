import { execFile, execFileSync } from "node:child_process";
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeSync
} from "node:fs";
import type { Stats } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { UserError } from "../errors.js";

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
  createPrivateDirectory: (dirPath: string, sid: string) => Promise<void>;
  readEffectiveDirectoryAcl: (dirPath: string) => Promise<WindowsAcl>;
  restrictToUser: (filePath: string, sid: string) => Promise<void>;
  readEffectiveAcl: (filePath: string) => Promise<WindowsAcl>;
};

export type ProtectedFileOptions = {
  platform?: NodeJS.Platform;
  aclOps?: WindowsAclOps;
};

function windowsPowerShellEnv(
  targetPath: string,
  extra: NodeJS.ProcessEnv = {}
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, ...extra, ACL_PROBE_PATH: targetPath };
  // GitHub's pwsh shell exports a PSModulePath that can make Windows PowerShell
  // 5.1 fail to load its modules. Let powershell.exe use its own module path.
  delete env.PSModulePath;
  return env;
}

function aclReadScript(targetKind: "file" | "directory"): string {
  const getAccess =
    targetKind === "file"
      ? "[System.IO.File]::GetAccessControl($env:ACL_PROBE_PATH)"
      : "[System.IO.Directory]::GetAccessControl($env:ACL_PROBE_PATH)";
  return [
    "$ErrorActionPreference = 'Stop'",
    `$acl = ${getAccess}`,
    "$rules = @($acl.Access | ForEach-Object { $rule = $_; $sid = $rule.IdentityReference.Value; try { $sid = $rule.IdentityReference.Translate([System.Security.Principal.SecurityIdentifier]).Value } catch {}; [pscustomobject]@{ type = $rule.AccessControlType.ToString(); sid = $sid; rights = $rule.FileSystemRights.ToString(); inherited = $rule.IsInherited } })",
    "[pscustomobject]@{ protected = $acl.AreAccessRulesProtected; ownerSid = $acl.GetOwner([System.Security.Principal.SecurityIdentifier]).Value; rules = $rules } | ConvertTo-Json -Compress -Depth 5"
  ].join("; ");
}

function parseAclJson(stdout: string): WindowsAcl {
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

function fileRestrictionScript(): string {
  return [
    "$ErrorActionPreference = 'Stop'",
    "$sid = [System.Security.Principal.SecurityIdentifier]::new($env:ACL_TARGET_SID)",
    "$acl = [System.Security.AccessControl.FileSecurity]::new()",
    "$acl.SetAccessRuleProtection($true, $false)",
    "$rule = [System.Security.AccessControl.FileSystemAccessRule]::new($sid, [System.Security.AccessControl.FileSystemRights]::FullControl, [System.Security.AccessControl.AccessControlType]::Allow)",
    "$acl.AddAccessRule($rule)",
    "$acl.SetOwner($sid)",
    "[System.IO.File]::SetAccessControl($env:ACL_PROBE_PATH, $acl)"
  ].join("; ");
}

function atomicDirectoryCreationScript(): string {
  const source = `
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
public static class GatewayNativeDirectory {
  [StructLayout(LayoutKind.Sequential)]
  public struct SECURITY_ATTRIBUTES {
    public int nLength;
    public IntPtr lpSecurityDescriptor;
    [MarshalAs(UnmanagedType.Bool)]
    public bool bInheritHandle;
  }
  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern bool ConvertStringSecurityDescriptorToSecurityDescriptor(string sddl, uint revision, out IntPtr descriptor, out uint size);
  [DllImport("kernel32.dll", EntryPoint = "CreateDirectoryW", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern bool CreateDirectory(string path, ref SECURITY_ATTRIBUTES attributes);
  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool LocalFree(IntPtr handle);
  public static void Create(string path, string sddl) {
    IntPtr descriptor;
    uint size;
    if (!ConvertStringSecurityDescriptorToSecurityDescriptor(sddl, 1, out descriptor, out size)) {
      throw new Win32Exception(Marshal.GetLastWin32Error());
    }
    try {
      SECURITY_ATTRIBUTES attributes = new SECURITY_ATTRIBUTES();
      attributes.nLength = Marshal.SizeOf(typeof(SECURITY_ATTRIBUTES));
      attributes.lpSecurityDescriptor = descriptor;
      attributes.bInheritHandle = false;
      if (!CreateDirectory(path, ref attributes)) {
        throw new Win32Exception(Marshal.GetLastWin32Error());
      }
    } finally {
      LocalFree(descriptor);
    }
  }
}`;
  return [
    "$ErrorActionPreference = 'Stop'",
    "Add-Type -TypeDefinition @'",
    source,
    "'@",
    "$sid = [System.Security.Principal.SecurityIdentifier]::new($env:ACL_TARGET_SID).Value",
    "$sddl = \"O:$sid\" + \"D:P(A;OICI;FA;;;$sid)\"",
    "[GatewayNativeDirectory]::Create($env:ACL_PROBE_PATH, $sddl)"
  ].join("\n");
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
      if (!match) throw new UserError("Unable to determine the current Windows user SID");
      return match[0];
    },
    createPrivateDirectory: async (dirPath, sid) => {
      await execFileAsync(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-Command", atomicDirectoryCreationScript()],
        {
          env: windowsPowerShellEnv(dirPath, { ACL_TARGET_SID: sid }),
          timeout: 20_000,
          windowsHide: true
        }
      );
    },
    readEffectiveDirectoryAcl: async (dirPath) => {
      const { stdout } = await execFileAsync(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-Command", aclReadScript("directory")],
        {
          env: windowsPowerShellEnv(dirPath),
          timeout: 10_000,
          windowsHide: true
        }
      );
      return parseAclJson(stdout);
    },
    restrictToUser: async (filePath, sid) => {
      await execFileAsync(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-Command", fileRestrictionScript()],
        {
          env: windowsPowerShellEnv(filePath, { ACL_TARGET_SID: sid }),
          timeout: 10_000,
          windowsHide: true
        }
      );
    },
    readEffectiveAcl: async (filePath) => {
      const { stdout } = await execFileAsync(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-Command", aclReadScript("file")],
        {
          env: windowsPowerShellEnv(filePath),
          timeout: 10_000,
          windowsHide: true
        }
      );
      return parseAclJson(stdout);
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

function isWindowsAclPrivateWithReasons(
  acl: WindowsAcl,
  expectedSid: string
): { ok: boolean; reasons: string[] } {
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

function ensureRegularNonSymlinkFile(filePath: string): Stats {
  let info: Stats;
  try {
    info = lstatSync(filePath) as Stats;
  } catch {
    throw new UserError(`Configuration file does not exist: ${filePath}`);
  }
  if (info.isSymbolicLink()) {
    throw new UserError("Config file is not private: symbolic links are not allowed");
  }
  if (!info.isFile()) {
    throw new UserError("Config file is not private: a regular file is required");
  }
  return info;
}

async function verifyWindowsFile(filePath: string, aclOps: WindowsAclOps): Promise<string> {
  ensureRegularNonSymlinkFile(filePath);
  const sid = await aclOps.getCurrentUserSid();
  const acl = await aclOps.readEffectiveAcl(filePath);
  const verified = isWindowsAclPrivateWithReasons(acl, sid);
  if (!verified.ok) {
    throw new UserError(
      `Config file is not private: effective Windows ACL must be protected, owned by the current user, and allow only that user FullControl (${verified.reasons.join(", ")})`
    );
  }
  return sid;
}

function verifyPosixFile(filePath: string): void {
  const info = ensureRegularNonSymlinkFile(filePath);
  if ((info.mode & 0o077) !== 0) {
    throw new UserError(
      "Config file is not private: POSIX permissions must not grant access to group or other users"
    );
  }
  if (typeof process.getuid === "function" && info.uid !== process.getuid()) {
    throw new UserError("Config file is not private: it must be owned by the current user");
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
    const parent = dirname(target);
    const tempDir = join(
      parent,
      `.${basename(target)}.private-${process.pid}-${Date.now()}-${Math.random()
        .toString(16)
        .slice(2)}`
    );
    try {
      const sid = await aclOps.getCurrentUserSid();
      // Creation and DACL assignment are one native operation; there is no
      // interval in which an inherited, non-private directory exists.
      await aclOps.createPrivateDirectory(tempDir, sid);
      const dirAcl = await aclOps.readEffectiveDirectoryAcl(tempDir);
      const dirVerified = isWindowsAclPrivateWithReasons(dirAcl, sid);
      if (!dirVerified.ok) {
        throw new UserError(
          `Config file is not private: temporary directory ACL verification failed (${dirVerified.reasons.join(", ")})`
        );
      }

      // Create the file only inside the already verified private directory.
      const tempFile = join(tempDir, "config.json");
      const fd = openSync(tempFile, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
      closeSync(fd);
      await aclOps.restrictToUser(tempFile, sid);
      const fileAcl = await aclOps.readEffectiveAcl(tempFile);
      const fileVerified = isWindowsAclPrivateWithReasons(fileAcl, sid);
      if (!fileVerified.ok) {
        throw new UserError(
          `Config file is not private: effective Windows ACL verification failed after restriction (${fileVerified.reasons.join(", ")})`
        );
      }

      const contentFd = openSync(tempFile, "r+");
      try {
        writeSync(contentFd, content, 0, "utf8");
        fsyncSync(contentFd);
      } finally {
        closeSync(contentFd);
      }

      // Hard-link creation is atomic and fails if the destination already exists.
      linkSync(tempFile, target);
    } catch (error) {
      if (error instanceof UserError) throw error;
      throw new UserError(
        "Config file could not be created with a verified private Windows ACL"
      );
    } finally {
      try {
        rmSync(tempDir, { recursive: true, force: true });
      } catch {
        // best effort cleanup; temp files are private and contain no more than the protected config
      }
    }
    return;
  }

  const fd = openSync(target, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
  try {
    const info = fstatSync(fd) as Stats;
    if ((info.mode & 0o077) !== 0) {
      throw new UserError("Created config file does not have private POSIX permissions");
    }
    if (typeof process.getuid === "function" && info.uid !== process.getuid()) {
      throw new UserError("Created config file is not owned by the current user");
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
    if (error instanceof UserError) throw error;
    throw new UserError("Config file could not be created with private POSIX permissions");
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
  if (!match) throw new UserError("Unable to determine the current Windows user SID");
  return match[0];
}

function readEffectiveAclSync(filePath: string, targetKind: "file" | "directory" = "file"): WindowsAcl {
  const stdout = execFileSync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command", aclReadScript(targetKind)],
    {
      env: windowsPowerShellEnv(filePath),
      encoding: "utf8",
      timeout: 10_000,
      windowsHide: true
    }
  );
  return parseAclJson(stdout);
}

export function verifyProtectedFileSync(filePath: string): void {
  const target = resolve(filePath);
  if (process.platform === "win32") {
    ensureRegularNonSymlinkFile(target);
    const sid = currentUserSidSync();
    const acl = readEffectiveAclSync(target, "file");
    const verified = isWindowsAclPrivateWithReasons(acl, sid);
    if (!verified.ok) {
      throw new UserError(
        `Config file is not private: effective Windows ACL must be protected, owned by the current user, and allow only that user FullControl (${verified.reasons.join(", ")})`
      );
    }
    return;
  }
  verifyPosixFile(target);
}

export function readProtectedFileSync(filePath: string): string {
  const target = resolve(filePath);
  const initial = ensureRegularNonSymlinkFile(target);
  const noFollow = (constants as { O_NOFOLLOW?: number }).O_NOFOLLOW ?? 0;
  let fd: number;
  try {
    fd = openSync(target, constants.O_RDONLY | noFollow);
  } catch {
    throw new UserError("Configuration file could not be opened safely");
  }
  try {
    const opened = fstatSync(fd) as Stats;
    if (!opened.isFile()) {
      throw new UserError("Config file is not private: a regular file is required");
    }
    if (
      initial.ino !== 0 &&
      opened.ino !== 0 &&
      (initial.ino !== opened.ino || initial.dev !== opened.dev)
    ) {
      throw new UserError("Configuration file changed during secure verification");
    }
    if (process.platform === "win32") {
      verifyProtectedFileSync(target);
    } else {
      verifyPosixFile(target);
    }
    const current = ensureRegularNonSymlinkFile(target);
    if (
      opened.ino !== 0 &&
      current.ino !== 0 &&
      (current.ino !== opened.ino || current.dev !== opened.dev)
    ) {
      throw new UserError("Configuration file changed during secure verification");
    }
    return readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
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
    if (error instanceof UserError) throw error;
    throw new UserError("Config file could not be replaced safely");
  }
}
