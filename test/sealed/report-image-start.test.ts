import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { IntegrityReport } from "../../src/sealed/statements.js";
import { report } from "../support/integrity.js";

// The report's image and start path against what the image and a registry give (architecture.md §16.16): the reporter
// writes Docker's `.Path` and a `RepoDigests` entry as they are, so the schema must take what a real container shows.

const H = (char: string): string => char.repeat(64);
const DOCKERFILE = readFileSync(new URL("../../Dockerfile", import.meta.url), "utf8");

function withStart(path: string, repoDigest = `example/groundnote@sha256:${H("2")}`): boolean {
  const base = report("2026-11-19T10:00:00Z");
  return IntegrityReport.safeParse({ ...base, values: { ...base.values, image: { ...base.values.image, repo_digest: repoDigest }, start: { ...base.values.start, path } } }).success;
}

describe("the image's start path in the report", () => {
  const entrypoint = /^ENTRYPOINT\s+(\[.*\])\s*$/m.exec(DOCKERFILE)?.[1];
  const program = (JSON.parse(entrypoint ?? "[]") as string[])[0] ?? "";

  it("the Dockerfile starts the CLI by the absolute path its symlink is made at", () => {
    expect(program).toMatch(/^\//);
    expect(DOCKERFILE).toContain(`ln -s /app/dist/ops/cli.js ${program}`);
  });

  it("a report with that path passes the schema; a bare program name, as Docker shows a PATH lookup, does not", () => {
    expect(withStart(program)).toBe(true);
    expect(withStart("groundnote")).toBe(false);
  });
});

describe("the report's repo digest", () => {
  it("takes a registry with a port before the first slash, as a private registry gives it", () => {
    for (const name of ["127.0.0.1:5000/groundnote", "registry.example:443/team/groundnote", "ghcr.io/groundnote/groundnote", "example/groundnote", "groundnote"]) {
      expect(withStart("/usr/local/bin/groundnote", `${name}@sha256:${H("2")}`), name).toBe(true);
    }
  });

  it("refuses a port without a path behind it, a port after the first slash, a second colon, a port of six digits, a tag and more than 255 characters", () => {
    for (const name of ["groundnote:5000", "a/b:5000/c", "host:5000/x:tag", "host:123456/x", "host:5000:6000/x", "host/x:latest", `a${"b".repeat(255)}`]) {
      expect(withStart("/usr/local/bin/groundnote", `${name}@sha256:${H("2")}`), name).toBe(false);
    }
    expect(withStart("/usr/local/bin/groundnote", `a${"b".repeat(254)}@sha256:${H("2")}`)).toBe(true);
  });
});
