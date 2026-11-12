import { mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { FileExists, FileLockBusy, withLock, writeAtomically } from "../../src/sealed/atomic-file.js";

// The shared writer of pin store and channel key (review of 4d-1, R4), in a tmpdir of its own.
function dir(): string {
  return mkdtempSync(join(tmpdir(), "atomic-file-"));
}

describe("writeAtomically", () => {
  it("replaces a file with a 0600 one and leaves no temporary file", () => {
    const d = dir();
    writeFileSync(join(d, "a.json"), "old\n");
    writeAtomically(d, "a.json", "new\n");
    expect(readFileSync(join(d, "a.json"), "utf8")).toBe("new\n");
    expect(statSync(join(d, "a.json")).mode & 0o777).toBe(0o600);
    expect(readdirSync(d)).toEqual(["a.json"]);
  });

  it("with exclusive, keeps an existing file and throws FileExists, and writes a new one", () => {
    const d = dir();
    writeFileSync(join(d, "a.json"), "old\n");
    expect(() => {
      writeAtomically(d, "a.json", "new\n", { exclusive: true });
    }).toThrow(FileExists);
    expect(readFileSync(join(d, "a.json"), "utf8")).toBe("old\n");
    expect(readdirSync(d)).toEqual(["a.json"]);
    writeAtomically(d, "b.json", "fresh\n", { exclusive: true });
    expect(readFileSync(join(d, "b.json"), "utf8")).toBe("fresh\n");
    expect(readdirSync(d).sort()).toEqual(["a.json", "b.json"]);
  });
});

describe("withLock", () => {
  it("runs once at a time and removes its lock afterwards", () => {
    const d = dir();
    expect(withLock(d, "x", () => withLock(d, "y", () => 7))).toBe(7);
    expect(() => withLock(d, "x", () => withLock(d, "x", () => 0))).toThrow(FileLockBusy);
    expect(readdirSync(d)).toEqual([]);
  });
});
