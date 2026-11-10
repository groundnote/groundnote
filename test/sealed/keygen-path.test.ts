import { chmodSync, copyFileSync, mkdtempSync, realpathSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ownershipProblem, trustedSshKeygen } from "../../src/sealed/keygen-path.js";
import { IMAGE_SSH_KEYGEN } from "../../src/sealed/ssh-signature.js";
import { tempDir } from "../support/db.js";

// The configurable ssh-keygen of CLI and holders (D421, D424); the copies are of the real tool, nothing runs.

function copyIn(dir: string): string {
  const path = join(dir, "ssh-keygen");
  copyFileSync(IMAGE_SSH_KEYGEN, path);
  chmodSync(path, 0o755);
  return path;
}

describe("trustedSshKeygen", () => {
  it("takes the image path and gives back the realpath behind a symlink", () => {
    expect(trustedSshKeygen(IMAGE_SSH_KEYGEN)).toEqual({ ok: true, path: realpathSync(IMAGE_SSH_KEYGEN) });
    const link = join(tempDir("groundnote-keygen-link-"), "ssh-keygen");
    symlinkSync(IMAGE_SSH_KEYGEN, link);
    expect(trustedSshKeygen(link)).toEqual({ ok: true, path: realpathSync(IMAGE_SSH_KEYGEN) });
  });

  it("refuses a relative path, a missing file and a directory", () => {
    expect(trustedSshKeygen("ssh-keygen")).toMatchObject({ ok: false, code: "sealed-ssh-keygen-missing" });
    expect(trustedSshKeygen("/nonexistent/ssh-keygen")).toMatchObject({ ok: false, code: "sealed-ssh-keygen-missing" });
    expect(trustedSshKeygen("/usr/bin")).toMatchObject({ ok: false, code: "sealed-ssh-keygen-missing" });
  });

  it("refuses a parent directory writable by the group", () => {
    const dir = tempDir("groundnote-keygen-gw-");
    const path = copyIn(dir);
    chmodSync(dir, 0o775);
    expect(trustedSshKeygen(path)).toEqual({ ok: false, code: "sealed-ssh-keygen-untrusted", detail: `${realpathSync(dir)} is writable by group or others` });
  });

  it("refuses a file writable by the group, also behind a symlink", () => {
    const dir = tempDir("groundnote-keygen-file-");
    const path = copyIn(dir);
    chmodSync(path, 0o775);
    const link = join(tempDir("groundnote-keygen-link-"), "ssh-keygen");
    symlinkSync(path, link);
    expect(trustedSshKeygen(link)).toEqual({ ok: false, code: "sealed-ssh-keygen-untrusted", detail: `${realpathSync(path)} is writable by group or others` });
  });

  it("refuses a file under /tmp: the sticky bit is no exception", () => {
    const path = copyIn(mkdtempSync("/tmp/groundnote-keygen-"));
    const result = trustedSshKeygen(path);
    expect(result).toMatchObject({ ok: false, code: "sealed-ssh-keygen-untrusted" });
    expect(!result.ok && result.detail).toMatch(/\/tmp is writable by group or others$/);
  });

  it("an element owned by another user than root or the own one is refused", () => {
    expect(ownershipProblem({ uid: 4242, mode: 0o755 }, 501)).toBe("owned by another user");
    expect(ownershipProblem({ uid: 0, mode: 0o755 }, 501)).toBeNull();
    expect(ownershipProblem({ uid: 501, mode: 0o700 }, 501)).toBeNull();
    expect(ownershipProblem({ uid: 0, mode: 0o1777 }, 501)).toBe("writable by group or others");
  });
});
