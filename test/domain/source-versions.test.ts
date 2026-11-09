import { createHash } from "node:crypto";
import { tombstone } from "../support/redaction.js";
import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Db } from "../../src/db/connection.js";
import { changesBetween, readOwnSource, readSourceVersion, type SourceIdentity } from "../../src/domain/source-read.js";
import { SourceRequest } from "../../src/domain/source-schemas.js";
import { storeSource } from "../../src/domain/sources.js";
import { buildExport } from "../../src/export/export.js";
import { closeStores, NOW, openStores, tempDir, type Stores } from "../support/db.js";
import { jamieRequest, mailRequest } from "./sources-fixtures.js";

const A = { feeder: "service:1", now: NOW };
const B = { feeder: "service:2", now: NOW };
const MAIL = "mail:<abc@example.org>";
const JAMIE = "jamie:m-42";
const INCLUDE = { text: true, attachments: true };

let stores: Stores;
let db: Db;
beforeEach(() => {
  stores = openStores(tempDir());
  stores.scopes.create("acme");
  db = stores.scopes.open("acme");
});
afterEach(() => {
  closeStores(stores);
});

const mail = (overrides: Record<string, unknown> = {}, source: Record<string, unknown> = {}): SourceRequest =>
  SourceRequest.parse(mailRequest({ source: { ...(mailRequest().source as object), ...source }, ...overrides }));
const jamie = (overrides: Record<string, unknown> = {}, source: Record<string, unknown> = {}): SourceRequest =>
  SourceRequest.parse(jamieRequest({ source: { ...(jamieRequest().source as object), ...source }, ...overrides }));
const AUTH = { from: "einkauf@example.org", authentication_results: ["mx.example.org; dmarc=pass header.from=example.org"] };
const count = (table: string): number => (db.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n;

function ok(result: ReturnType<typeof storeSource>): Extract<ReturnType<typeof storeSource>, { ok: true }> {
  if (!result.ok) throw new Error(`refused: ${result.conflict}`);
  return result;
}

describe("storeSource: the rows of §6.1", () => {
  it("1: an unknown id is version 1, with participants and auth", () => {
    const request = jamie({ participants: [{ name: "Zoe", address: null }, { name: "Anna", address: "anna@example.org" }] });
    expect(storeSource(db, request, A)).toEqual({ ok: true, stored: { created: true, id: JAMIE, version: 1 }, newVersion: null, foreignCopy: false });
    expect(db.prepare("SELECT version, n, name, address FROM source_participant ORDER BY n").all()).toEqual([
      { version: 1, n: 1, name: "Anna", address: "anna@example.org" },
      { version: 1, n: 2, name: "Zoe", address: null },
    ]);
    storeSource(db, mail({}, { auth: AUTH }), A);
    expect(count("source_auth")).toBe(1);
  });

  it.each([
    ["thread differs", mail(), mail({}, { thread: "mail:<other@example.org>" }), "thread-differs"],
    ["thread absent", mail(), mail({}, { thread: null }), "thread-differs"],
    ["auth absent then present", mail(), mail({}, { auth: AUTH }), "auth-differs"],
    ["auth present then absent", mail({}, { auth: AUTH }), mail(), "auth-differs"],
    ["auth differs", mail({}, { auth: AUTH }), mail({}, { auth: { ...AUTH, from: "chef@example.org" } }), "auth-differs"],
  ])("2: own feeder, %s: nothing, conflict", (_name, first, second, conflict) => {
    ok(storeSource(db, first, A));
    expect(storeSource(db, second, A)).toEqual({ ok: false, ref: `source/${MAIL}`, conflict });
    expect(count("source_version")).toBe(0);
  });

  it("3: own feeder, identical to the current version: nothing, the newest number", () => {
    const participants = [{ name: "Zoe", address: null }, { name: "Anna", address: null }];
    ok(storeSource(db, jamie({ participants }), A));
    expect(storeSource(db, jamie({ participants: [...participants].reverse() }), A)).toEqual({ ok: true, stored: { created: false, id: JAMIE, version: 1 }, newVersion: null, foreignCopy: false });
    ok(storeSource(db, jamie({ participants }, { title: "Neu" }), A));
    expect(ok(storeSource(db, jamie({ participants }, { title: "Neu" }), A)).stored).toEqual({ created: false, id: JAMIE, version: 2 });
    expect(ok(storeSource(db, jamie({ participants }), A)).stored).toEqual({ created: true, id: JAMIE, version: 3 });
    expect(count("source_version")).toBe(2);
  });

  it("4: own feeder, anything else: a new version, thread and auth fixed", () => {
    ok(storeSource(db, mail({}, { auth: AUTH }), A));
    const result = ok(storeSource(db, mail({ text: "Ein anderer Text." }, { auth: AUTH }), A));
    expect(result).toEqual({ ok: true, stored: { created: true, id: MAIL, version: 2 }, newVersion: ["text"], foreignCopy: false });
    expect(db.prepare("SELECT excerpt, thread, version FROM current_source").get()).toEqual({ excerpt: "Ein anderer Text.", thread: "mail:<root@example.org>", version: 2 });
    expect(count("source_auth")).toBe(1);
  });

  it("5: other feeder, no lane: lane version 1, an event, nothing in knowledge", () => {
    ok(storeSource(db, mail(), A));
    expect(storeSource(db, mail({ text: "Fremder Text." }), B)).toEqual({ ok: true, stored: { created: true, id: MAIL, version: 1 }, newVersion: null, foreignCopy: true });
    expect(db.prepare("SELECT source_id, kind, actor, ref, at FROM source_event").all()).toEqual([{ source_id: MAIL, kind: "foreign-copy", actor: B.feeder, ref: null, at: NOW.toISOString() }]);
    expect(db.prepare("SELECT feeder, version FROM source_lane").all()).toEqual([{ feeder: B.feeder, version: 1 }]);
    expect(count("source_version")).toBe(0);
    expect(db.prepare("SELECT excerpt, version FROM current_source").get()).toEqual({ excerpt: mail().text, version: 1 });
  });

  it("6: other feeder, lane differs in thread or auth: nothing, conflict", () => {
    ok(storeSource(db, mail(), A));
    ok(storeSource(db, mail(), B));
    expect(storeSource(db, mail({}, { thread: null }), B)).toMatchObject({ ok: false, conflict: "thread-differs" });
    expect(storeSource(db, mail({}, { auth: AUTH }), B)).toMatchObject({ ok: false, conflict: "auth-differs" });
    expect(count("source_lane")).toBe(1);
    expect(count("source_event")).toBe(1);
  });

  it("7: other feeder, identical to its newest lane row: nothing, no event", () => {
    ok(storeSource(db, mail(), A));
    ok(storeSource(db, mail(), B));
    expect(storeSource(db, mail(), B)).toEqual({ ok: true, stored: { created: false, id: MAIL, version: 1 }, newVersion: null, foreignCopy: false });
    expect(count("source_event")).toBe(1);
  });

  it("8: other feeder, anything else: lane version n+1 and an event; lanes are per grant", () => {
    ok(storeSource(db, mail(), A));
    ok(storeSource(db, mail(), B));
    expect(storeSource(db, mail({ text: "Zweite Fassung." }), B)).toEqual({ ok: true, stored: { created: true, id: MAIL, version: 2 }, newVersion: null, foreignCopy: true });
    expect(count("source_event")).toBe(2);
    expect(ok(storeSource(db, mail(), { feeder: "service:3", now: NOW })).stored.version).toBe(1);
  });

  it("other feeder includes a feeder:* source against a grant and the reverse", () => {
    ok(storeSource(db, jamie(), { feeder: "feeder:jamie-1", now: NOW }));
    expect(ok(storeSource(db, jamie(), A)).foreignCopy).toBe(true);
    ok(storeSource(db, mail(), A));
    expect(ok(storeSource(db, mail(), { feeder: "feeder:graph-1", now: NOW })).foreignCopy).toBe(true);
    expect(readOwnSource(db, { id: JAMIE, scope: "acme", feeder: "service:9", include: INCLUDE, version: null })).toEqual({ kind: "not-found" });
  });

  it("9: an id with a tombstone: nothing, for everybody", () => {
    ok(storeSource(db, mail(), A));
    tombstone(db, `source/${MAIL}`);
    tombstone(db, "source/mail:<unknown@example.org>");
    for (const context of [A, B]) expect(storeSource(db, mail({ text: "x" }), context)).toEqual({ ok: false, ref: `source/${MAIL}`, conflict: "tombstone" });
    expect(storeSource(db, mail({}, { id: "mail:<unknown@example.org>" }), B)).toMatchObject({ ok: false, conflict: "tombstone" });
    expect(count("source_lane")).toBe(0);
    expect(count("source_version")).toBe(0);
  });
});

describe("storeSource: the changes of §6.1", () => {
  const P = [{ name: "Anna", address: null }];
  const [a, b] = mailRequest().attachments as Record<string, unknown>[];

  it.each([
    ["a label", jamie({ segments: [{ start_s: 0, speaker: "Anne", text: "Guten Morgen." }, ...(jamieRequest().segments as object[]).slice(1)] }), ["speakers"]],
    ["a word", jamie({ segments: [{ start_s: 0, speaker: "Anna", text: "Guten Tag." }, ...(jamieRequest().segments as object[]).slice(1)] }), ["text"]],
    ["a time", jamie({ segments: [{ start_s: 1, speaker: "Anna", text: "Guten Morgen." }, ...(jamieRequest().segments as object[]).slice(1)] }), ["text"]],
    ["a label and a word", jamie({ segments: [{ start_s: 0, speaker: "Anne", text: "Guten Tag." }, ...(jamieRequest().segments as object[]).slice(1)] }), ["text"]],
    ["fewer segments", jamie({ segments: (jamieRequest().segments as object[]).slice(1) }), ["text"]],
    ["participants", jamie({ participants: P }), ["participants"]],
    ["the title", jamie({}, { title: "Neu" }), ["metadata"]],
    ["the time of the meeting", jamie({}, { occurred_at: "2026-03-13T09:00:00Z" }), ["metadata"]],
    ["the sender", jamie({}, { sender: "x@example.org" }), ["metadata"]],
    ["the link", jamie({}, { link: null }), ["metadata"]],
    ["the attachments", jamie({ attachments: [a] }), ["attachments"]],
  ])("%s", (_name, second, changes) => {
    ok(storeSource(db, jamie(), A));
    expect(ok(storeSource(db, second, A)).newVersion).toEqual(changes);
    expect(db.prepare("SELECT changes FROM source_version").get()).toEqual({ changes: JSON.stringify(changes) });
  });

  it("names everything in the fixed order; speakers and text never together", () => {
    ok(storeSource(db, jamie(), A));
    const second = jamie({ participants: P, attachments: [a], segments: [{ start_s: 0, speaker: "Anne", text: "Guten Morgen." }, ...(jamieRequest().segments as object[]).slice(1)] }, { title: "Neu" });
    expect(ok(storeSource(db, second, A)).newVersion).toEqual(["speakers", "participants", "metadata", "attachments"]);
    const third = jamie({ segments: [{ start_s: 0, speaker: null, text: "Anders." }] });
    expect(ok(storeSource(db, third, A)).newVersion).toEqual(["participants", "text", "metadata", "attachments"]);
  });

  it("a mail: text, and attachments by position", () => {
    ok(storeSource(db, mail(), A));
    expect(ok(storeSource(db, mail({ text: "Neu." }), A)).newVersion).toEqual(["text"]);
    expect(ok(storeSource(db, mail({ text: "Neu.", attachments: [b, a] }), A)).newVersion).toEqual(["attachments"]);
  });

  it("property: speakers-only iff same count, start_s and text", () => {
    const segment = fc.record({ start_s: fc.nat(3), speaker: fc.constantFrom("Anna", "Bert", null), text: fc.constantFrom("Eins.", "Zwei.", "Drei.") });
    const list = fc.array(segment, { minLength: 1, maxLength: 4 }).map((s) => [...s].sort((x, y) => x.start_s - y.start_s));
    let run = 0;
    fc.assert(
      fc.property(list, list, (before, after) => {
        run += 1;
        const id = `jamie:p${String(run)}`;
        ok(storeSource(db, jamie({ segments: before }, { id }), A));
        const changes = ok(storeSource(db, jamie({ segments: after }, { id }), A)).newVersion ?? [];
        const sameWords = before.length === after.length && before.every((s, i) => s.start_s === after[i]?.start_s && s.text === after[i].text);
        const sameLabels = before.every((s, i) => s.speaker === after[i]?.speaker);
        expect(changes.includes("speakers")).toBe(sameWords && !sameLabels);
        expect(changes.includes("text")).toBe(!sameWords);
      }),
      { numRuns: 150 },
    );
  });
});

describe("views and versions", () => {
  it("attachments emptied in version 3 show none, never version 1's", () => {
    ok(storeSource(db, mail(), A));
    ok(storeSource(db, mail({ text: "Zwei." }), A));
    ok(storeSource(db, mail({ text: "Zwei.", attachments: [] }), A));
    expect(db.prepare("SELECT count(*) AS n FROM current_source_attachment WHERE source_id = ?").get(MAIL)).toEqual({ n: 0 });
    expect(readSourceVersion(db, MAIL, 2)?.attachments.length).toBe(2);
    expect(readSourceVersion(db, MAIL, 1)?.attachments.length).toBe(2);
    expect(count("source_attachment")).toBe(2);
  });

  it("a later version may clear sender and link: the view does not fall back", () => {
    ok(storeSource(db, jamie({}, { sender: "s@example.org" }), A));
    ok(storeSource(db, jamie({}, { sender: null, link: null }), A));
    expect(db.prepare("SELECT sender, link, version FROM current_source").get()).toEqual({ sender: null, link: null, version: 2 });
  });

  it("a jamie source may have no link", () => {
    expect(ok(storeSource(db, jamie({}, { link: null }), A)).stored.version).toBe(1);
    expect(db.prepare("SELECT link FROM source").get()).toEqual({ link: null });
  });

  it("property: the views give the newest complete state and every version stays readable, against a model", () => {
    const request = fc.record({
      title: fc.constantFrom("T1", "T2"),
      sender: fc.constantFrom("s@example.org", null),
      link: fc.constantFrom("https://jamie.example.org/a", null),
      segments: fc.array(fc.record({ start_s: fc.constant(5), speaker: fc.constantFrom("A", "B", null), text: fc.constantFrom("Eins.", "Zwei.") }), { minLength: 1, maxLength: 3 }),
      attachments: fc.array(fc.record({ filename: fc.constantFrom("a.pdf", "b.pdf"), media_type: fc.constant("application/pdf"), size: fc.constantFrom(1, null), external: fc.constant(null), text: fc.constant(null), text_origin: fc.constant(null) }), { maxLength: 2 }),
      participants: fc.array(fc.record({ name: fc.constantFrom("Anna", "Bert"), address: fc.constantFrom("a@example.org", null) }), { maxLength: 2 }),
    });
    let run = 0;
    fc.assert(
      fc.property(fc.array(request, { minLength: 1, maxLength: 6 }), (requests) => {
        run += 1;
        const id = `jamie:v${String(run)}`;
        const model: (typeof requests)[number][] = [];
        for (const r of requests) {
          const { title, sender, link, ...rest } = r;
          const stored = ok(storeSource(db, jamie(rest, { id, title, sender, link }), A));
          if (stored.stored.created) model.push(r);
          expect(stored.stored.version).toBe(model.length);
        }
        const newest = model[model.length - 1];
        if (newest === undefined) throw new Error("the first request always stores");
        expect(db.prepare("SELECT title, sender, link, version FROM current_source WHERE id = ?").get(id)).toEqual({ title: newest.title, sender: newest.sender, link: newest.link, version: model.length });
        expect(db.prepare("SELECT start_s, speaker, text FROM current_source_segment WHERE source_id = ? ORDER BY n").all(id)).toEqual(newest.segments);
        expect(db.prepare("SELECT filename, size FROM current_source_attachment WHERE source_id = ? ORDER BY n").all(id)).toEqual(newest.attachments.map((x) => ({ filename: x.filename, size: x.size })));
        model.forEach((m, i) => {
          const v = readSourceVersion(db, id, i + 1);
          expect(v?.title).toBe(m.title);
          expect(v?.segments.map(({ start_s, speaker, text }) => ({ start_s, speaker, text }))).toEqual(m.segments);
          expect(v?.attachments.length).toBe(m.attachments.length);
          expect(v?.participants.length).toBe(m.participants.length);
          expect(v?.changes === null).toBe(i === 0);
        });
        expect(readSourceVersion(db, id, model.length + 1)).toBeUndefined();
        expect(readSourceVersion(db, id, 0)).toBeUndefined();
      }),
      { numRuns: 60 },
    );
  });
});

describe("export of the new tables", () => {
  it("history.jsonl holds versions, participants, lanes, events and checks", () => {
    ok(storeSource(db, jamie({ participants: [{ name: "Anna", address: null }] }), A));
    ok(storeSource(db, jamie({ participants: [{ name: "Bert", address: null }] }, { title: "Neu" }), A));
    ok(storeSource(db, jamie(), B));
    const history = buildExport(db, { zone: "UTC", now: NOW }).files.find((file) => file.name === "history.jsonl")?.content.toString() ?? "";
    const tables = new Set(history.split("\n").filter((line) => line !== "").map((line) => (JSON.parse(line) as { table: string }).table));
    for (const table of ["source_version", "source_version_segment", "source_participant", "source_event", "source_lane"]) expect(tables, table).toContain(table);
  });
});

describe("a lone surrogate in a request", () => {
  it("an identical repeat stays identical, although the column holds U+FFFD", () => {
    const request = mail({}, { title: "Titel \ud800 Ende" });
    ok(storeSource(db, request, A));
    expect(ok(storeSource(db, request, A)).stored).toEqual({ created: false, id: MAIL, version: 1 });
    expect(db.prepare("SELECT title FROM source").get()).toEqual({ title: "Titel � Ende" });
  });
});

describe("the heading path of a Notion segment (D402)", () => {
  const NOTION = "notion:0f1e2d3c-4b5a-4968-8776-655443322110";
  const notion = (paths: (string[] | undefined)[]): SourceRequest =>
    SourceRequest.parse({
      scope: "acme",
      source: { kind: "notion", id: NOTION, title: "Lieferanten", occurred_at: "2026-11-02T08:00:00.000Z", sender: null, link: null },
      segments: ["Lieferanten", "Lieferzeit vorher abfragen."].map((text, i) => ({ start_s: 0, speaker: null, text, ...(paths[i] === undefined ? {} : { heading_path: paths[i] }) })),
      attachments: [],
    });

  it("keeps the hash of a source without headings: the key is left out, not written as null", () => {
    ok(storeSource(db, jamie(), A));
    const stored = db.prepare("SELECT fulltext_sha256 FROM source WHERE id = ?").get(JAMIE) as { fulltext_sha256: string };
    const segments = jamie().segments ?? [];
    const before = createHash("sha256").update(JSON.stringify(segments.map((s) => ({ start_s: s.start_s, speaker: s.speaker, text: s.text }))), "utf8").digest("hex");
    expect(stored.fulltext_sha256).toBe(before);
  });

  it("a path that alone moves makes a version `headings`; renaming the heading's own text is `text` too", () => {
    ok(storeSource(db, notion([undefined, ["Lieferanten"]]), A));
    expect(ok(storeSource(db, notion([undefined, ["Lieferanten"]]), A)).stored.created).toBe(false);
    expect(ok(storeSource(db, notion([undefined, ["Einkauf"]]), A)).newVersion).toEqual(["headings"]);
    const read = readOwnSource(db, { scope: "acme", id: NOTION, feeder: A.feeder, include: INCLUDE, version: null });
    expect(read.kind === "found" ? read.source.segments : null).toEqual([
      { start_s: 0, speaker: null, text: "Lieferanten" },
      { start_s: 0, speaker: null, text: "Lieferzeit vorher abfragen.", heading_path: ["Einkauf"] },
    ]);
  });

  it("is refused on every kind but notion, and as an empty or too long list", () => {
    expect(SourceRequest.safeParse(jamieRequest({ segments: [{ start_s: 0, speaker: null, text: "x", heading_path: ["H"] }] })).success).toBe(false);
    expect(() => notion([[], undefined])).toThrow();
    expect(() => notion([Array.from({ length: 11 }, (_, i) => `H${String(i)}`), undefined])).toThrow();
  });

  it("the table refuses what the schema would: an empty text, a number, an empty array", () => {
    ok(storeSource(db, notion([undefined, ["Lieferanten"]]), A));
    for (const bad of ['[""]', "[1]", "[]", '"Lieferanten"']) {
      expect(() => db.prepare("INSERT INTO source_segment (source_id, n, start_s, speaker, text, heading_path) VALUES (?, 3, 0, NULL, 'x', ?)").run(NOTION, bad), bad).toThrow();
    }
  });

  it("a tombstone clears it, and an update without one is refused", () => {
    ok(storeSource(db, notion([undefined, ["Geheimprojekt"]]), A));
    expect(() => db.prepare("UPDATE source_segment SET heading_path = NULL WHERE source_id = ?").run(NOTION)).toThrow("append-only");
    tombstone(db, `source/${NOTION}`);
    expect(db.prepare("SELECT heading_path FROM source_segment WHERE source_id = ?").all(NOTION)).toEqual([{ heading_path: null }, { heading_path: null }]);
  });

  it("the export names format 3 and carries the column", () => {
    ok(storeSource(db, notion([undefined, ["Lieferanten"]]), A));
    const out = buildExport(db, { zone: "UTC", now: NOW });
    const files = out.files.map((file) => file.content.toString()).join("\n");
    expect(files).toContain("groundnote-export/3");
    expect(files).toContain('"heading_path":"[\\"Lieferanten\\"]"');
  });
});

describe("changesBetween with speakers and heading paths (D402)", () => {
  const identity = (segments: SourceIdentity["segments"], sha: string): SourceIdentity => ({ title: "Lieferanten", occurred_at: "2026-11-02T08:00:00.000Z", sender: null, link: null, fulltext_sha256: sha, segments, attachments: [], participants: [] });
  const before = identity([{ start_s: 0, speaker: "Anna", text: "Lieferzeit vorher abfragen.", heading_path: ["Einkauf"] }], "a".repeat(64));

  it("names both when a speaker and a path differ over the same words, in the fixed order", () => {
    expect(changesBetween(before, identity([{ start_s: 0, speaker: "Ben", text: "Lieferzeit vorher abfragen.", heading_path: ["Lieferanten"] }], "b".repeat(64)))).toEqual(["speakers", "headings"]);
  });

  it("names only `headings` when the path alone differs, also when it is dropped, and only `speakers` for the speaker alone", () => {
    expect(changesBetween(before, identity([{ start_s: 0, speaker: "Anna", text: "Lieferzeit vorher abfragen." }], "b".repeat(64)))).toEqual(["headings"]);
    expect(changesBetween(before, identity([{ start_s: 0, speaker: "Ben", text: "Lieferzeit vorher abfragen.", heading_path: ["Einkauf"] }], "b".repeat(64)))).toEqual(["speakers"]);
  });

  it("names `text` and no label once the words differ, even with a new path", () => {
    expect(changesBetween(before, identity([{ start_s: 0, speaker: "Anna", text: "Lieferzeit immer abfragen.", heading_path: ["Lieferanten"] }], "b".repeat(64)))).toEqual(["text"]);
  });
});
