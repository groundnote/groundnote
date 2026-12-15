import { mkdirSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openConnection, type Db } from "../../src/db/connection.js";
import { SCRATCH_PREFIX, scratchCopy, sweepScratch } from "../../src/db/scratch.js";
import { removeWorkLeftovers, workLeftovers } from "../../src/redaction/purge.js";
import { tempDir } from "../support/db.js";

// The standing dry run writes the real rerun on a copy of the scope file (D499): the copy is one consistent state of the
// live file while the live connection writes on, and nothing of it stays in the data dir.

const open: Db[] = [];
afterEach(() => {
  for (const db of open.splice(0)) db.close();
});

function liveFile(): { dataDir: string; path: string; db: Db } {
  const dataDir = tempDir();
  mkdirSync(join(dataDir, "scopes"));
  const path = join(dataDir, "scopes", "acme.sqlite");
  const db = openConnection(path, { mustExist: false });
  open.push(db);
  db.exec("CREATE TABLE pair (n INTEGER PRIMARY KEY, twin INTEGER NOT NULL)");
  const insert = db.prepare("INSERT INTO pair (n, twin) VALUES (?, ?)");
  db.transaction(() => {
    for (let n = 0; n < 20_000; n += 1) insert.run(n, n);
  })();
  return { dataDir, path, db };
}

const copies = (dataDir: string): string[] => readdirSync(dataDir).filter((name) => name.startsWith(SCRATCH_PREFIX));

describe("scratch copy of a scope file (D499)", () => {
  it("is one consistent state while the live connection writes, private, and gone after dispose", async () => {
    const { dataDir, path, db } = liveFile();
    const add = db.prepare("INSERT INTO pair (n, twin) VALUES (?, ?)");
    const bump = db.prepare("UPDATE pair SET twin = twin + 1 WHERE n = 0");
    let writes = 0;
    const state = { done: false };
    const copying = scratchCopy(path, dataDir).finally(() => {
      state.done = true;
    });
    // Each write is one transaction of two rows; a copy that took half of one would show a broken pair.
    while (!state.done) {
      db.transaction(() => {
        add.run(100_000 + writes, writes);
        bump.run();
      })();
      writes += 1;
      await new Promise((resolve) => setImmediate(resolve));
    }
    const copy = await copying;
    expect(writes).toBeGreaterThan(0);
    expect(copy.db.name).not.toBe(path);
    expect(copy.db.pragma("integrity_check", { simple: true })).toBe("ok");
    const { rows, added, twin } = copy.db.prepare("SELECT count(*) AS rows, (SELECT count(*) FROM pair WHERE n >= 100000) AS added, (SELECT twin FROM pair WHERE n = 0) AS twin FROM pair").get() as { rows: number; added: number; twin: number };
    expect(rows).toBe(20_000 + added);
    expect(twin).toBe(added);
    const [folder] = copies(dataDir);
    expect(folder).toBeDefined();
    expect(statSync(join(dataDir, folder ?? "")).mode & 0o777).toBe(0o700);
    expect(statSync(copy.db.name).mode & 0o777).toBe(0o600);
    // Writing on the copy leaves the live file as it is.
    copy.db.prepare("DELETE FROM pair").run();
    expect(db.prepare("SELECT count(*) FROM pair WHERE n < 100000").pluck().get()).toBe(20_000);
    copy.dispose();
    expect(copy.db.open).toBe(false);
    expect(copies(dataDir)).toEqual([]);
  });

  it("leaves nothing where the snapshot fails", async () => {
    const { dataDir, path } = liveFile();
    await expect(scratchCopy(path, dataDir, () => Promise.reject(new Error("snapshot failed")))).rejects.toThrow("snapshot failed");
    expect(copies(dataDir)).toEqual([]);
  });

  // A copy holds the scope's plaintext: one still there after a redaction keeps its purge `pending`, and the retry under
  // the backup lock removes it (docs/redaction.md 4.4, security review of D499).
  it("a copy left in the data dir holds a purge back and goes with the redaction's leftovers", () => {
    const dataDir = tempDir();
    mkdirSync(join(dataDir, `${SCRATCH_PREFIX}abc`));
    writeFileSync(join(dataDir, `${SCRATCH_PREFIX}abc`, "scope.sqlite"), "x");
    expect(workLeftovers(dataDir)).toEqual([`${SCRATCH_PREFIX}abc`]);
    expect(removeWorkLeftovers(dataDir)).toEqual([]);
    expect(workLeftovers(dataDir)).toEqual([]);
  });

  it("the sweep at the start removes what a killed process left, and nothing else", () => {
    const dataDir = tempDir();
    mkdirSync(join(dataDir, `${SCRATCH_PREFIX}abc`));
    writeFileSync(join(dataDir, `${SCRATCH_PREFIX}abc`, "scope.sqlite"), "x");
    writeFileSync(join(dataDir, "ops.sqlite"), "x");
    mkdirSync(join(dataDir, ".verify-abc"));
    expect(sweepScratch(dataDir)).toEqual([`${SCRATCH_PREFIX}abc`]);
    expect(readdirSync(dataDir).sort()).toEqual([".verify-abc", "ops.sqlite"]);
    expect(sweepScratch(dataDir)).toEqual([]);
  });
});
