import { afterEach, describe, expect, it } from "vitest";
import { KindsConfig } from "../../../src/config/memory/kinds.js";
import type { FakeEntryFacts } from "../../../src/contracts/fakes/index.js";
import type { RenderableEntry } from "../../../src/contracts/ports.js";
import type { Db } from "../../../src/db/connection.js";
import { KindsEntryReadPort } from "../../../src/domain/kinds/read-port.js";
import { KindsEntryStatePort } from "../../../src/domain/kinds/state-port.js";
import { Redacted } from "../../../src/domain/schemas.js";
import { entryReadPortContract, type EntryReadSubject } from "../../fixtures/contracts/conformance.js";
import { insert, jamieSource, ruleRow, version, type Stores } from "../../support/db.js";
import { tombstone } from "../../support/redaction.js";
import { closeAll, kindsScope, SETTINGS } from "./fixture.js";

const opened: Stores[] = [];
afterEach(() => {
  closeAll(opened);
});

const SOURCE = "mail:<m1@example.org>";
const NOW = new Date("2026-03-20T12:00:00.000Z");
const ACME = "entity/acme-e0100";

function addSource(db: Db): void {
  insert(db, "source", jamieSource({ id: SOURCE, kind: "mail", title: "Preisliste", excerpt: "Bernd schickt die Preisliste bis Freitag an den Einkauf." }));
}

interface Seed {
  seq: number;
  scope?: string;
  kind: string;
  said_at?: string;
  details?: object | null;
  proposed?: boolean;
  confirmedAt?: string;
}

/** Version 1 proposed and, unless `proposed`, version 2 confirmed by a person, as the decision path leaves them. */
function seedEntry(db: Db, seed: Seed): string {
  const scope = seed.scope ?? "acme";
  const id = `${scope}-${String(seed.seq).padStart(4, "0")}`;
  const confirmedAt = seed.confirmedAt ?? "2026-03-18T11:00:00Z";
  insert(db, "rule", ruleRow(seed.seq, scope));
  const base = {
    rule_id: id,
    kind: seed.kind,
    statement: "Bernd schickt die Preisliste an den Einkauf.",
    source_id: SOURCE,
    quote: "Bernd schickt die Preisliste bis Freitag an den Einkauf.",
    timestamp_s: null,
    relations: "[]",
    said_at: seed.said_at ?? "2026-03-12T09:00:00.000Z",
    details: seed.details === undefined || seed.details === null ? null : JSON.stringify(seed.details),
  };
  insert(db, "rule_version", version(base));
  if (seed.proposed === true) return id;
  insert(db, "rule_version", version({ ...base, version: 2, status: "confirmed", reason: "confirmed", changed_at: confirmedAt }));
  insert(db, "decision", { rule_id: id, version: 1, kind: "confirm", origin: "grant", decided_by: "person:1", decided_by_identity: "anna@example.org", decided_at: confirmedAt, reason: null, new_version: 2 });
  return id;
}

let linkSeq = 0;
function link(db: Db, from: string, type: string, to: string, proposed = false): void {
  linkSeq += 1;
  insert(db, "link", {
    follows_proposal: 0,
    seq: linkSeq,
    id: `${String(db.prepare("SELECT scope FROM meta").pluck().get())}-l${String(linkSeq).padStart(4, "0")}`,
    from_ref: from,
    to_ref: to,
    type,
    origin: proposed ? "proposed" : "human",
    confidence: proposed ? 0.9 : null,
    reason: "set up",
    evidence: null,
    valid_from: "2026-03-18T12:00:00Z",
    valid_to: null,
    created_at: "2026-03-18T12:00:00Z",
    created_by: "person:1",
  });
}

function detailsFor(entry: RenderableEntry, facts: FakeEntryFacts): object | null {
  if (entry.line.kind === "commitment") {
    return { debtor: ACME, creditor: null, due: "none", due_basis: "stated", state: facts.state ?? "open", handoff: facts.handedOff === true ? { system: "clickup", ref: "task-1" } : null };
  }
  if (entry.line.kind === "question") return { asked_by: null, asked_of: null, state: facts.state ?? "open", answered_by: null };
  return null;
}

function readPort(db: Db | ((scope: string) => Db)): KindsEntryReadPort {
  const open = typeof db === "function" ? db : () => db;
  return new KindsEntryReadPort({ open, now: () => NOW, kinds: KindsConfig.parse({}), recheckAfterDays: 180 });
}

/** The suite's entries stored the way the writers store them: entities as confirmed links, corroboration as links. */
function subject(): EntryReadSubject {
  const acme = kindsScope(opened);
  const stores = opened.at(-1);
  if (stores === undefined) throw new Error("no stores");
  stores.scopes.create("beta");
  const beta = stores.scopes.open("beta");
  addSource(acme);
  addSource(beta);
  const dbs: Record<string, Db> = { acme, beta };
  const dbOf = (scope: string): Db => {
    const db = dbs[scope];
    if (db === undefined) throw new Error(`no scope ${scope}`);
    return db;
  };
  const port = readPort(dbOf);
  return {
    list: (filter) => port.list(filter),
    get: (scope, ref) => port.get(scope, ref),
    add: (scope, entry, facts = {}) => {
      const db = dbOf(scope);
      const seq = Number(/-(\d+)@/.exec(entry.line.ref)?.[1]);
      const id = seedEntry(db, { seq, scope, kind: entry.line.kind, said_at: entry.line.said_at, details: detailsFor(entry, facts), proposed: entry.line.origin === "proposed" });
      for (const entity of facts.entities ?? []) link(db, `rule/${id}`, "concerns", entity);
      // Corroborating entries would show in the suite's lists, so each further source says it itself.
      for (let n = 0; n < entry.line.corroborated_by; n += 1) {
        const other = `mail:<c${String(seq)}-${String(n)}@example.org>`;
        insert(db, "source", jamieSource({ id: other, kind: "mail", title: "Preisliste", excerpt: "Die Preisliste geht an den Einkauf." }));
        link(db, `source/${other}`, "corroborates", `rule/${id}`);
      }
    },
    redact: (scope, ref, shape) => {
      const db = dbOf(scope);
      insert(db, "redaction", {
        seq: 1,
        id: `${scope}-t0001`,
        target: ref.replace(/@\d+$/, ""),
        category: shape.redacted.category,
        decided_by: "person:1",
        decided_by_identity: "anna@example.org",
        redacted_at: shape.redacted.at,
      });
    },
  };
}

entryReadPortContract(subject);

function scope(): Db {
  const db = kindsScope(opened);
  addSource(db);
  linkSeq = 0;
  return db;
}

const commitment = (debtor: string, state = "open") => ({ debtor, creditor: null, due: "none", due_basis: "stated", state, handoff: null });

describe("KindsEntryReadPort on the real tables", () => {
  it("finds an entry on a descendant and names the path below the entity", async () => {
    const db = scope();
    insert(db, "entity", { seq: 101, id: "acme-e0101", scope: "acme", created_at: "2026-03-12T09:00:00Z", created_by: "human" });
    insert(db, "entity_version", {
      id: "acme-e0101", version: 1, type: "project", name: "Projekt Haken", aliases: "[]", parent_id: "acme-e0100", status: "unconfirmed", valid_from: "2026-03-12",
      valid_to: null, evidence: null, change: "create", channel: "api", changed_by: "person:1", changed_at: "2026-03-12T09:00:00Z", reason: "set up",
    });
    insert(db, "entity_closure", { ancestor_id: "acme-e0101", descendant_id: "acme-e0101", depth: 0 });
    insert(db, "entity_closure", { ancestor_id: "acme-e0100", descendant_id: "acme-e0101", depth: 1 });
    seedEntry(db, { seq: 1, kind: "commitment", details: commitment("entity/acme-e0101") });
    seedEntry(db, { seq: 2, kind: "commitment", details: commitment(ACME) });
    seedEntry(db, { seq: 3, kind: "note" });
    link(db, "rule/acme-0003", "concerns", "entity/acme-e0101");
    const lines = (await readPort(db).list({ scope: "acme", entity: ACME, includeProposed: false, limit: 10 })).map((e) => [e.line.ref, e.line.via]);
    expect(lines).toEqual([["rule/acme-0001@2", ["Projekt Haken"]], ["rule/acme-0002@2", null], ["rule/acme-0003@2", ["Projekt Haken"]]]);
  });

  it("shows the current version after a state change and filters on its state", async () => {
    const db = scope();
    seedEntry(db, { seq: 1, kind: "commitment", details: commitment(ACME) });
    const state = new KindsEntryStatePort({ open: () => db, now: () => NOW, lexical: SETTINGS.lexical });
    await state.setCommitmentState("acme", "rule/acme-0001", "done", { by: "person", grant: "person:1" });
    const port = readPort(db);
    const [done] = await port.list({ scope: "acme", states: ["done"], includeProposed: false, limit: 10 });
    expect(done?.line).toMatchObject({ ref: "rule/acme-0001@3", origin: "person-confirmed", source_kind: "mail" });
    expect(done?.details).toMatchObject({ state: "done" });
    expect(await port.list({ scope: "acme", states: ["open"], includeProposed: false, limit: 10 })).toEqual([]);
    expect(((await port.get("acme", "rule/acme-0001@2")) as RenderableEntry).details).toMatchObject({ state: "open" });
  });

  it("counts only confirmed corroboration and asks for a recheck by kind, never for an event", async () => {
    const db = scope();
    seedEntry(db, { seq: 1, kind: "commitment", details: commitment(ACME), confirmedAt: "2026-01-01T09:00:00Z" });
    seedEntry(db, { seq: 2, kind: "event", details: { occurred: "2026-01-01", precision: "day", participants: [] }, confirmedAt: "2026-01-01T09:00:00Z" });
    seedEntry(db, { seq: 3, kind: "note", confirmedAt: "2026-01-01T09:00:00Z" });
    link(db, "rule/acme-0003", "corroborates", "rule/acme-0001");
    link(db, "rule/acme-0002", "corroborates", "rule/acme-0001", true);
    const byRef = new Map((await readPort(db).list({ scope: "acme", includeProposed: false, limit: 10 })).map((e) => [e.line.ref, e.line]));
    expect(byRef.get("rule/acme-0001@2")).toMatchObject({ corroborated_by: 1, recheck: false });
    expect(byRef.get("rule/acme-0002@2")).toMatchObject({ recheck: false });
    expect(byRef.get("rule/acme-0003@2")).toMatchObject({ recheck: false, corroborated_by: 0 });
    const later = new KindsEntryReadPort({ open: () => db, now: () => new Date("2026-06-01T00:00:00Z"), kinds: KindsConfig.parse({}), recheckAfterDays: 180 });
    const lines = new Map((await later.list({ scope: "acme", includeProposed: false, limit: 10 })).map((e) => [e.line.ref, e.line.recheck]));
    expect(lines).toEqual(new Map([["rule/acme-0001@2", true], ["rule/acme-0002@2", false], ["rule/acme-0003@2", true]]));
  });

  it("leaves a redacted entry out of lists and answers its tombstone", async () => {
    const db = scope();
    seedEntry(db, { seq: 1, kind: "note" });
    seedEntry(db, { seq: 2, kind: "note" });
    tombstone(db, "rule/acme-0001");
    const port = readPort(db);
    expect((await port.list({ scope: "acme", includeProposed: true, limit: 10 })).map((e) => e.line.ref)).toEqual(["rule/acme-0002@2"]);
    expect(Redacted.parse(await port.get("acme", "rule/acme-0001@2"))).toEqual({ ref: "rule/acme-0001", redacted: { at: "2026-11-06T12:00:00Z", category: "erasure-request" } });
  });

  it("answers the tombstone of the source for details a source redaction emptied, and keeps the entry", async () => {
    const db = scope();
    seedEntry(db, { seq: 1, kind: "commitment", details: { debtor: ACME, creditor: null, due: "none", due_basis: "stated", state: "open", handoff: null } });
    tombstone(db, `source/${SOURCE}`);
    const entry = await readPort(db).get("acme", "rule/acme-0001@2");
    expect(entry).toMatchObject({ line: { ref: "rule/acme-0001@2" }, details: { ref: `source/${SOURCE}`, redacted: { category: "erasure-request" } } });
  });

  it("reads `from` and `to` as whole UTC days of said_at", async () => {
    const db = scope();
    seedEntry(db, { seq: 1, kind: "note", said_at: "2026-03-13T23:59:59.999Z" });
    seedEntry(db, { seq: 2, kind: "note", said_at: "2026-03-14T00:00:00.000Z" });
    const refs = (await readPort(db).list({ scope: "acme", to: "2026-03-13", includeProposed: false, limit: 10 })).map((e) => e.line.ref);
    expect(refs).toEqual(["rule/acme-0001@2"]);
  });
});
