import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ApprovalConfig } from "../../src/config/approval.js";
import { parseConfig } from "../../src/config/file.js";
import { openConnection, type Db } from "../../src/db/connection.js";
import { migrate, schemaVersion } from "../../src/db/migrate.js";
import { scopeMigrations } from "../../src/db/migrations/scope/index.js";
import { decide } from "../../src/decision/decide.js";
import { classifyRow } from "../../src/decision/policy/trust-refresh.js";
import { duplicatePage, type Head } from "../../src/decision/policy/duplicate-original.js";
import { intake } from "../../src/decision/policy/intake.js";
import { standingDiscarder } from "../../src/decision/standing-discard.js";
import { ProposalRequest } from "../../src/domain/proposal-schemas.js";
import { searchSettings } from "../../src/domain/rules.js";
import { SourceRequest } from "../../src/domain/source-schemas.js";
import { storeSource } from "../../src/domain/sources.js";
import { jsonLogger } from "../../src/log.js";
import { DEFAULT_OPTIONS } from "../../src/search/lexical/options.js";
import { mailRequest } from "../domain/sources-fixtures.js";
import { NOW, tempDir } from "../support/db.js";
import { validConfig } from "../support/config.js";

// Migration 0073 (D480 S3) on a scope file that 0072 left with a standing policy and its rejection. Mail and statements
// are invented.

const SETTINGS = searchSettings(parseConfig(validConfig()));
const MAIL = "mail:<abc@example.org>";
const TRUSTED = "mx.example.org; dmarc=pass header.from=example.org";
const LINE = "Bei den schwarzen Haken bitte immer erst die Lieferzeit abfragen.";
const STATEMENT = "Vor Bestellungen schwarzer Haken die Lieferzeit abfragen.";
const MANUAL = ApprovalConfig.parse({ mode: "manual", internal_senders: ["example.org"], authserv_ids: ["mx.example.org"] });
const ANNA = { grantId: "person:1", identity: "anna@example.org", agentEmails: new Set<string>(), via: "cli" as const };
const READING = { now: NOW, search: SETTINGS, approval: MANUAL, feeders: [], log: jsonLogger(() => undefined, () => NOW) };
const KEPT = ["decision", "rule_version", "standing_discard_policy", "standing_discard_rejection", "proposal_replaced"];

let db: Db;

function filed(): string {
  const result = intake(
    db,
    ProposalRequest.parse({
      scope: "acme",
      kind: "rule",
      statement: STATEMENT,
      source: { kind: "mail", id: MAIL, quote: LINE, link: null },
      said_at: "2026-03-12T09:00:00Z",
      speaker: null,
      relations: [],
      keywords: [],
      valid_from: "2026-03-12",
      supersedes: null,
    }),
    { channel: "mcp", grantId: "service:1", rights: ["read", "propose"], publicUrl: "https://groundnote.example.org", release: undefined, agentEmails: new Set<string>(), ...READING },
  );
  if (!result.ok) throw new Error(`refused: ${result.refusal}`);
  const id = /^rule\/(.+)@1$/.exec(result.created.ref)?.[1];
  if (id === undefined) throw new Error(`unexpected ref ${result.created.ref}`);
  return id;
}

const head = (id: string): Head => db.prepare("SELECT c.*, r.seq AS seq FROM rule r JOIN current_version c ON c.rule_id = r.id WHERE r.id = ?").get(id) as Head;
const dump = (): unknown[] => KEPT.map((table) => db.prepare(`SELECT * FROM ${table}`).all());

/** A file as version 72 left it: a person's standing policy and one duplicate it rejected behind an open original. */
beforeEach(() => {
  db = openConnection(join(tempDir(), "scope.sqlite"), { mustExist: false });
  migrate(
    db,
    scopeMigrations.filter((m) => m.version <= 72),
    (v) => {
      db.prepare("INSERT INTO meta (singleton, scope, schema_version, created_at) VALUES (1, 'acme', ?, ?)").run(v, NOW.toISOString());
    },
  );
  const mail = mailRequest({ scope: "acme", text: LINE, attachments: [] });
  const stored = storeSource(db, SourceRequest.parse({ ...mail, source: { ...(mail.source as object), auth: { from: "einkauf@example.org", authentication_results: [TRUSTED] } } }), { feeder: "service:1", now: NOW });
  if (!stored.ok) throw new Error(stored.conflict);
  filed();
  const copy = filed();
  // The attestation as version 72 stored it; today's writer also fills the column of 0077.
  db.prepare("INSERT INTO standing_discard_policy (hits, attested_at, attested_by, attested_by_identity, via) VALUES ('duplicate', ?, ?, ?, 'cli')").run(NOW.toISOString(), ANNA.grantId, ANNA.identity);
  const discard = standingDiscarder({ lexical: DEFAULT_OPTIONS, approval: MANUAL, attesterActive: () => true });
  expect(discard(db, head(copy), classifyRow(db, "acme", head(copy), READING, []), duplicatePage("acme", READING), "rerun")).toEqual({ discarded: "duplicate" });
});
afterEach(() => {
  db.close();
});

describe("migration 0073 (D480 S3) on a file with 0072 data", () => {
  it("keeps the policy, the rejection and its decision, and adds both triggers, the view and the index", () => {
    expect(schemaVersion(db)).toBe(72);
    const before = dump();
    const objects = (): string[] => db.prepare("SELECT type || ':' || name FROM sqlite_master").pluck().all() as string[];
    const old = new Set(objects());
    migrate(db, scopeMigrations.filter((m) => m.version <= 74), () => {
      throw new Error("meta exists");
    });
    expect(schemaVersion(db)).toBe(74); // 0074 only replaces triggers; 0075 adds tables of its own.
    expect(dump()).toEqual(before);
    // 0072 named an index standing_discard_rejection_at already; 0073 adds a trigger of that name.
    const added = objects()
      .filter((object) => !old.has(object))
      .sort()
      .map((object) => ({ type: object.split(":")[0], name: object.split(":")[1] }));
    expect(added).toEqual([
      { type: "index", name: "proposal_replaced_by" },
      { type: "trigger", name: "decision_standing_discard_kept" },
      { type: "trigger", name: "standing_discard_rejection_at" },
      { type: "view", name: "discard_person_asked" },
    ]);
    expect(db.pragma("foreign_key_check")).toEqual([]);
    expect(db.pragma("integrity_check", { simple: true })).toBe("ok");
  });

  it("guards the old policy's next reject once migrated", () => {
    migrate(db, scopeMigrations, () => {
      throw new Error("meta exists");
    });
    const asked = filed();
    db.prepare("INSERT INTO trust_ask (rule_id, version, asked_by, asked_at, reason) VALUES (?, 1, 'person:1', ?, 'stimmt das wirklich?')").run(asked, NOW.toISOString());
    const reject = (): unknown =>
      decide(db, asked, { decision: "reject", version: 1, reason: "discard-policy:standing-1:duplicate" }, { grantId: "person:1", identity: "anna@example.org", now: NOW, lexical: DEFAULT_OPTIONS, structure: { approval: MANUAL, scope: "acme", zone: "Europe/Berlin", log: READING.log } });
    expect(reject).toThrow(/person-ask/);
  });
});
