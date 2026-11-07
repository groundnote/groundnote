import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import type { Db } from "../../src/db/connection.js";
import { closeStores, openStores, tempDir, type Stores } from "../support/db.js";

/**
 * docs/feeders.md §5.5: a new column of `rule_version` must be copied by `writeVersion` and held by
 * the trigger `rule_version_source_refresh`, or a refresh silently empties it or may change it. A merge
 * shows no conflict for that, so this test is what turns red (0009 adds `expires_on`).
 */

/** What every new version writes itself. */
const OWN_VALUE = new Set(["version", "status", "reason", "changed_by", "changed_at"]);
/** Compared by a condition of their own in the trigger, not by `NEW.x IS p.x`. */
const OWN_CONDITION: Record<string, string> = {
  valid_until: "NEW.valid_until IS NOT NULL",
  superseded_by: "NEW.superseded_by IS NOT NULL",
  speaker: "NEW.speaker IS NOT p.speaker",
};
/** The key, which the trigger selects the predecessor by. */
const KEY = "rule_id";

const open: Stores[] = [];
afterEach(() => {
  for (const stores of open.splice(0)) closeStores(stores);
});

function scope(): Db {
  const stores = openStores(tempDir());
  open.push(stores);
  stores.scopes.create("acme");
  return stores.scopes.open("acme");
}

function writtenColumns(): string[] {
  const source = readFileSync(new URL("../../src/decision/policy/source-refresh.ts", import.meta.url), "utf8");
  const insert = /INSERT INTO rule_version \(([^)]*)\)/.exec(source)?.[1];
  if (insert === undefined) throw new Error("writeVersion has no INSERT INTO rule_version");
  return insert.split(",").map((column) => column.trim());
}

function uncovered(db: Db): { notCopied: string[]; notHeld: string[] } {
  const columns = (db.prepare("SELECT name FROM pragma_table_info('rule_version')").all() as { name: string }[]).map((c) => c.name);
  const written = writtenColumns();
  const { sql } = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = 'rule_version_source_refresh'").get() as { sql: string };
  return {
    notCopied: columns.filter((column) => !written.includes(column)),
    notHeld: columns.filter((column) => {
      if (column === KEY || OWN_VALUE.has(column)) return false;
      return !sql.includes(OWN_CONDITION[column] ?? `NEW.${column} IS p.${column}`);
    }),
  };
}

describe("a refresh version and the columns of rule_version", () => {
  it("writeVersion copies every column, and the trigger holds every one it does not write", () => {
    expect(uncovered(scope())).toEqual({ notCopied: [], notHeld: [] });
  });

  it("turns red on a column nobody knows", () => {
    const db = scope();
    db.exec("ALTER TABLE rule_version ADD COLUMN later_column TEXT");
    expect(uncovered(db)).toEqual({ notCopied: ["later_column"], notHeld: ["later_column"] });
  });
});
