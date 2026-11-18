import { createHash } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import type { Db } from "../../src/db/connection.js";
import { EXCERPT_CHARS } from "../../src/search/bundle.js";
import { closeStores, insert, type Stores } from "../support/db.js";
import { addClassification, addReview, addRule, run, searchScopes, supersede } from "./support.js";
import { ruleHead } from "../support/heads.js";

let ctx: { stores: Stores; acme: Db; beta: Db };

afterEach(() => {
  closeStores(ctx.stores);
});

function setup(): { stores: Stores; acme: Db; beta: Db } {
  ctx = searchScopes();
  return ctx;
}

const LEAD_TEXT = "Haken in RAL 9005, tiefschwarz";

function quote(words: string): string {
  return `das haben wir so besprochen: ${words}`;
}

describe("search stage a: lead example", () => {
  it("finds the black-hooks rule through the configured synonym group", async () => {
    const { stores, acme } = setup();
    addRule(acme, {
      status: "confirmed",
      statement: "Ask the supplier for the delivery time before ordering black hook rails.",
      keywords: ["Haken", "schwarz"],
    });
    const res = await run(stores, { scopes: ["acme"], text: LEAD_TEXT });

    expect(res.query.terms).toEqual(["ral9005", "haken", "ral", "9005", "tiefschwarz"]);
    expect(res.query.variants.tiefschwarz).toEqual(["tiefschwarz", "tief", "schwarz"]);
    expect(res.query.variants["~tiefschwarz"]).toEqual(expect.arrayContaining(["schwarz", "ral 9005"]));
    expect(res.bundles).toHaveLength(1);
    const bundle = res.bundles[0];
    expect(bundle?.head).toMatchObject({
      ref: "rule/acme-0001@2",
      kind: "rule",
      scope: "acme",
      status: "confirmed",
      unconfirmed: false,
      date: "2026-03-12T09:02:00Z",
      recheck: null,
      age_days: 35,
      last_reviewed_at: "2026-10-01T08:00:00Z",
      source: { kind: "jamie", id: "jamie:m1", timestamp: "2:00" },
    });
    expect(bundle?.head.found_via).toEqual(expect.arrayContaining(["haken", "schwarz"]));
    expect(bundle?.head.rank.a).toBeGreaterThanOrEqual(0);
    expect(bundle?.head.matched_terms).toBe(2);
    expect(bundle?.head.coverage).toBeGreaterThan(0);
    expect(bundle?.head.coverage).toBeLessThan(1);
    expect(bundle?.groups.map((g) => g.kind)).toEqual(["source"]);
    expect(bundle?.groups[0]?.entries[0]).toMatchObject({ ref: "source/jamie:m1", kind: "meeting" });
    expect(bundle?.line).toBe(
      "Rule from 2026-03-12: Ask the supplier for the delivery time before ordering black hook rails." +
        " — with 1 meeting; last reviewed 35 days ago",
    );
    expect(res.stages.a).toMatchObject({ state: "ran", reason: null });
    expect(Number.isInteger(res.stages.a.duration_ms)).toBe(true);
    expect(res.stages.b).toEqual({ state: "off", duration_ms: null, reason: "disabled in config" });
    expect(res.stages.c).toEqual({ state: "off", duration_ms: null, reason: "disabled in config" });
  });
});

describe("variants", () => {
  const cases: [string, string[], string][] = [
    ["ä → ae", ["Bürste"], "Buerste"],
    ["ae → ä", ["Muell"], "Müll"],
    ["ß → ss", ["Straße"], "Strasse"],
    ["ss → ß", ["Strasse"], "Straße"],
    ["stem", ["Lieferzeit"], "Lieferzeiten"],
    ["prefix", ["Lieferzeit"], "Liefer"],
  ];
  it.each(cases)("%s", async (_name, keywords, text) => {
    const { stores, acme } = setup();
    addRule(acme, {
      status: "confirmed",
      statement: "A rule that only its keyword can find.",
      keywords,
      quote: quote("nichts weiter dazu"),
    });
    const res = await run(stores, { scopes: ["acme"], text });
    expect(res.bundles.map((b) => b.head.ref)).toEqual(["rule/acme-0001@2"]);
    expect(res.bundles[0]?.head.found_via.length).toBeGreaterThan(0);
  });
});

describe("FTS syntax in the input is inert", () => {
  const texts = [
    '"haken',
    'haken"',
    'NEAR(haken lieferzeit, 2)',
    "haken*",
    "keywords:haken",
    "haken AND lieferzeit",
    "(haken OR lieferzeit",
    "haken NOT",
    "^haken {statement}",
  ];
  it.each(texts)("%s", async (text) => {
    const { stores, acme } = setup();
    addRule(acme, { status: "confirmed" });
    const res = await run(stores, { scopes: ["acme"], text });
    expect(res.bundles).toHaveLength(1);
  });

  it("given terms with operators are sanitized, punctuation-only input yields no terms", async () => {
    const { stores, acme } = setup();
    addRule(acme, { status: "confirmed" });
    const viaTerms = await run(stores, { scopes: ["acme"], terms: ['"haken', "NEAR(", ") AND :"] });
    expect(viaTerms.query.terms).toEqual(["haken", "near", "and"]);
    expect(viaTerms.bundles).toHaveLength(1);
    const empty = await run(stores, { scopes: ["acme"], text: '"*:() - ^' });
    expect(empty.query.terms).toEqual([]);
    expect(empty.bundles).toEqual([]);
    expect(empty.stages.a.state).toBe("ran");
  });
});

describe("filters", () => {
  it("default shows classified proposals marked unconfirmed (§17.10 V1); include_proposals: false hides them", async () => {
    const { stores, acme } = setup();
    addClassification(acme, addRule(acme, { status: "proposed" }));
    expect((await run(stores, { scopes: ["acme"], text: "haken", include_proposals: false })).bundles).toEqual([]);
    const res = await run(stores, { scopes: ["acme"], text: "haken" });
    expect(res.bundles[0]?.head).toMatchObject({
      ref: "rule/acme-0001@1",
      status: "proposed",
      unconfirmed: true,
      recheck: null,
      trust: { level: "unconfirmed", basis: null, conflicts: [] },
    });
    expect(res.bundles[0]?.line).toMatch(
      /^Unconfirmed Rule from 2026-03-12: .*; proposed 238 days ago, not confirmed$/,
    );
  });

  it("default needs validity today; as_of uses the given day", async () => {
    const { stores, acme } = setup();
    addRule(acme, { status: "confirmed", validFrom: "2026-12-01" });
    expect((await run(stores, { scopes: ["acme"], text: "haken" })).bundles).toEqual([]);
    expect((await run(stores, { scopes: ["acme"], text: "haken", as_of: "2026-12-02" })).bundles).toHaveLength(1);
  });

  it("validity today is the day in the instance zone", async () => {
    const { stores, acme } = setup();
    addRule(acme, { status: "confirmed", validFrom: "2026-11-06" });
    const beforeMidnightUtc = new Date("2026-11-05T23:30:00Z");
    expect((await run(stores, { scopes: ["acme"], text: "haken" }, beforeMidnightUtc)).bundles).toHaveLength(1);
  });

  it("a superseded hit is replaced by its successor; as_of shows the old version", async () => {
    const { stores, acme } = setup();
    const old = addRule(acme, {
      status: "confirmed",
      statement: "Copper hooks are ordered from the old supplier.",
      keywords: ["kupfer"],
      quote: quote("kupfer vom alten Lieferanten"),
    });
    const middle = addRule(acme, {
      status: "confirmed",
      statement: "Hooks are ordered from the second supplier.",
      keywords: ["zweiter"],
      quote: quote("vom zweiten Lieferanten"),
      supersedes: old,
      validFrom: "2026-05-01",
    });
    supersede(acme, old, middle, "2026-05-01");
    const latest = addRule(acme, {
      status: "confirmed",
      statement: "Hooks are ordered from the third supplier.",
      keywords: ["dritter"],
      quote: quote("vom dritten Lieferanten"),
      supersedes: middle,
      validFrom: "2026-06-01",
    });
    supersede(acme, middle, latest, "2026-06-01");

    const now = await run(stores, { scopes: ["acme"], text: "kupfer" });
    expect(now.bundles.map((b) => b.head.ref)).toEqual(["rule/acme-0003@2"]);
    expect(now.bundles[0]?.head.found_via).toEqual(["kupfer"]);
    expect(now.bundles[0]?.line).toContain("replaces acme-0002");

    const past = await run(stores, { scopes: ["acme"], text: "kupfer", as_of: "2026-04-01" });
    expect(past.bundles.map((b) => b.head.ref)).toEqual(["rule/acme-0001@3"]);
    expect(past.bundles[0]?.head).toMatchObject({ status: "superseded", superseded_by: "acme-0002" });
    expect(past.bundles[0]?.groups.map((g) => g.kind)).toEqual(["source", "successor"]);
    expect(past.bundles[0]?.line).toMatch(/^Superseded Rule from .* superseded by acme-0002; last reviewed/);
  });

  it("a superseded rule stays in force until a future-dated successor starts", async () => {
    const { stores, acme } = setup();
    const old = addRule(acme, {
      status: "confirmed",
      statement: "Copper hooks are ordered from the old supplier.",
      keywords: ["kupfer"],
      quote: quote("kupfer vom alten Lieferanten"),
    });
    const next = addRule(acme, {
      status: "confirmed",
      statement: "Copper hooks are ordered from the new supplier.",
      keywords: ["neuer"],
      quote: quote("ab Dezember vom neuen Lieferanten"),
      supersedes: old,
      validFrom: "2026-12-01",
    });
    supersede(acme, old, next, "2026-12-01");

    const today = await run(stores, { scopes: ["acme"], text: "kupfer" });
    expect(today.bundles.map((b) => b.head.ref)).toEqual(["rule/acme-0001@3"]);
    expect(today.bundles[0]?.head).toMatchObject({ status: "superseded", superseded_by: next, recheck: null });
    expect(today.bundles[0]?.groups.map((g) => g.kind)).toEqual(["source", "successor"]);
    expect(today.bundles[0]?.groups[1]?.entries[0]?.ref).toBe("rule/acme-0002@2");
    expect((await run(stores, { scopes: ["acme"], text: "neuer" })).bundles).toEqual([]);

    const later = await run(stores, { scopes: ["acme"], text: "kupfer", as_of: "2026-12-01" });
    expect(later.bundles.map((b) => b.head.ref)).toEqual(["rule/acme-0002@2"]);
    expect(later.bundles[0]?.head.found_via).toContain("kupfer");
    expect((await run(stores, { scopes: ["acme"], text: "kupfer neuer", as_of: "2026-12-01" })).bundles).toHaveLength(1);
  });

  it("rejected rules never appear, not as head and not in a group", async () => {
    const { stores, acme } = setup();
    const relation = [{ kind: "product", name: "Zinkhaken", ref: null }];
    addRule(acme, { status: "rejected", keywords: ["zink"], relations: relation });
    addRule(acme, {
      status: "confirmed",
      statement: "Zinc hooks are fine for indoor use.",
      keywords: ["innen"],
      quote: quote("innen gehen die verzinkten"),
      relations: relation,
    });
    for (const extra of [{}, { include_proposals: true }, { as_of: "2026-10-01" }]) {
      const res = await run(stores, { scopes: ["acme"], text: "zink innen", ...extra });
      expect(res.bundles.map((b) => b.head.ref)).toEqual(["rule/acme-0002@2"]);
      expect(res.bundles[0]?.groups.map((g) => g.kind)).toEqual(["source"]);
    }
  });

  it("relation filter matches kind and case-insensitive name", async () => {
    const { stores, acme } = setup();
    addRule(acme, { status: "confirmed", relations: [{ kind: "product", name: "Haken RAL 9005", ref: null }] });
    addRule(acme, { status: "confirmed", relations: [{ kind: "supplier", name: "Haken RAL 9005", ref: null }] });
    const res = await run(stores, {
      scopes: ["acme"],
      text: "haken",
      relation: { kind: "product", name: "haken ral 9005" },
    });
    expect(res.bundles.map((b) => b.head.ref)).toEqual(["rule/acme-0001@2"]);
  });

  it("limit counts bundles", async () => {
    const { stores, acme } = setup();
    for (let i = 0; i < 4; i += 1) addRule(acme, { status: "confirmed" });
    expect((await run(stores, { scopes: ["acme"], text: "haken", limit: 2 })).bundles).toHaveLength(2);
    expect((await run(stores, { scopes: ["acme"], text: "haken" })).bundles).toHaveLength(4);
  });
});

describe("bundles", () => {
  function mail(id: string, occurredAt: string): Record<string, string | null> {
    return {
      id,
      kind: "mail",
      title: "Re: Haken",
      occurred_at: occurredAt,
      sender: null,
      thread: "mail:<root@example.org>",
      link: null,
      excerpt: "Bitte vorher die Lieferzeit abfragen.",
      fulltext_sha256: "b".repeat(64),
      fetched_at: "2026-03-12T10:00:00Z",
      feeder: "service:1",
    };
  }

  it("groups in fixed order with count, newest 5 entries and more; line lists the parts", async () => {
    const { stores, acme } = setup();
    insert(acme, "source", mail("mail:<head@example.org>", "2026-03-12T08:00:00Z"));
    for (let i = 1; i <= 7; i += 1) {
      insert(acme, "source", mail(`mail:<t${String(i)}@example.org>`, `2026-03-0${String(i)}T08:00:00Z`));
    }
    const attachment = { source_id: "mail:<head@example.org>", media_type: "application/pdf", size: 10, external: null };
    insert(acme, "source_attachment", { ...attachment, n: 1, filename: "a.pdf", text: "Datenblatt", text_origin: "ocr" });
    insert(acme, "source_attachment", { ...attachment, n: 2, filename: "b.pdf", text: null, text_origin: "none" });

    const old = addRule(acme, {
      status: "confirmed",
      statement: "Black hook rails are ordered without asking.",
      keywords: ["schiene"],
      quote: quote("schienen einfach bestellen"),
    });
    const head = addRule(acme, {
      status: "confirmed",
      statement: "Ask the supplier for the delivery time before ordering black hook rails.",
      keywords: ["schiene", "lieferzeit"],
      quote: "Bitte vorher die Lieferzeit abfragen.",
      sourceId: "mail:<head@example.org>",
      timestampS: null,
      supersedes: old,
      validFrom: "2026-04-01",
      relations: [
        { kind: "product", name: "Haken RAL 9005", ref: null },
        { kind: "customer", name: "Acme GmbH", ref: "hubspot:1" },
      ],
    });
    supersede(acme, old, head, "2026-04-01");
    addRule(acme, {
      status: "confirmed",
      statement: "Drill bits go to the left cabinet.",
      keywords: ["bohrer"],
      quote: quote("bohrer links"),
      relations: [{ kind: "product", name: "haken ral 9005", ref: null }],
      saidAt: "2026-02-01T09:00:00Z",
    });
    addRule(acme, {
      status: "confirmed",
      statement: "Invoices go to the accounting mailbox.",
      keywords: ["rechnung"],
      quote: quote("rechnungen ans postfach"),
      relations: [{ kind: "customer", name: "Other name", ref: "hubspot:1" }],
      saidAt: "2026-02-02T09:00:00Z",
    });
    addRule(acme, {
      status: "proposed",
      statement: "Proposals stay out of the related group without include_proposals.",
      keywords: ["vorschlag"],
      quote: quote("nur ein vorschlag"),
      relations: [{ kind: "product", name: "Haken RAL 9005", ref: null }],
    });

    const res = await run(stores, { scopes: ["acme"], text: "Schienen", include_proposals: false });
    expect(res.bundles).toHaveLength(1);
    const bundle = res.bundles[0];
    expect(bundle?.head.ref).toBe(`rule/${head}@2`);
    expect(bundle?.head.source).toMatchObject({ kind: "mail", timestamp: null });
    expect(bundle?.groups.map((g) => [g.kind, g.count, g.entries.length, g.more])).toEqual([
      ["source", 1, 1, 0],
      ["thread", 7, 5, 2],
      ["attachment", 2, 2, 0],
      ["predecessor", 1, 1, 0],
      ["same-relation", 2, 2, 0],
    ]);
    const thread = bundle?.groups[1]?.entries.map((e) => e.ref);
    expect(thread).toEqual([7, 6, 5, 4, 3].map((i) => `source/mail:<t${String(i)}@example.org>`));
    expect(bundle?.groups[2]?.entries.map((e) => [e.ref, e.excerpt])).toEqual([
      ["attachment/mail:<head@example.org>#1", "Datenblatt"],
      ["attachment/mail:<head@example.org>#2", null],
    ]);
    expect(bundle?.groups[3]?.entries[0]?.ref).toBe("rule/acme-0001@3");
    expect(bundle?.groups[4]?.entries.map((e) => e.ref)).toEqual(["rule/acme-0004@2", "rule/acme-0003@2"]);
    expect(bundle?.line).toBe(
      "Rule from 2026-03-12: Ask the supplier for the delivery time before ordering black hook rails." +
        " — with 1 mail, 7 mails in thread, 2 attachments (1 unread), replaces acme-0001," +
        " 2 related rules; last reviewed 35 days ago",
    );
  });

  it("shortens source, thread and attachment excerpts to EXCERPT_CHARS; the head quote stays full", async () => {
    const { stores, acme } = setup();
    const quoteText = "Bitte vorher die Lieferzeit abfragen.";
    const long = `${quoteText} ${"Weitere Zeilen der Mail. ".repeat(40)}`;
    insert(acme, "source", { ...mail("mail:<head@example.org>", "2026-03-12T08:00:00Z"), excerpt: long });
    insert(acme, "source", { ...mail("mail:<t1@example.org>", "2026-03-01T08:00:00Z"), excerpt: long });
    const attachment = { source_id: "mail:<head@example.org>", media_type: "application/pdf", size: 10, external: null };
    insert(acme, "source_attachment", { ...attachment, n: 1, filename: "a.pdf", text: long, text_origin: "ocr" });
    insert(acme, "source_attachment", { ...attachment, n: 2, filename: "b.pdf", text: "Datenblatt", text_origin: "ocr" });
    const longQuote = `${quoteText} ${"x".repeat(EXCERPT_CHARS)}`;
    addRule(acme, {
      status: "confirmed",
      statement: "Ask the supplier for the delivery time before ordering black hook rails.",
      keywords: ["schiene"],
      quote: longQuote,
      sourceId: "mail:<head@example.org>",
      timestampS: null,
    });

    const bundle = (await run(stores, { scopes: ["acme"], text: "Schienen" })).bundles[0];
    expect(ruleHead(bundle).excerpt).toBe(longQuote);
    const excerpts = bundle?.groups.flatMap((g) => g.entries.map((e) => [g.kind, e.excerpt]));
    const shortened = `${long.slice(0, EXCERPT_CHARS - 1).trimEnd()}…`;
    expect(shortened.length).toBeLessThanOrEqual(EXCERPT_CHARS);
    expect(excerpts).toEqual([
      ["source", shortened],
      ["thread", shortened],
      ["attachment", shortened],
      ["attachment", "Datenblatt"],
    ]);
  });

  it("recheck after recheck_after_days; a review resets the clock", async () => {
    const { stores, acme } = setup();
    const id = addRule(acme, { status: "confirmed", decidedAt: "2026-03-30T08:00:00Z" });
    const stale = (await run(stores, { scopes: ["acme"], text: "haken" })).bundles[0];
    expect(stale?.head).toMatchObject({ age_days: 220, recheck: "still valid?" });
    expect(stale?.line).toMatch(/; last reviewed 220 days ago, still valid\?$/);

    addReview(acme, id, 2, "2026-11-01T07:00:00Z");
    const fresh = (await run(stores, { scopes: ["acme"], text: "haken" })).bundles[0];
    expect(fresh?.head).toMatchObject({ age_days: 4, recheck: null, last_reviewed_at: "2026-11-01T07:00:00Z" });
  });

  it("line dates are days in the instance zone", async () => {
    const { stores, acme } = setup();
    addRule(acme, { status: "confirmed", saidAt: "2026-03-11T23:30:00Z" });
    expect((await run(stores, { scopes: ["acme"], text: "haken" })).bundles[0]?.line).toMatch(/^Rule from 2026-03-12:/);
  });
});

describe("search_log and cross-scope", () => {
  it("logs terms, variants, stages and the input hash, never the text", async () => {
    const { stores, acme } = setup();
    addRule(acme, { status: "confirmed", keywords: ["Haken", "schwarz"] });
    const res = await run(stores, { scopes: ["acme"], text: LEAD_TEXT });
    const row = acme.prepare("SELECT * FROM search_log WHERE id = ?").get(res.search_id) as Record<string, unknown>;
    expect(row).toMatchObject({
      operation: "search",
      outcome: 200,
      channel: "api",
      grant_id: "service:1",
      cross_scope: 0,
      input_sha256: createHash("sha256").update(LEAD_TEXT).digest("hex"),
    });
    expect(JSON.parse(String(row.refs))).toEqual(["rule/acme-0001@2"]);
    expect(JSON.parse(String(row.terms))).toEqual(res.query.terms);
    expect(JSON.parse(String(row.variants))).toEqual(res.query.variants);
    expect(JSON.parse(String(row.stages))).toEqual(res.stages);
    expect(JSON.stringify(row)).not.toContain(LEAD_TEXT);
  });

  it("searches each scope separately and interleaves by position", async () => {
    const { stores, acme, beta } = setup();
    addRule(acme, { status: "confirmed", keywords: ["haken", "haken", "haken"] });
    addRule(acme, { status: "confirmed" });
    addRule(beta, { scope: "beta", status: "confirmed", keywords: ["haken", "haken", "haken"] });
    addRule(beta, { scope: "beta", status: "confirmed" });

    const all = await run(stores, { scopes: ["beta", "acme"], cross_scope: true, text: "haken" });
    expect(all.scopes).toEqual(["beta", "acme"]);
    expect(all.bundles.map((b) => b.head.ref)).toEqual([
      "rule/beta-0001@2",
      "rule/acme-0001@2",
      "rule/beta-0002@2",
      "rule/acme-0002@2",
    ]);
    const cut = await run(stores, { scopes: ["acme", "beta"], cross_scope: true, text: "haken", limit: 3 });
    expect(cut.bundles.map((b) => b.head.scope)).toEqual(["acme", "beta", "acme"]);

    for (const [db, refs] of [
      [acme, ["rule/acme-0001@2", "rule/acme-0002@2"]],
      [beta, ["rule/beta-0001@2"]],
    ] as const) {
      const row = db.prepare("SELECT refs, cross_scope FROM search_log WHERE id = ?").get(cut.search_id) as {
        refs: string;
        cross_scope: number;
      };
      expect(row.cross_scope).toBe(1);
      expect(JSON.parse(row.refs)).toEqual(refs);
    }
  });

  it("logs a row in every scope even without hits", async () => {
    const { stores, acme, beta } = setup();
    const res = await run(stores, { scopes: ["acme", "beta"], cross_scope: true, text: "nichts" });
    for (const db of [acme, beta]) {
      expect(db.prepare("SELECT refs FROM search_log WHERE id = ?").get(res.search_id)).toEqual({ refs: "[]" });
    }
  });
});
