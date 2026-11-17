import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { tempDir } from "../support/db.js";

/** .github/scripts/check-image-licenses.sh with invented SBOMs (docs/release-checklist.md, section 4). */

const SCRIPT = join(import.meta.dirname, "..", "..", ".github", "scripts", "check-image-licenses.sh");

interface Pkg {
  name: string;
  licenseDeclared?: string;
}

function run(packages: Pkg[], options: { texts?: string[]; plain?: boolean } = {}): { code: number; out: string; err: string } {
  const dir = tempDir("groundnote-image-licenses-");
  const licenses = join(dir, "licenses");
  mkdirSync(licenses);
  for (const text of options.texts ?? []) writeFileSync(join(licenses, text), "invented license text\n");
  const spdx = { spdxVersion: "SPDX-2.3", packages };
  const sbom = join(dir, "sbom.spdx.json");
  writeFileSync(sbom, JSON.stringify(options.plain === true ? spdx : { _type: "https://in-toto.io/Statement/v0.1", predicate: spdx }));
  const result = spawnSync("bash", [SCRIPT, sbom, licenses], { env: { PATH: process.env.PATH ?? "/usr/bin:/bin" }, encoding: "utf8" });
  return { code: result.status ?? -1, out: result.stdout, err: result.stderr };
}

describe("check-image-licenses.sh", () => {
  it("passes permissive licenses and a copyleft one whose text is there, and counts packages without a license", () => {
    const r = run(
      [{ name: "a", licenseDeclared: "MIT" }, { name: "b", licenseDeclared: "(MPL-2.0 AND MIT)" }, { name: "c", licenseDeclared: "GPL-2.0-only" }, { name: "d", licenseDeclared: "NOASSERTION" }, { name: "e" }],
      { texts: ["MPL-2.0.txt", "GPL-2.0-only.txt"] },
    );
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    expect(r.out).toContain("packages: 5, without a declared license: 2");
  });

  it("names the text a copyleft license needs when it is missing", () => {
    const r = run([{ name: "busybox", licenseDeclared: "GPL-2.0-only" }, { name: "readline", licenseDeclared: "GPL-3.0-or-later" }], { texts: ["GPL-2.0-only.txt"] });
    expect(r.code).toBe(1);
    expect(r.err).toContain("readline: GPL-3.0-or-later needs");
    expect(r.err).toContain("GPL-3.0-or-later.txt");
    expect(r.err).not.toContain("busybox");
  });

  it("refuses a license that is not accepted, also as one part of AND", () => {
    const alone = run([{ name: "x", licenseDeclared: "SSPL-1.0" }]);
    expect(alone.code).toBe(1);
    expect(alone.err).toContain("x: SSPL-1.0 is not an accepted license");
    const joined = run([{ name: "y", licenseDeclared: "(MIT AND SSPL-1.0)" }]);
    expect(joined.code).toBe(1);
    expect(joined.err).toContain("y: SSPL-1.0 is not an accepted license");
  });

  it("takes an expression of alternatives when one of them is accepted", () => {
    expect(run([{ name: "z", licenseDeclared: "(MIT OR EUPL-1.1+)" }]).code).toBe(0);
    const none = run([{ name: "w", licenseDeclared: "(SSPL-1.0 OR BUSL-1.1)" }]);
    expect(none.code).toBe(1);
    expect(none.err).toContain("w: SSPL-1.0 is not an accepted license");
  });

  it("refuses DirectML, the Windows build of onnxruntime-node", () => {
    const r = run([{ name: "DirectML Library", licenseDeclared: "NOASSERTION" }]);
    expect(r.code).toBe(1);
    expect(r.err).toContain("DirectML in the image");
  });

  it("reads plain SPDX as well as BuildKit's in-toto statement, and refuses an SBOM without packages", () => {
    expect(run([{ name: "a", licenseDeclared: "Apache-2.0" }], { plain: true }).code).toBe(0);
    const empty = run([]);
    expect(empty.code).toBe(1);
    expect(empty.err).toContain("no packages");
  });
});
