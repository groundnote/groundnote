import { describe, expect, it } from "vitest";
import { ConnectorsConfig, MemoryConfig } from "../../src/config/memory/index.js";
import { FakeEntryReadPort, FakeIdentityPort, FakeLinkConnector } from "../../src/contracts/fakes/index.js";
import type { EntryKind } from "../../src/contracts/kinds.js";
import { KnowledgePage, OpenItems, Timeline, type EntryLine } from "../../src/contracts/output.js";
import type { RenderableEntry } from "../../src/contracts/ports.js";
import { LIVE_NOTE } from "../../src/knowledge/live.js";
import { KnowledgeService, type KnowledgeDeps } from "../../src/knowledge/service.js";
import { DERIVED_PURGES } from "../../src/redaction/derived.js";
import type { SummaryWriter } from "../../src/knowledge/summary.js";
import { seedEntity, graphFixture } from "../graph/support.js";
import { insert, jamieSource, NOW } from "../support/db.js";

const SCOPE = "acme";
/** A page hash no read computes. */
const STALE = "0".repeat(64);

function line(n: number, kind: EntryKind, said: string, extra: Partial<EntryLine> = {}): EntryLine {
  const trust: EntryLine["trust"] = extra.origin === "proposed" ? { level: "unconfirmed", basis: null, conflicts: [] } : { level: "confirmed", basis: "person", conflicts: [] };
  return { ref: `rule/acme-${String(n).padStart(4, "0")}@1`, kind, statement: `Statement number ${String(n)}.`, said_at: said, source_kind: "mail", origin: "person-confirmed", recheck: false, corroborated_by: 0, via: null, trust, ...extra };
}

function entry(l: EntryLine, details: unknown = null): RenderableEntry {
  return { line: l, details, reading: null, speaker: null, sourceTitle: null };
}

interface World {
  service: KnowledgeService;
  entries: FakeEntryReadPort;
  identity: FakeIdentityPort;
  org: string;
  bernd: string;
  anna: string;
  db: ReturnType<typeof graphFixture>["db"];
}

function world(options: { summary?: SummaryWriter; summaryOn?: boolean; sectionLimit?: number } = {}): World {
  const f = graphFixture();
  const org = seedEntity(f.db, { name: "Acme GmbH", type: "organisation", aliases: ["Acme"] });
  const bernd = seedEntity(f.db, { name: "Bernd Braun", type: "person", parent: org });
  const anna = seedEntity(f.db, { name: "Anna Arndt", type: "person" });
  const entries = new FakeEntryReadPort();
  const identity = new FakeIdentityPort();
  identity.add(`entity/${org}`, "Acme GmbH", [{ kind: "external", system: "hubspot", value: "fake-42" }]);
  const memory = MemoryConfig.parse({ knowledge_page: { summary: options.summaryOn ?? false, section_limit: options.sectionLimit ?? 20 } });
  const deps: KnowledgeDeps = {
    entries,
    identity,
    links: (scope) => new Map(scope === SCOPE ? [["hubspot", new FakeLinkConnector()]] : []),
    scopes: f.stores.scopes,
    config: { feeders: [], connectors: ConnectorsConfig.parse([]), scopes: [{ name: SCOPE, providers_allowed: [], reranker: false, search_order: "reranker", accept_mcp_sources: false, connected_externally: [] }], memory, zone: "Europe/Berlin" },
    now: () => NOW,
    ...(options.summary === undefined ? {} : { summary: options.summary }),
  };
  return { service: new KnowledgeService(deps), entries, identity, org, bernd, anna, db: f.db };
}

const commitment = (debtor: string, creditor: string | null, due: string, state = "open", handedOff = false) => ({ debtor: `entity/${debtor}`, creditor: creditor === null ? null : `entity/${creditor}`, due, due_basis: "stated", state, handoff: handedOff ? { system: "clickup", ref: "t1" } : null });

describe("knowledge page (docs/memory.md §5)", () => {
  it("shows the entity's path, aliases, proven identifiers and a section per kind, newest first", async () => {
    const w = world();
    const at = (e: string) => ({ entities: [`entity/${e}`] });
    w.entries.add(SCOPE, entry(line(1, "fact", "2026-03-01T09:00:00Z"), { subject: `entity/${w.org}`, key: null, value: null }), at(w.org));
    w.entries.add(SCOPE, entry(line(2, "fact", "2026-04-01T09:00:00Z", { source_kind: "jamie" }), { subject: `entity/${w.org}`, key: null, value: null }), at(w.org));
    w.entries.add(SCOPE, entry(line(3, "commitment", "2026-04-02T09:00:00Z", { source_kind: "chat" }), commitment(w.bernd, w.anna, "2026-04-10")), at(w.org));
    w.entries.add(SCOPE, entry(line(4, "commitment", "2026-04-03T09:00:00Z"), commitment(w.anna, w.bernd, "none")), at(w.org));
    w.entries.add(SCOPE, entry(line(5, "commitment", "2026-04-04T09:00:00Z"), commitment(w.bernd, null, "none", "done")), at(w.org));
    w.entries.add(SCOPE, entry(line(6, "question", "2026-04-05T09:00:00Z", { origin: "proposed" }), { asked_by: null, asked_of: null, state: "open", answered_by: null }), at(w.org));
    w.entries.add(SCOPE, entry(line(7, "rule", "2026-04-06T09:00:00Z")), at(w.anna));
    w.identity.add(`entity/${w.org}`, "Acme GmbH", [{ kind: "external", system: "clickup", value: "guess" }], "proposed");
    const page = KnowledgePage.parse(await w.service.page(SCOPE, `entity/${w.org}`, "write", "default"));
    expect(page.path).toEqual([{ ref: `entity/${w.org}`, name: "Acme GmbH" }]);
    expect(page.aliases).toEqual(["Acme"]);
    expect(page.identifiers).toEqual([{ kind: "external", system: "hubspot", value: "fake-42" }]);
    expect(page.sections.facts.items.map((l) => l.ref)).toEqual(["rule/acme-0002@1", "rule/acme-0001@1"]);
    expect(page.sections.commitments_by.items.map((l) => l.ref)).toEqual(["rule/acme-0003@1"]);
    expect(page.sections.commitments_to.items.map((l) => l.ref)).toEqual(["rule/acme-0004@1"]);
    expect(page.sections.questions.items.map((l) => l.origin)).toEqual(["proposed"]);
    expect(page.sections.rules.total).toBe(0);
    expect(new Set(Object.values(page.sections).flatMap((s) => s.items.map((l) => l.source_kind)))).toEqual(new Set(["mail", "jamie", "chat"]));
    expect(page).toMatchObject({ coverage: "covered", merged_into: null, summary: null });
    expect(page.live).toEqual([{ entity: `entity/${w.org}`, system: "hubspot", hint: new FakeLinkConnector().liveHint("fake-42"), note: LIVE_NOTE }]);
    expect(page.not_connected).toContain("gmail");
  });

  it("caps a section, says so, and answers the same after the cache is dropped", async () => {
    const w = world({ sectionLimit: 2 });
    for (let n = 1; n <= 3; n += 1) w.entries.add(SCOPE, entry(line(n, "rule", `2026-04-0${String(n)}T09:00:00Z`)), { entities: [`entity/${w.org}`] });
    const first = KnowledgePage.parse(await w.service.page(SCOPE, `entity/${w.org}`, "write", "default"));
    expect(first.sections.rules).toMatchObject({ total: 3, truncated: true });
    expect(first.coverage).toBe("partial");
    w.db.prepare("DELETE FROM knowledge_page").run();
    expect(await w.service.page(SCOPE, `entity/${w.org}`, "write", "default")).toEqual(first);
  });

  it("answers null for an unknown, foreign-scope or redacted entity", async () => {
    const w = world();
    expect(await w.service.page(SCOPE, "entity/acme-e0099", "write", "default")).toBeNull();
    expect(await w.service.page("beta", `entity/${w.org}`, "write", "default")).toBeNull();
    insert(w.db, "redaction", { seq: 1, id: "acme-t0001", target: `entity/${w.anna}`, category: "other", decided_by: "person:1", decided_by_identity: "a@example.org", redacted_at: "2026-11-01T10:00:00Z" });
    expect(await w.service.page(SCOPE, `entity/${w.anna}`, "write", "default")).toBeNull();
  });

  it("follows a merge to the target and points at it", async () => {
    const w = world();
    w.identity.merge({ from: `entity/${w.anna}`, into: `entity/${w.bernd}`, by: "person:1", at: "2026-11-01T10:00:00Z", reason: "same person", moved: { identifiers: [], links: [] } });
    const page = KnowledgePage.parse(await w.service.page(SCOPE, `entity/${w.anna}`, "write", "default"));
    expect(page).toMatchObject({ entity: `entity/${w.anna}`, merged_into: `entity/${w.bernd}` });
    expect(page.path.at(-1)).toEqual({ ref: `entity/${w.bernd}`, name: "Bernd Braun" });
    expect(w.db.prepare("SELECT entity FROM knowledge_page").pluck().all()).toEqual([`entity/${w.bernd}`]);
    const again = KnowledgePage.parse(await w.service.page(SCOPE, `entity/${w.anna}`, "write", "default"));
    expect(again.built_at).toBe(page.built_at);
    expect(w.db.prepare("SELECT count(*) FROM knowledge_page").pluck().get()).toBe(1);
  });

  it("drops a redacted entry from page and cache", async () => {
    const w = world();
    w.entries.add(SCOPE, entry(line(1, "rule", "2026-04-01T09:00:00Z", { statement: "Secret plaintext statement." })), { entities: [`entity/${w.org}`] });
    expect(JSON.stringify(await w.service.page(SCOPE, `entity/${w.org}`, "write", "default"))).toContain("Secret plaintext");
    expect(w.db.prepare("SELECT rule FROM knowledge_page_ref").pluck().all()).toEqual(["rule/acme-0001"]);
    w.db.prepare("DELETE FROM knowledge_page_ref WHERE rule = ?").run("rule/acme-0001");
    expect(w.db.prepare("SELECT count(*) FROM knowledge_page").pluck().get()).toBe(0);
    w.entries.redact(SCOPE, "rule/acme-0001", { ref: "rule/acme-0001", redacted: { at: "2026-11-01T10:00:00Z", category: "other" } });
    const page = await w.service.page(SCOPE, `entity/${w.org}`, "write", "default");
    expect(JSON.stringify(page)).not.toContain("Secret plaintext");
    expect(JSON.stringify(w.db.prepare("SELECT * FROM knowledge_page").all())).not.toContain("Secret plaintext");
  });

  it("is purged with the redaction of an entry it showed or of its entity", async () => {
    const w = world();
    const purge = DERIVED_PURGES.find((entry) => entry.name === "knowledge-page");
    w.entries.add(SCOPE, entry(line(1, "rule", "2026-04-01T09:00:00Z")), { entities: [`entity/${w.org}`] });
    await w.service.page(SCOPE, `entity/${w.org}`, "write", "default");
    const ctx = { lexical: undefined as never };
    expect(purge?.purgeRule?.(w.db, { id: "acme-0001", seq: 1 }, ctx)).toBe(1);
    expect(w.db.prepare("SELECT count(*) FROM knowledge_page").pluck().get()).toBe(0);
    await w.service.page(SCOPE, `entity/${w.org}`, "write", "default");
    expect(purge?.purgeEntity?.(w.db, { id: w.org, seq: 1 }, ctx)).toBe(1);
    expect(w.db.prepare("SELECT count(*) FROM knowledge_page_ref").pluck().get()).toBe(0);
  });

  it("writes the summary in the background, keeps only sentences with refs of the page, and drops it when too many were struck", async () => {
    const good: SummaryWriter = { write: (lines) => Promise.resolve(lines.map((l) => ({ text: `About ${l.ref}.`, refs: [l.ref] }))) };
    const w = world({ summary: good, summaryOn: true });
    w.entries.add(SCOPE, entry(line(1, "rule", "2026-04-01T09:00:00Z")), { entities: [`entity/${w.org}`] });
    expect((await w.service.page(SCOPE, `entity/${w.org}`, "write", "default"))?.summary).toBeNull();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect((await w.service.page(SCOPE, `entity/${w.org}`, "write", "default"))?.summary).toEqual([{ text: "About rule/acme-0001@1.", refs: ["rule/acme-0001@1"] }]);

    const bad: SummaryWriter = { write: () => Promise.resolve([{ text: "Invented.", refs: ["rule/acme-0099@1"] }, { text: "Fine.", refs: ["rule/acme-0001@1"] }]) };
    const v = world({ summary: bad, summaryOn: true });
    v.entries.add(SCOPE, entry(line(1, "rule", "2026-04-01T09:00:00Z")), { entities: [`entity/${v.org}`] });
    await v.service.page(SCOPE, `entity/${v.org}`, "write", "default");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect((await v.service.page(SCOPE, `entity/${v.org}`, "write", "default"))?.summary).toBeNull();
  });

  it("with cache read builds the same page, leaves a stale row and writes, deletes and summarises nothing (§5.4, G4)", async () => {
    const asked: unknown[] = [];
    const writer: SummaryWriter = { write: (lines) => { asked.push(lines); return Promise.resolve(lines.map((l) => ({ text: `About ${l.ref}.`, refs: [l.ref] }))); } };
    const w = world({ summary: writer, summaryOn: true });
    w.entries.add(SCOPE, entry(line(1, "rule", "2026-04-01T09:00:00Z")), { entities: [`entity/${w.org}`] });
    const rows = (): unknown => ({ pages: w.db.prepare("SELECT * FROM knowledge_page").all(), refs: w.db.prepare("SELECT * FROM knowledge_page_ref").all() });
    const read = await w.service.page(SCOPE, `entity/${w.org}`, "read", "default");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(rows()).toEqual({ pages: [], refs: [] });
    expect(asked).toEqual([]);
    w.db.prepare("INSERT INTO knowledge_page (entity, input_hash, built_at, body) VALUES (?, ?, ?, ?)").run(`entity/${w.org}`, STALE, "2026-01-01T00:00:00.000Z", JSON.stringify({ summary: null }));
    w.db.prepare("INSERT INTO knowledge_page_ref (entity, rule) VALUES (?, ?)").run(`entity/${w.org}`, "rule/acme-0099");
    const stale = rows();
    expect(await w.service.page(SCOPE, `entity/${w.org}`, "read", "default")).toEqual(read);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(rows()).toEqual(stale);
    expect(asked).toEqual([]);
    expect(await w.service.page(SCOPE, `entity/${w.org}`, "write", "default")).toEqual(read);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(w.db.prepare("SELECT input_hash FROM knowledge_page").pluck().all()).toEqual([read?.input_hash]);
    expect(asked).toHaveLength(1);
    const summarised = await w.service.page(SCOPE, `entity/${w.org}`, "read", "default");
    expect(summarised?.summary).toEqual([{ text: "About rule/acme-0001@1.", refs: ["rule/acme-0001@1"] }]);
    expect(asked).toHaveLength(1);
  });

  it("leaves a held proposal out of page and timeline in the default view and lists it in view all (§17.10 V1b)", async () => {
    const w = world();
    const at = { entities: [`entity/${w.org}`] };
    w.entries.add(SCOPE, entry(line(1, "rule", "2026-04-01T09:00:00Z")), at);
    w.entries.add(SCOPE, entry(line(2, "rule", "2026-04-02T09:00:00Z", { origin: "proposed" })), at);
    w.entries.add(SCOPE, entry(line(3, "rule", "2026-04-03T09:00:00Z", { origin: "proposed" })), { ...at, held: true });
    const refs = async (view: "default" | "all") => ({
      page: (await w.service.page(SCOPE, `entity/${w.org}`, "read", view))?.sections.rules.items.map((l) => l.ref),
      timeline: (await w.service.timeline(SCOPE, { entity: w.org }, view)).items.map((i) => (i.type === "entry" ? i.line.ref : i.ref)),
    });
    expect(await refs("default")).toEqual({ page: ["rule/acme-0002@1", "rule/acme-0001@1"], timeline: ["rule/acme-0001@1", "rule/acme-0002@1"] });
    expect(await refs("all")).toEqual({ page: ["rule/acme-0003@1", "rule/acme-0002@1", "rule/acme-0001@1"], timeline: ["rule/acme-0001@1", "rule/acme-0002@1", "rule/acme-0003@1"] });
  });

  it("summarises only confirmed lines, and both views share one cache row (§17.2 Marking)", async () => {
    const asked: string[][] = [];
    const writer: SummaryWriter = { write: (lines) => { asked.push(lines.map((l) => l.ref)); return Promise.resolve(lines.map((l) => ({ text: `About ${l.ref}.`, refs: [l.ref] }))); } };
    const w = world({ summary: writer, summaryOn: true });
    const at = { entities: [`entity/${w.org}`] };
    w.entries.add(SCOPE, entry(line(1, "rule", "2026-04-01T09:00:00Z")), at);
    w.entries.add(SCOPE, entry(line(2, "rule", "2026-04-02T09:00:00Z", { origin: "proposed" })), at);
    w.entries.add(SCOPE, entry(line(3, "rule", "2026-04-03T09:00:00Z", { origin: "proposed" })), { ...at, held: true });
    const all = await w.service.page(SCOPE, `entity/${w.org}`, "write", "all");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(asked).toEqual([["rule/acme-0001@1"]]);
    const shown = await w.service.page(SCOPE, `entity/${w.org}`, "write", "default");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(shown?.input_hash).toBe(all?.input_hash);
    expect(shown?.summary).toEqual([{ text: "About rule/acme-0001@1.", refs: ["rule/acme-0001@1"] }]);
    expect(asked).toHaveLength(1);
  });

  it("keeps one hash for both views when held proposals fill a section's limit in view all", async () => {
    const asked: string[][] = [];
    const writer: SummaryWriter = { write: (lines) => { asked.push(lines.map((l) => l.ref)); return Promise.resolve(lines.map((l) => ({ text: `About ${l.ref}.`, refs: [l.ref] }))); } };
    const w = world({ summary: writer, summaryOn: true, sectionLimit: 1 });
    const at = { entities: [`entity/${w.org}`] };
    w.entries.add(SCOPE, entry(line(1, "rule", "2026-04-01T09:00:00Z")), at);
    w.entries.add(SCOPE, entry(line(2, "rule", "2026-04-02T09:00:00Z", { origin: "proposed" })), { ...at, held: true });
    const all = await w.service.page(SCOPE, `entity/${w.org}`, "write", "all");
    await new Promise((resolve) => setTimeout(resolve, 0));
    const shown = await w.service.page(SCOPE, `entity/${w.org}`, "write", "default");
    expect(all?.sections.rules.items.map((l) => l.ref)).toEqual(["rule/acme-0002@1"]);
    expect(shown?.sections.rules.items.map((l) => l.ref)).toEqual(["rule/acme-0001@1"]);
    expect(shown?.input_hash).toBe(all?.input_hash);
    expect(shown?.summary).toEqual([{ text: "About rule/acme-0001@1.", refs: ["rule/acme-0001@1"] }]);
    expect(asked).toEqual([["rule/acme-0001@1"]]);
    expect(w.db.prepare("SELECT rule FROM knowledge_page_ref ORDER BY rule").pluck().all()).toEqual(["rule/acme-0001", "rule/acme-0002"]);
  });
});

describe("timeline (docs/memory.md §9)", () => {
  it("orders linked sources and entries by time, events at their precision, within from and to", async () => {
    const w = world();
    insert(w.db, "source", jamieSource({ id: "jamie:m1", occurred_at: "2026-04-01T08:00:00Z", title: "Kick-off" }));
    insert(w.db, "link", { follows_proposal: 0, seq: 1, id: "acme-l0001", from_ref: "source/jamie:m1", to_ref: `entity/${w.bernd}`, type: "mentions", origin: "human", confidence: null, reason: "named", evidence: null, valid_from: "2026-04-01T10:00:00Z", valid_to: null, created_at: "2026-04-01T10:00:00Z", created_by: "person:1" });
    w.entries.add(SCOPE, entry(line(1, "rule", "2026-04-02T09:00:00Z")), { entities: [`entity/${w.org}`] });
    w.entries.add(SCOPE, entry(line(2, "event", "2026-04-03T09:00:00Z"), { occurred: "2026-03", precision: "month", participants: [] }), { entities: [`entity/${w.org}`] });
    w.entries.add(SCOPE, entry(line(3, "rule", "2026-05-02T09:00:00Z")), { entities: [`entity/${w.org}`] });
    const timeline = Timeline.parse(await w.service.timeline(SCOPE, { entity: w.org, to: "2026-04-30" }, "default"));
    expect(timeline.items.map((i) => (i.type === "source" ? i.ref : i.line.ref))).toEqual(["rule/acme-0002@1", "source/jamie:m1", "rule/acme-0001@1"]);
    expect(timeline.items[0]).toMatchObject({ at: "2026-03", precision: "month" });
    expect(timeline.items[1]).toMatchObject({ title: "Kick-off", version: 1, source_kind: "jamie" });
  });
});

describe("open items (docs/memory.md §9)", () => {
  it("marks proposals cut when the port's list reached the scan, however few of them are proposals", async () => {
    const w = world();
    for (let n = 1; n <= 1000; n += 1) w.entries.add(SCOPE, entry(line(n, "fact", "2026-04-01T09:00:00Z", { origin: n === 1 ? "proposed" : "person-confirmed" })));
    const open = OpenItems.parse(await w.service.open({ scope: SCOPE }));
    expect(open.proposals).toMatchObject({ total: 1, truncated: true });
    expect(open.coverage).not.toBe("covered");
  });

  it("lists open commitments with overdue computed, open questions, rechecks and proposals", async () => {
    const w = world();
    w.entries.add(SCOPE, entry(line(1, "commitment", "2026-03-01T09:00:00Z"), commitment(w.bernd, w.anna, "2026-03-05")), { state: "open" });
    w.entries.add(SCOPE, entry(line(2, "commitment", "2026-03-01T09:00:00Z"), commitment(w.anna, null, "none")), { state: "open" });
    w.entries.add(SCOPE, entry(line(3, "commitment", "2026-03-01T09:00:00Z"), commitment(w.bernd, null, "none", "done")), { state: "done" });
    w.entries.add(SCOPE, entry(line(4, "question", "2026-03-01T09:00:00Z"), { asked_by: `entity/${w.bernd}`, asked_of: null, state: "open", answered_by: null }), { state: "open" });
    w.entries.add(SCOPE, entry(line(5, "rule", "2026-03-01T09:00:00Z", { recheck: true })));
    w.entries.add(SCOPE, entry(line(6, "fact", "2026-03-02T09:00:00Z", { origin: "proposed" }), { subject: `entity/${w.org}`, key: null, value: null }));
    const open = OpenItems.parse(await w.service.open({ scope: SCOPE }));
    expect(open.commitments.items.map((c) => [c.line.ref, c.overdue])).toEqual([["rule/acme-0001@1", true], ["rule/acme-0002@1", false]]);
    expect(open.questions.items.map((q) => q.line.ref)).toEqual(["rule/acme-0004@1"]);
    expect(open.rechecks.items.map((l) => l.ref)).toEqual(["rule/acme-0005@1"]);
    expect(open.proposals.items).toEqual([{ line: expect.objectContaining({ ref: "rule/acme-0006@1" }) as unknown, since: "2026-03-02T09:00:00Z" }]);

    const bernds = OpenItems.parse(await w.service.open({ scope: SCOPE, person: w.bernd }));
    expect(bernds.commitments.items.map((c) => c.line.ref)).toEqual(["rule/acme-0001@1"]);
    expect(bernds.questions.items.map((q) => q.line.ref)).toEqual(["rule/acme-0004@1"]);
  });

  it("counts a role held by a merged entity for the person it was merged into (docs/memory.md §4)", async () => {
    const w = world();
    w.entries.add(SCOPE, entry(line(1, "commitment", "2026-03-01T09:00:00Z"), commitment(w.anna, null, "none")), { state: "open" });
    w.entries.add(SCOPE, entry(line(2, "question", "2026-03-01T09:00:00Z"), { asked_by: null, asked_of: `entity/${w.anna}`, state: "open", answered_by: null }), { state: "open" });
    const before = OpenItems.parse(await w.service.open({ scope: SCOPE, person: w.bernd }));
    expect([before.commitments.total, before.questions.total]).toEqual([0, 0]);
    w.identity.merge({ from: `entity/${w.anna}`, into: `entity/${w.bernd}`, by: "person:1", at: "2026-11-01T10:00:00Z", reason: "same person", moved: { identifiers: [], links: [] } });
    const after = OpenItems.parse(await w.service.open({ scope: SCOPE, person: w.bernd }));
    expect(after.commitments.items.map((c) => c.line.ref)).toEqual(["rule/acme-0001@1"]);
    expect(after.questions.items.map((q) => q.line.ref)).toEqual(["rule/acme-0002@1"]);
  });

  it("gives a foreign task writer only confirmed, open commitments not handed off", async () => {
    const w = world();
    w.entries.add(SCOPE, entry(line(1, "commitment", "2026-03-01T09:00:00Z"), commitment(w.bernd, null, "none")), { state: "open" });
    w.entries.add(SCOPE, entry(line(2, "commitment", "2026-03-01T09:00:00Z"), commitment(w.bernd, null, "none", "open", true)), { state: "open", handedOff: true });
    w.entries.add(SCOPE, entry(line(3, "commitment", "2026-03-01T09:00:00Z", { origin: "proposed" }), commitment(w.bernd, null, "none")), { state: "open" });
    w.entries.add(SCOPE, entry(line(4, "question", "2026-03-01T09:00:00Z"), { asked_by: null, asked_of: null, state: "open", answered_by: null }), { state: "open" });
    const pending = OpenItems.parse(await w.service.open({ scope: SCOPE, handoff: "pending" }));
    expect(pending.commitments.items.map((c) => c.line.ref)).toEqual(["rule/acme-0001@1"]);
    expect([pending.questions.total, pending.rechecks.total, pending.proposals.total]).toEqual([0, 0, 0]);
  });

  it("answers nothing for a redacted, unknown or foreign entity or person, in timeline and open items", async () => {
    const w = world();
    w.entries.add(SCOPE, entry(line(1, "commitment", "2026-03-01T09:00:00Z"), commitment(w.anna, null, "none")), { state: "open", entities: [`entity/${w.anna}`] });
    insert(w.db, "redaction", { seq: 1, id: "acme-t0001", target: `entity/${w.anna}`, category: "other", decided_by: "person:1", decided_by_identity: "a@example.org", redacted_at: "2026-11-01T10:00:00Z" });
    for (const id of [w.anna, "acme-e0099", "beta-e0001"]) {
      expect((await w.service.timeline(SCOPE, { entity: id }, "default")).items).toEqual([]);
      expect((await w.service.open({ scope: SCOPE, entity: id })).commitments.total).toBe(0);
      expect((await w.service.open({ scope: SCOPE, person: id })).commitments.total).toBe(0);
    }
  });

  it("says none when nothing is open", async () => {
    expect((await world().service.open({ scope: SCOPE })).coverage).toBe("none");
  });
});
