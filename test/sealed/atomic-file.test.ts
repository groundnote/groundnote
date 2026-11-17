import { mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { FileExists, FileLockBusy, withLock, writeAll, writeAtomically, type WritePort } from "../../src/sealed/atomic-file.js";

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

describe("writeAll (S5 of the 4i-1 review)", () => {
  it("goes on after a short write until every byte is written", () => {
    const out: number[] = [];
    const calls: number[] = [];
    const short: WritePort = (_fd, bytes, offset, length) => {
      const take = Math.min(length, 3);
      calls.push(take);
      out.push(...bytes.subarray(offset, offset + take));
      return take;
    };
    writeAll(7, '{"ä":1}\n', short);
    expect(Buffer.from(out).toString("utf8")).toBe('{"ä":1}\n');
    expect(calls).toEqual([3, 3, 3]);
  });

  it("throws where a write makes no progress, instead of returning after part of the text", () => {
    let first = true;
    const stuck: WritePort = (_fd, _bytes, _offset, length) => {
      if (!first) return 0;
      first = false;
      return length - 1;
    };
    expect(() => {
      writeAll(7, "line\n", stuck);
    }).toThrow(/made no progress after 4 of 5 bytes/);
  });

  it("zeroes its copy of the bytes after the write, also when the write throws (S6)", () => {
    const seen: Uint8Array[] = [];
    writeAll(7, "line\n", (_fd, bytes, _offset, length) => {
      seen.push(bytes);
      return length;
    });
    expect(() => {
      writeAll(7, "line\n", (_fd, bytes) => {
        seen.push(bytes);
        return 0;
      });
    }).toThrow(/made no progress/);
    expect(seen).toHaveLength(2);
    for (const bytes of seen) expect(bytes.every((byte) => byte === 0)).toBe(true);
  });
});
