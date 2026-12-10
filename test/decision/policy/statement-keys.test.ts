import { createHash } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { ENTRY_KINDS, type EntryKind } from "../../../src/contracts/kinds.js";
import type { Db } from "../../../src/db/connection.js";
import { keyHash, keyStatements } from "../../../src/decision/policy/statement-keys.js";
import { STATEMENT_KEY_VERSION, statementKey, type StatementBody } from "../../../src/domain/kinds/same-statement.js";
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

/**
 * Fixed examples, one or more a kind, whose keys are pinned per {@link STATEMENT_KEY_VERSION} (P-10731): a change to what
 * `statementKey` or `normaliseWording` returns turns this red until the version is raised and its pin added, so the stored
 * hashes of scope 0075 are computed anew instead of missing a partner the rerun sees. A pin is never edited, only added.
 */
const KEY_EXAMPLES: readonly (readonly [EntryKind, StatementBody])[] = [
  ["rule", { statement: "  Rechnungen „über“ 500 € gibt die Geschäftsführung frei – immer!  ", relations: [{ kind: "applies_to", target: "abc" }], expires_on: "2027-01-31" }],
  ["note", { statement: "Das Lager Süd schließt im August.", relations: [], expires_on: null }],
  ["fact", { statement: "Die Firma sitzt in Köln.", relations: [], details: { subject: "e:firma", key: "sitz", value: "Köln" } }],
  ["fact", { statement: "Die Firma sitzt in Köln.", relations: [], details: { subject: "e:firma", key: null } }],
  ["trait", { statement: "Anna antwortet lieber per Mail.", relations: [], details: { person: "e:anna", key: "kanal", value: "Mail" } }],
  ["commitment", { statement: "Ben schickt das Angebot.", relations: [], details: { debtor: "e:ben", creditor: "e:anna", due: "2026-12-20", state: "open" } }],
  ["question", { statement: "Wann kommt die Lieferung?", relations: [], details: { asked_by: "e:anna", asked_of: "e:ben", state: "open" } }],
  ["event", { statement: "Begehung der Baustelle.", relations: [], details: { occurred: "2026-11-03", precision: "day", participants: ["e:ben", "e:anna"] } }],
  ["resolution", { statement: "Wir wechseln den Lieferanten.", relations: [], details: { subjects: ["e:lieferant"], decided_by: ["e:anna"], rationale: "  Preis –  zu hoch. " } }],
];

/** sha256 over the keys of {@link KEY_EXAMPLES}, one line each, per version of the key. */
const PINNED_KEYS: Readonly<Record<number, string>> = {
  1: "f998b2320a58950f2f3af21af85b406ce8c3cb6382d9a24ffc2d8f1941717382",
};

describe("statementKey pinned to STATEMENT_KEY_VERSION (P-10731)", () => {
  it("has an example for every kind, each with a key", () => {
    expect(new Set(KEY_EXAMPLES.map(([kind]) => kind))).toEqual(new Set(ENTRY_KINDS));
    expect(KEY_EXAMPLES.filter(([kind, body]) => statementKey(kind, body) === null)).toEqual([]);
  });

  it("returns the keys pinned for the current version; another output needs a raised version", () => {
    const keys = KEY_EXAMPLES.map(([kind, body]) => statementKey(kind, body)).join("\n");
    const hash = createHash("sha256").update(keys).digest("hex");
    expect(Math.max(...Object.keys(PINNED_KEYS).map(Number)), "pin the keys of a raised STATEMENT_KEY_VERSION in PINNED_KEYS").toBe(STATEMENT_KEY_VERSION);
    expect(hash, "statementKey returns other keys than the pinned ones: raise STATEMENT_KEY_VERSION and add its pin, never edit an old one").toBe(PINNED_KEYS[STATEMENT_KEY_VERSION]);
  });
});
