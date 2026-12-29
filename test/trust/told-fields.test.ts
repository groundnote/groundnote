import { afterEach, describe, expect, it } from "vitest";
import { DETAILS, ENTRY_KINDS } from "../../src/contracts/kinds.js";
import type { Db } from "../../src/db/connection.js";
import { Relation } from "../../src/domain/schemas.js";
import { AsksOut } from "../../src/http/routes/asks.js";
import { DETAIL_FATES, RELATION_FATES, SEGMENT_FATES, SOURCE_FATES, VERSION_FATES, type Fate, type Told } from "../../src/trust/told-fields.js";
import { seedEntity } from "../graph/support.js";
import { adoptIt, askRow, asksApp, closeAsks, idOf, personDecides, propose } from "../http/asks-fixture.js";
import { insert } from "../support/db.js";
import type { Row } from "../support/redaction.js";

// The list of what becomes of each field a yes confirms (`src/trust/told-fields.ts`, architecture.md §17.6a, G13): complete
// against the database, and each entry against what a front end then gets. Invented data only.

afterEach(closeAsks);

const columns = (db: Db, table: string): string[] => (db.pragma(`table_xinfo(${table})`) as { name: string }[]).map((c) => c.name).sort();
const named = (fates: Readonly<Record<string, Told>>): string[] => Object.keys(fates).sort();

describe("G13: no field without an entry", () => {
  it("every column of a version, of a source and of its segments", async () => {
    const { db } = await asksApp();
    expect(named(VERSION_FATES)).toEqual(columns(db, "rule_version"));
    expect(named(SOURCE_FATES)).toEqual(columns(db, "current_source"));
    expect(named(SEGMENT_FATES)).toEqual(columns(db, "current_source_segment"));
  });

  it("every field of a relation and of the details of each kind", () => {
    expect(named(RELATION_FATES)).toEqual(Object.keys(Relation.shape).sort());
    for (const kind of ENTRY_KINDS) {
      const details = DETAILS[kind];
      expect(named(DETAIL_FATES[kind]), kind).toEqual("shape" in details ? Object.keys(details.shape).sort() : []);
    }
  });

  it("one without an entry does not compile", () => {
    const { reading, ...version } = VERSION_FATES;
    const { ref, ...relation } = RELATION_FATES;
    const { due, ...commitment } = DETAIL_FATES.commitment;
    // @ts-expect-error a column without an entry
    const noReading: typeof VERSION_FATES = version;
    // @ts-expect-error a field of a relation without an entry
    const noRef: typeof RELATION_FATES = relation;
    // @ts-expect-error a field of a kind without an entry
    const noDue: typeof DETAIL_FATES = { ...DETAIL_FATES, commitment };
    expect([reading, ref, due, noReading, noRef, noDue].every((entry) => typeof entry === "object")).toBe(true);
  });
});

const QUOTE = "bei den schwarzen Haken müssen wir immer erst die Lieferzeit abfragen";
const IBAN = "DE89 3704 0044 0532 0130 00";

type Setup = (db: Db) => Row;
/** The same statement twice, told apart by one field; `after` changes the second once it is filed. */
interface Pair {
  base: Setup;
  other: Setup;
  after?: (db: Db) => void;
}

const who = (db: Db, name: string): string => {
  const known = db.prepare("SELECT id FROM entity_current WHERE name = ?").pluck().get(name) as string | undefined;
  return `entity/${known ?? seedEntity(db, { name, type: "person" })}`;
};
const rule: Setup = () => ({});
const version = (fields: Row, base: Setup = rule): Pair => ({ base, other: (db) => ({ ...base(db), ...fields }) });
const relation = (fields: (db: Db) => Record<string, unknown>): Pair => {
  const of = (more: Record<string, unknown>): Row => ({ relations: JSON.stringify([{ kind: "customer", name: "Nord", ref: null, ...more }]) });
  return { base: () => of({}), other: (db) => of(fields(db)) };
};

const DETAIL_BASE = {
  fact: (db: Db) => ({ subject: who(db, "Bo Beispiel"), key: null, value: null }),
  trait: (db: Db) => ({ person: who(db, "Bo Beispiel"), key: null, value: null, self_stated: true }),
  commitment: (db: Db) => ({ debtor: who(db, "Bo Beispiel"), creditor: null, due: "2027-01-04", due_basis: "stated", state: "open", handoff: null }),
  question: () => ({ asked_by: null, asked_of: null, state: "open", answered_by: null }),
  event: () => ({ occurred: "2026-05-02", precision: "day", participants: [] }),
} as const;
const detail = (kind: keyof typeof DETAIL_BASE, fields: (db: Db) => Record<string, unknown>): Pair => {
  const of = (db: Db, more: Record<string, unknown>): Row => ({ kind, details: JSON.stringify({ ...DETAIL_BASE[kind](db), ...more }) });
  return { base: (db) => of(db, {}), other: (db) => of(db, fields(db)) };
};

const MAIL: Row = {
  id: "mail:<one@example.org>", kind: "mail", title: "Lieferzeit", occurred_at: "2026-03-12T09:00:00Z", sender: "bo@example.org", thread: null, link: "https://example.org/m1",
  excerpt: `Guten Tag,\n${QUOTE}`, fulltext_sha256: "b".repeat(64), fetched_at: "2026-03-12T10:00:00Z", feeder: "service:1",
};
const source = (fields: Row): Pair => {
  const of = (more: Row): Setup => (db) => {
    const row = { ...MAIL, ...more };
    insert(db, "source", row);
    return { source_id: row.id ?? null, timestamp_s: row.kind === "jamie" ? 120 : null };
  };
  return { base: of({}), other: of(fields) };
};
/** A chat day over midnight in Berlin (23:00 UTC), quoted in its second segment. */
const segment = (fields: Row, versionFields: Row = {}): Pair => {
  const of = (more: Row): Setup => (db) => {
    insert(db, "source", { ...MAIL, id: "chat:one:1", kind: "chat", thread: null, excerpt: null, occurred_at: "2026-03-12T20:00:00Z" });
    insert(db, "source_segment", { source_id: "chat:one:1", n: 1, start_s: 0, speaker: "Eva Muster", text: "Guten Abend zusammen." });
    insert(db, "source_segment", { source_id: "chat:one:1", n: 2, start_s: 3600, speaker: "Eva Muster", text: QUOTE, ...more });
    return { source_id: "chat:one:1", timestamp_s: null, said_at: "2026-03-12T21:00:00Z", ...versionFields };
  };
  return { base: of({}), other: of(fields) };
};
const reading = (context: string): string =>
  JSON.stringify({ context: { value: context, origin: "extractor" }, questions: { value: [{ lang: "de", text: "Wie lange dauert es?" }], origin: "extractor" }, applies_when: { value: "Bei jeder Bestellung", origin: "extractor" } });

/** One pair for each entry; the text says why a field has none. */
const PAIRS: Readonly<Record<string, Pair | string>> = {
  "version.rule_id": "in `ref`: asks.test.ts, every case",
  "version.version": "in `ref`: asks.test.ts, version-outdated",
  "version.kind": version({ kind: "note" }),
  "version.statement": version({ statement: "Wir melden uns morgen dazu." }),
  "version.source_id": { base: source({}).base, other: source({ id: "mail:<two@example.org>" }).other },
  "version.quote": version({ quote: "bei den weißen Haken müssen wir immer erst die Lieferzeit abfragen" }),
  "version.timestamp_s": version({ timestamp_s: 60 }),
  "version.source_link": version({ source_link: "https://example.net/other" }),
  "version.said_at": version({ said_at: "2026-03-12T10:02:00Z" }),
  "version.speaker": version({ speaker: "Eva Muster" }),
  "version.relations": version({ relations: '[{"kind":"customer","name":"Nord","ref":null}]' }),
  "version.keywords": version({ keywords: '["lieferzeit","schwarz"]' }),
  "version.valid_from": version({ valid_from: "2026-04-01" }),
  "version.valid_until": "the database allows one only on a superseded statement: asks-confirms.test.ts reads it directly",
  "version.expires_on": version({ expires_on: "2026-12-31" }),
  "version.supersedes": {
    base: rule,
    other: (db) => {
      propose(db, 2);
      personDecides(db, 2, "confirm");
      return { supersedes: idOf(2) };
    },
  },
  "version.superseded_by": "the database allows one only on a superseded statement, which is not on the list: asks.test.ts, superseded",
  "version.status": { base: rule, other: rule, after: (db) => { adoptIt(db, 1); } },
  "version.details": detail("commitment", () => ({ due: "2027-02-01" })),
  "version.reading": version({ reading: reading("Bestellungen von Haken") }),
  "version.reason": version({ reason: "proposed otherwise" }),
  "version.changed_by": version({ changed_by: "person:7" }),
  "version.changed_at": version({ changed_at: "2026-03-13T10:00:00Z" }),
  "relation.kind": relation(() => ({ kind: "supplier" })),
  "relation.name": relation(() => ({ name: "Süd" })),
  "relation.ref": relation((db) => ({ ref: who(db, "Bo Beispiel") })),
  "fact.subject": detail("fact", (db) => ({ subject: who(db, "Eva Muster") })),
  "fact.key": detail("fact", () => ({ key: "headcount", value: "12" })),
  "fact.value": detail("fact", () => ({ key: "headcount", value: "13" })),
  "trait.person": detail("trait", (db) => ({ person: who(db, "Eva Muster") })),
  "trait.key": detail("trait", () => ({ key: "contact.channel", value: "Telefon" })),
  "trait.value": detail("trait", () => ({ key: "contact.channel", value: "Post" })),
  "trait.self_stated": detail("trait", () => ({ self_stated: false })),
  ...Object.fromEntries(Object.keys(DETAIL_FATES.resolution).map((field) => [`resolution.${field}`, "the kind as a whole: `version.kind` below"])),
  "commitment.debtor": detail("commitment", (db) => ({ debtor: who(db, "Eva Muster") })),
  "commitment.creditor": detail("commitment", (db) => ({ creditor: who(db, "Eva Muster") })),
  "commitment.due": detail("commitment", () => ({ due: "none" })),
  "commitment.due_basis": detail("commitment", () => ({ due_basis: "derived" })),
  "commitment.state": detail("commitment", () => ({ state: "dropped" })),
  "commitment.handoff": detail("commitment", () => ({ handoff: { system: "tasks", ref: "7" } })),
  "question.asked_by": detail("question", (db) => ({ asked_by: who(db, "Eva Muster") })),
  "question.asked_of": detail("question", (db) => ({ asked_of: who(db, "Eva Muster") })),
  "question.state": detail("question", () => ({ state: "dropped" })),
  "question.answered_by": detail("question", () => ({ state: "answered", answered_by: "rule/acme-0002" })),
  "event.occurred": detail("event", () => ({ occurred: "2026-05-03" })),
  "event.precision": detail("event", () => ({ occurred: "2026-05", precision: "month" })),
  "event.participants": detail("event", (db) => ({ participants: [who(db, "Eva Muster")] })),
  "source.id": source({ id: "mail:<two@example.org>" }),
  "source.version": {
    base: source({}).base,
    other: (db) => {
      const fields = source({}).base(db);
      db.prepare(
        `INSERT INTO source_version (source_id, version, title, occurred_at, sender, link, excerpt, fulltext_sha256, changes, fetched_at, feeder)
         SELECT id, 2, title, occurred_at, sender, link, excerpt, fulltext_sha256, '["text"]', fetched_at, feeder FROM source WHERE id = ?`,
      ).run(MAIL.id);
      return fields;
    },
  },
  "source.kind": source({ id: "jamie:one", kind: "jamie", excerpt: null }),
  "source.title": source({ title: "Anderes" }),
  "source.occurred_at": source({ occurred_at: "2019-03-12T09:00:00Z" }),
  "source.sender": source({ sender: "eva@example.org" }),
  "source.thread": source({ thread: "mail:<root@example.org>" }),
  "source.link": source({ link: "https://example.org/m2" }),
  "source.excerpt": source({ excerpt: `Hallo,\n${QUOTE}` }),
  "source.fulltext_sha256": source({ fulltext_sha256: "c".repeat(64) }),
  "source.fetched_at": source({ fetched_at: "2026-03-13T10:00:00Z" }),
  "source.feeder": source({ feeder: "person:3" }),
  "segment.source_id": "`source.id`",
  "segment.n": "the order of the segments, which has no other form",
  "segment.start_s": segment({ start_s: 18_000 }),
  "segment.speaker": segment({ speaker: "Bo Beispiel" }, { speaker: "Eva Muster" }),
  "segment.text": segment({ text: `Also ${QUOTE}` }),
  "segment.heading_path": "only a page has headings: they stand in no answer about a statement",
};

/** What sends a shown or unseen field to the approval page after all, for each entry that says so. */
const PAGE_PAIRS: Readonly<Record<string, Pair>> = {
  "version.kind": {
    base: rule,
    other: (db) => {
      const bo = who(db, "Bo Beispiel");
      return { kind: "resolution", details: JSON.stringify({ subjects: [bo], decided_by: [bo], rationale_state: "not-stated", rationale: null, rationale_quote: null, alternatives: [] }) };
    },
  },
  "version.said_at": version({ said_at: "2026-04-12T09:02:00Z", valid_from: "2026-04-12" }),
  "version.speaker": segment({ speaker: "Bo Beispiel" }, { speaker: "Eva Muster" }),
  "version.relations": version({ relations: '[{"kind":"customer","name":"Nord","ref":"K-4711"}]' }),
  "version.keywords": version({ keywords: JSON.stringify(["lieferzeit", IBAN]) }),
  "version.details": detail("commitment", () => ({ state: "done" })),
  "version.reading": version({ reading: reading(`Geld an ${IBAN}`) }),
  "relation.name": relation(() => ({ name: "–––" })),
  "relation.ref": relation(() => ({ ref: "K-4711" })),
  "event.participants": detail("event", (db) => ({ participants: ["Bo", "Eva", "Ina", "Jan", "Kai", "Lea"].map((name) => who(db, `${name} Beispiel`)) })),
};

const ENTRIES: Readonly<Record<string, Told>> = Object.fromEntries(
  Object.entries({ version: VERSION_FATES, relation: RELATION_FATES, ...DETAIL_FATES, source: SOURCE_FATES, segment: SEGMENT_FATES }).flatMap(([group, fates]) =>
    Object.entries(fates as Readonly<Record<string, Told>>).map(([field, told]) => [`${group}.${field}`, told] as const),
  ),
);

/** The item of statement 1 without its `ref`, which names the version. */
async function itemWith(setup: Setup, after?: (db: Db) => void): Promise<{ decidable: boolean; shown: string }> {
  const t = await asksApp();
  const fields = setup(t.db);
  propose(t.db, 1, { auto: after !== undefined, fields: { statement: "Wir melden uns zum Angebot.", relations: "[]", ...fields } });
  after?.(t.db);
  askRow(t.db, 1);
  const [item] = AsksOut.parse((await t.list()).body).items;
  if (item === undefined) throw new Error("no ask on the list");
  return { decidable: item.decidable, shown: JSON.stringify({ ...item, ref: "" }) };
}

async function fateOf({ base, other, after }: Pair): Promise<Fate> {
  const before = await itemWith(base);
  expect(before.decidable, "the statement it is compared with").toBe(true);
  const then = await itemWith(other, after);
  if (!then.decidable) return "page";
  return then.shown === before.shown ? "unseen" : "shown";
}

describe("each entry says what the rule does", () => {
  it("has a pair or a reason, and a second pair where it names what sends it to the page", () => {
    expect(Object.keys(PAIRS).sort()).toEqual(Object.keys(ENTRIES).sort());
    expect(Object.keys(PAGE_PAIRS).sort()).toEqual(Object.entries(ENTRIES).flatMap(([field, told]) => (told.page === undefined ? [] : [field])).sort());
  });

  it.each(Object.entries(PAIRS).flatMap(([field, pair]) => (typeof pair === "string" ? [] : [[field, pair] as const])))("%s", async (field, pair) => {
    expect(await fateOf(pair)).toBe(ENTRIES[field]?.fate);
  });

  it.each(Object.entries(PAGE_PAIRS))("%s, sent to the page", async (_, pair) => {
    expect(await fateOf(pair)).toBe("page");
  });
});

