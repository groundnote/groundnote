import { afterEach, describe, expect, it } from "vitest";
import type { Db } from "../../../src/db/connection.js";
import { keyHash, keyStatements } from "../../../src/decision/policy/statement-keys.js";
import { STATEMENT_KEY_VERSION, statementKey } from "../../../src/domain/kinds/same-statement.js";
import { DERIVED_PURGES } from "../../../src/redaction/derived.js";
import { addRule, searchScopes, SETTINGS } from "../../search/support.js";
import { closeStores, type Stores } from "../../support/db.js";
import { tombstone } from "../../support/redaction.js";

// The pair keys of scope 0075 (P-10703): what the reader keys, what a tombstone takes, and a new version of the key.

const opened: Stores[] = [];
afterEach(() => {
  for (const s of opened.splice(0)) closeStores(s);
});

function scope(): Db {
  const { stores, acme } = searchScopes();
  opened.push(stores);
  return acme;
}

const keyed = (db: Db): string[] => db.prepare("SELECT rule_id || '@' || version FROM statement_key ORDER BY rule_id, version").pluck().all() as string[];
const PURGE = DERIVED_PURGES.find((entry) => entry.name === "statement-keys");
const CTX = { lexical: SETTINGS.lexical };

describe("statement keys (scope 0075, P-10703)", () => {
  it("keys every version once, by the hash of `statementKey`", () => {
    const db = scope();
    const id = addRule(db, { status: "confirmed", statement: "Vor Bestellungen schwarzer Haken die Lieferzeit abfragen." });
    keyStatements(db, "acme");
    expect(keyed(db)).toEqual([`${id}@1`, `${id}@2`]);
    const wanted = statementKey("rule", { statement: "Vor Bestellungen schwarzer Haken die Lieferzeit abfragen.", relations: [] });
    expect(db.prepare("SELECT DISTINCT key_hash FROM statement_key").pluck().all()).toEqual([keyHash(wanted ?? "")]);
  });

  it("keys no version behind the mark whose rule or source has a tombstone", () => {
    const db = scope();
    const kept = addRule(db, { status: "proposed", statement: "Vor Bestellungen schwarzer Haken die Lieferzeit abfragen." });
    keyStatements(db, "acme");
    const erased = addRule(db, { status: "proposed", statement: "Die Lieferzeit der schwarzen Haken steht im Katalog." });
    tombstone(db, `rule/${erased}`);
    keyStatements(db, "acme");
    expect(keyed(db)).toEqual([`${kept}@1`]);
    // The mark passed the erased version, so it is never keyed later either.
    expect(db.prepare("SELECT through_rowid FROM statement_key_mark").pluck().get()).toBe(db.prepare("SELECT max(rowid) FROM rule_version").pluck().get());
    const behindSource = scope();
    addRule(behindSource, { status: "proposed", kind: "fact", statement: "Die Haken sind schwarz lackiert.", details: { subject: "acme-e0001", key: "farbe", value: "schwarz" } });
    tombstone(behindSource, "source/jamie:m1");
    keyStatements(behindSource, "acme");
    expect(keyed(behindSource)).toEqual([]);
  });

  it("a source's tombstone takes the keys of the versions citing it, whose `details` it emptied", () => {
    const db = scope();
    const id = addRule(db, { status: "proposed", kind: "fact", statement: "Die Haken sind schwarz lackiert.", details: { subject: "acme-e0001", key: "farbe", value: "schwarz" } });
    keyStatements(db, "acme");
    expect(keyed(db)).toEqual([`${id}@1`]);
    tombstone(db, "source/jamie:m1");
    expect(PURGE?.purgeSource?.(db, { id: "jamie:m1", citing: [] }, CTX)).toBe(1);
    expect(keyed(db)).toEqual([]);
  });

  it("hashes of another key version go, and the stock is keyed anew", () => {
    const db = scope();
    const id = addRule(db, { status: "proposed", statement: "Vor Bestellungen schwarzer Haken die Lieferzeit abfragen." });
    keyStatements(db, "acme");
    db.prepare("UPDATE statement_key SET key_hash = 'stale'").run();
    db.prepare("UPDATE statement_key_mark SET key_version = ?").run(STATEMENT_KEY_VERSION - 1);
    keyStatements(db, "acme");
    expect(db.prepare("SELECT key_hash FROM statement_key WHERE rule_id = ?").pluck().all(id)).not.toContain("stale");
    expect(keyed(db)).toEqual([`${id}@1`]);
    expect(db.prepare("SELECT key_version FROM statement_key_mark").pluck().get()).toBe(STATEMENT_KEY_VERSION);
  });
});
