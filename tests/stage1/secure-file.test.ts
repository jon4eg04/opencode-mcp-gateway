import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  createProtectedFile,
  isWindowsAclPrivate,
  replaceProtectedFile,
  verifyProtectedFile,
  type WindowsAcl,
  type WindowsAclOps
} from "../../src/security/secure-file.js";

const CURRENT_SID = "S-1-5-21-1111111111-2222222222-3333333333-1001";

function privateAcl(): WindowsAcl {
  return {
    protected: true,
    ownerSid: CURRENT_SID,
    rules: [{ type: "Allow", sid: CURRENT_SID, rights: "FullControl", inherited: false }]
  };
}

function fakeOps(overrides: Partial<WindowsAclOps> = {}): WindowsAclOps {
  return {
    getCurrentUserSid: async () => CURRENT_SID,
    createPrivateDirectory: async (dirPath) => {
      await mkdir(dirPath, { recursive: true });
    },
    readEffectiveDirectoryAcl: async () => privateAcl(),
    restrictToUser: async () => undefined,
    readEffectiveAcl: async () => privateAcl(),
    ...overrides
  };
}

describe("stage 1 protected config file", () => {
  it("recognizes only a protected, owner-only, non-inherited FullControl Windows DACL as private", () => {
    expect(isWindowsAclPrivate(privateAcl(), CURRENT_SID)).toBe(true);
    expect(
      isWindowsAclPrivate({ ...privateAcl(), protected: false }, CURRENT_SID)
    ).toBe(false);
    expect(
      isWindowsAclPrivate({ ...privateAcl(), ownerSid: "S-1-5-21-other" }, CURRENT_SID)
    ).toBe(false);
    expect(
      isWindowsAclPrivate(
        {
          ...privateAcl(),
          rules: [...privateAcl().rules, { type: "Allow", sid: "S-1-1-0", rights: "Read", inherited: false }]
        },
        CURRENT_SID
      )
    ).toBe(false);
    expect(
      isWindowsAclPrivate(
        {
          ...privateAcl(),
          rules: [{ type: "Allow", sid: CURRENT_SID, rights: "FullControl", inherited: true }]
        },
        CURRENT_SID
      )
    ).toBe(false);
  });

  it("removes the empty file and fails closed when Windows ACL restriction fails", async () => {
    const root = await mkdtemp(join(tmpdir(), "stage1-acl-fail-"));
    const path = join(root, "gateway.config.json");
    try {
      const ops = fakeOps({
        restrictToUser: async () => {
          throw new Error("icacls failed");
        }
      });
      await expect(
        createProtectedFile(path, '{"auth":{"token":"SENTINEL"}}', { platform: "win32", aclOps: ops })
      ).rejects.toThrow(/icacls|acl/i);
      expect(existsSync(path)).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("removes the empty file and fails closed when effective Windows ACL verification fails", async () => {
    const root = await mkdtemp(join(tmpdir(), "stage1-acl-verify-"));
    const path = join(root, "gateway.config.json");
    try {
      const ops = fakeOps({
        readEffectiveAcl: async () => ({ ...privateAcl(), protected: false })
      });
      await expect(
        createProtectedFile(path, '{"auth":{"token":"SENTINEL"}}', { platform: "win32", aclOps: ops })
      ).rejects.toThrow(/acl|private|inherit/i);
      expect(existsSync(path)).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("rejects an existing Windows config whose effective ACL is not private", async () => {
    const root = await mkdtemp(join(tmpdir(), "stage1-acl-existing-"));
    const path = join(root, "gateway.config.json");
    const ops = fakeOps({
      readEffectiveAcl: async () => ({
        protected: true,
        ownerSid: CURRENT_SID,
        rules: [
          { type: "Allow", sid: CURRENT_SID, rights: "FullControl", inherited: false },
          { type: "Allow", sid: "S-1-1-0", rights: "Read", inherited: false }
        ]
      })
    });
    try {
      await createProtectedFile(path, '{"ok":true}', { platform: "win32", aclOps: fakeOps() });
      await expect(verifyProtectedFile(path, { platform: "win32", aclOps: ops })).rejects.toThrow(
        /acl|private/i
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("keeps the old protected config intact when replacement ACL setup fails", async () => {
    const root = await mkdtemp(join(tmpdir(), "stage1-acl-replace-"));
    const path = join(root, "gateway.config.json");
    try {
      const good = fakeOps();
      await createProtectedFile(path, '{"old":true}', { platform: "win32", aclOps: good });
      const failing = fakeOps({
        restrictToUser: async () => {
          throw new Error("icacls failed during replace");
        }
      });
      await expect(
        replaceProtectedFile(path, '{"new":true}', { platform: "win32", aclOps: failing })
      ).rejects.toThrow(/icacls|acl/i);
      expect(await readFile(path, "utf8")).toBe('{"old":true}');
      const entries = await import("node:fs/promises").then((fs) => fs.readdir(root));
      expect(entries).toEqual(["gateway.config.json"]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("creates the temporary Windows directory atomically with a protected DACL and never alters the parent", async () => {
    const root = await mkdtemp(join(tmpdir(), "stage1-acl-atomic-"));
    const path = join(root, "gateway.config.json");
    try {
      const createdPaths: string[] = [];
      const aclTouchedPaths: string[] = [];
      const ops = fakeOps({
        createPrivateDirectory: async (dirPath) => {
          expect(existsSync(dirPath)).toBe(false);
          createdPaths.push(dirPath);
          await mkdir(dirPath, { recursive: true });
        },
        readEffectiveDirectoryAcl: async (dirPath) => {
          aclTouchedPaths.push(dirPath);
          return privateAcl();
        },
        restrictToUser: async (filePath) => {
          aclTouchedPaths.push(filePath);
        },
        readEffectiveAcl: async (filePath) => {
          aclTouchedPaths.push(filePath);
          return privateAcl();
        }
      });
      await createProtectedFile(path, '{"ok":true}', { platform: "win32", aclOps: ops });
      expect(createdPaths).toHaveLength(1);
      expect(aclTouchedPaths.every((touched) => touched !== root)).toBe(true);
      expect(aclTouchedPaths.every((touched) => touched.startsWith(createdPaths[0]!))).toBe(true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("creates no file before the temporary directory ACL is verified", async () => {
    const root = await mkdtemp(join(tmpdir(), "stage1-acl-dir-"));
    const path = join(root, "gateway.config.json");
    try {
      let fileExistedBeforeDirectoryVerification: boolean | undefined;
      const ops = fakeOps({
        readEffectiveDirectoryAcl: async (dirPath) => {
          fileExistedBeforeDirectoryVerification = existsSync(join(dirPath, "config.json"));
          return privateAcl();
        }
      });
      await createProtectedFile(path, '{"ok":true}', { platform: "win32", aclOps: ops });
      expect(fileExistedBeforeDirectoryVerification).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("writes content only after Windows ACL verification succeeds", async () => {
    const root = await mkdtemp(join(tmpdir(), "stage1-acl-ok-"));
    const path = join(root, "gateway.config.json");
    try {
      let observedContentAtVerify = "not-called";
      const ops = fakeOps({
        readEffectiveAcl: async (target) => {
          observedContentAtVerify = await readFile(target, "utf8");
          return privateAcl();
        }
      });
      await createProtectedFile(path, '{"auth":{"token":"SYNTHETIC"}}', {
        platform: "win32",
        aclOps: ops
      });
      expect(observedContentAtVerify).toBe("");
      expect(await readFile(path, "utf8")).toBe('{"auth":{"token":"SYNTHETIC"}}');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
