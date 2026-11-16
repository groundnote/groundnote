import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { tempDir } from "../support/db.js";

/** .github/scripts/release-notes.sh with an invented changelog and an invented image digest (architecture.md §16.16, b6). */

const SCRIPT = join(import.meta.dirname, "..", "..", ".github", "scripts", "release-notes.sh");
const DIGEST = `sha256:${"3".repeat(64)}`;
const CHANGELOG = ["# Changelog", "", "## [Unreleased]", "", "## [1.2.3] - 2026-11-15", "", "### Added", "", "- An invented entry.", "", "## [1.2.2] - 2026-11-01", "", "- Older.", "", "[1.2.3]: https://example.org/compare", ""].join("\n");

const NOT_ATTESTED = "not attested: the repository was private when this release was built";

function run(files: { digest?: string; attestation?: string }, version = "1.2.3"): { code: number; out: string; err: string } {
  const dir = tempDir("groundnote-release-notes-");
  const changelog = join(dir, "CHANGELOG.md");
  writeFileSync(changelog, CHANGELOG);
  const args = [SCRIPT, version, changelog];
  if (files.digest !== undefined) {
    writeFileSync(join(dir, "image-digest.txt"), files.digest);
    args.push(join(dir, "image-digest.txt"));
  }
  if (files.attestation !== undefined) {
    writeFileSync(join(dir, "attestation.txt"), files.attestation);
    args.push(join(dir, "attestation.txt"));
  }
  const result = spawnSync("bash", args, { env: { PATH: "/usr/bin:/bin" }, encoding: "utf8" });
  return { code: result.status ?? -1, out: result.stdout, err: result.stderr };
}

describe("release-notes.sh", () => {
  it("prints the dated section of the version without its heading and without a digest file no digest", () => {
    const r = run({});
    expect(r.code).toBe(0);
    expect(r.out).toBe("\n### Added\n\n- An invented entry.\n\n");
    expect(r.out).not.toContain("Image digest");
  });

  it("fails for a version without a dated section", () => {
    const r = run({}, "9.9.9");
    expect(r.code).toBe(1);
    expect(r.err).toContain("has no section '## [9.9.9] - YYYY-MM-DD'");
  });

  it("appends the image index digest from image-digest.txt (b6)", () => {
    const r = run({ digest: `${DIGEST}\n` });
    expect(r.code).toBe(0);
    expect(r.out.startsWith("\n### Added\n\n- An invented entry.\n\n")).toBe(true);
    expect(r.out).toContain(`\n### Image digest\n\nImage index digest of this release: \`${DIGEST}\`, also attached as \`image-digest.txt\`.\n`);
    expect(r.out).toContain("`groundnote sealed manifest verify --expect`");
    const bare = run({ digest: DIGEST });
    expect(bare.code).toBe(0);
    expect(bare.out).toContain(`\`${DIGEST}\``);
  });

  it("refuses a digest file that is empty, of another form or of more than one line, so no release names a wrong digest", () => {
    const second = `sha256:${"4".repeat(64)}`;
    for (const digest of ["\n", "", `${DIGEST}\n${second}`, `${DIGEST}\n\n`, `\n${DIGEST}`, `${DIGEST}\r\n`, `${DIGEST}\0`, `sha256:\0${"3".repeat(64)}`, `sha256:${"3".repeat(63)}\n`, `${DIGEST.toUpperCase()}\n`, `${DIGEST}\nsha256:${"4".repeat(64)}\n`, `image@${DIGEST}\n`]) {
      const r = run({ digest });
      expect(r.code, JSON.stringify(digest)).toBe(1);
      expect(r.out).toBe("");
      expect(r.err).toContain("holds no single line sha256:<64 hex>");
    }
  });

  it("names nothing about provenance without an attestation file, as for an attested release", () => {
    const r = run({ digest: `${DIGEST}\n` });
    expect(r.code).toBe(0);
    expect(r.out).not.toContain("Build provenance");
    expect(r.out).not.toContain("attestation.txt");
  });

  it("says visibly that a release without attestation is not attested, with the reason of attestation.txt", () => {
    const r = run({ digest: `${DIGEST}\n`, attestation: `${NOT_ATTESTED}\n` });
    expect(r.code).toBe(0);
    expect(r.out).toContain(`\`${DIGEST}\``);
    expect(r.out).toContain("\n### Build provenance\n\nThis release has no build provenance attestation;");
    expect(r.out).toContain(`\`attestation.txt\` says why: \`${NOT_ATTESTED}\`.\n`);
    expect(r.out.indexOf("### Image digest")).toBeLessThan(r.out.indexOf("### Build provenance"));
    expect(run({ digest: DIGEST, attestation: NOT_ATTESTED }).code).toBe(0);
  });

  it("takes an attestation file of exactly 256 bytes and refuses one of 257", () => {
    const line = (bytes: number) => `not attested: ${"x".repeat(bytes - "not attested: ".length - 1)}\n`;
    expect(line(256).length).toBe(256);
    expect(run({ digest: `${DIGEST}\n`, attestation: line(256) }).code).toBe(0);
    expect(run({ digest: `${DIGEST}\n`, attestation: line(257) }).code).toBe(1);
  });

  it("refuses an attestation file of another form, so no release states a wrong reason", () => {
    for (const attestation of ["", "\n", "attested\n", "not attested: \n", "not attested:    \n", "not attested:  reason after a space\n", "not attested:x\n", `${NOT_ATTESTED}\n\n`, `\n${NOT_ATTESTED}`, `${NOT_ATTESTED}\r\n`, `${NOT_ATTESTED}\0`, `${NOT_ATTESTED}\nsecond line\n`, "not attested: a `b`\n", "not attested: ümlaut\n", `not attested: ${"x".repeat(250)}\n`]) {
      const r = run({ digest: `${DIGEST}\n`, attestation });
      expect(r.code, JSON.stringify(attestation)).toBe(1);
      expect(r.out).toBe("");
      expect(r.err).toContain("holds no single line 'not attested: <reason>'");
    }
  });
});
