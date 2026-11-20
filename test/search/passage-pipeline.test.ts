import { describe, expect, it } from "vitest";
import { ENTRY_KINDS } from "../../src/contracts/kinds.js";
import { storeAndRefresh } from "../../src/decision/policy/source-refresh.js";
import { SourceRequest } from "../../src/domain/source-schemas.js";
import type { Db } from "../../src/db/connection.js";
import { jsonLogger } from "../../src/log.js";
import { compactResponse } from "../../src/search/compact.js";
import { feedbackScopes } from "../../src/search/feedback.js";
import { buildPassageBundle } from "../../src/search/passage-bundle.js";
import { passagePool } from "../../src/search/passage-search.js";
import { CompactSearchResponse, FeedbackRequest, type PassageHead } from "../../src/search/schemas.js";
import type { SearchStages } from "../../src/search/search.js";
import type { PassageOutcome, SearchStage, StageInput, StageOutcome } from "../../src/search/stage.js";
import { NOW } from "../support/db.js";
import { addRule, run, searchScopes, SETTINGS } from "./support.js";

/** Invented pages; heading paths and texts are what a Notion connector would store. */
const PAGE = "notion:4a4a4a4a-1b1b-4c2c-8d3d-5e5e5e5e5e5e";
const TOOLS = "notion:7c7c7c7c-2d2d-4e3e-9f4f-6a6a6a6a6a6a";
const EDITED = "2026-03-10T08:00:00.000Z";
const log = jsonLogger(() => undefined);

interface Segment {
  text: string;
  heading: string;
}

function storePage(db: Db, id: string, title: string, segments: Segment[], editedAt: string = EDITED): void {
  const request = SourceRequest.parse({
    scope: "acme",
    source: { kind: "notion", id, title, occurred_at: editedAt, sender: null, link: `https://www.notion.so/${title.toLowerCase()}` },
    segments: segments.map((s) => ({ start_s: 0, speaker: null, text: s.text, heading_path: [s.heading] })),
    attachments: [],
  });
  const stored = storeAndRefresh(db, request, { feeder: "connector:acme-notion", now: NOW, search: SETTINGS, approval: undefined, release: undefined, agentEmails: new Set<string>(), log });
  if (!stored.ok) throw new Error(stored.conflict);
}

const LAGER: Segment[] = [
  { heading: "Einkauf", text: "Einkauf" },
  { heading: "Einkauf", text: "Schwarze Haken nur über den Einkauf bestellen." },
  { heading: "Versand", text: "Versand" },
  { heading: "Versand", text: "Haken gehen mit der Spedition raus." },
];

function world() {
  const w = searchScopes();
  storePage(w.acme, PAGE, "Lager", LAGER);
  return w;
}

type Answer = Awaited<ReturnType<typeof run>>;
const passageHeads = (r: Answer): PassageHead[] => r.bundles.flatMap((b) => (b.head.kind === "passage" ? [b.head] : []));
const kinds = (r: Answer): string[] => r.bundles.map((b) => b.head.kind);

/** A stage b whose rule run finds nothing and whose passage run is the given one. */
function passageStageB(passages: (input: { scope: string; db: Db }) => Promise<PassageOutcome>): SearchStage & { timeoutMs: number } {
  return {
    name: "b",
    timeoutMs: 600_000,
    availability: () => null,
    readiness: () => "on",
    start: () => ({ run: () => Promise.resolve({ state: "ran", reason: null, candidates: [] }), passages }),
  };
}

/** A stage c that runs `during` and then scores every passage it is given at 0.9. */
function passageStageC(during: () => void): SearchStage & { timeoutMs: number } {
  return {
    name: "c",
    timeoutMs: 600_000,
    availability: () => null,
    readiness: () => "on",
    start: () => ({
      run: (input: StageInput): Promise<StageOutcome> => {
        during();
        return Promise.resolve({ state: "ran", reason: null, candidates: [], passages: (input.passages ?? []).map((p) => ({ ...p, score: 0.9 })) });
      },
    }),
  };
}

describe("a scope without Notion pages answers as before (D404)", () => {
  it("bundles and order equal the entries-only answer, in one scope and across two with a limit", async () => {
    const w = searchScopes();
    for (const db of [w.acme, w.beta]) {
      const scope = db === w.acme ? "acme" : "beta";
      addRule(db, { scope, status: "confirmed", statement: "Black hooks are out of stock until May.", keywords: ["haken"] });
      addRule(db, { scope, status: "confirmed", statement: "Hooks ship from the second warehouse.", keywords: ["haken", "versand"] });
      addRule(db, { scope, status: "confirmed", statement: "Ask before ordering more than ten hooks.", keywords: ["haken"] });
    }
    for (const body of [{ scopes: ["acme"], text: "Haken", limit: 2 }, { scopes: ["acme", "beta"], text: "Haken", limit: 3 }]) {
      const plain = await run(w.stores, body);
      const entriesOnly = await run(w.stores, { ...body, kinds: [...ENTRY_KINDS] });
      expect(plain.bundles, JSON.stringify(body)).toEqual(entriesOnly.bundles);
      expect(plain.bundles).toHaveLength(body.limit);
      expect(passageHeads(plain)).toEqual([]);
    }
  });

  it("with a page, `limit` counts entries and passages together, the entry first", async () => {
    const w = world();
    addRule(w.acme, { status: "confirmed", statement: "Black hooks are out of stock until May.", keywords: ["haken"] });
    addRule(w.acme, { status: "confirmed", statement: "Ask before ordering more than ten hooks.", keywords: ["haken"] });
    expect(kinds(await run(w.stores, { scopes: ["acme"], text: "Haken", limit: 1 }))).toEqual(["rule"]);
    expect(kinds(await run(w.stores, { scopes: ["acme"], text: "Haken", limit: 2 }))).toEqual(["rule", "passage"]);
    expect(kinds(await run(w.stores, { scopes: ["acme"], text: "Haken", limit: 3 }))).toEqual(["rule", "passage", "rule"]);
  });
});

describe("stage b over passages (D403/D404)", () => {
  function twoPages() {
    const w = world();
    storePage(w.acme, TOOLS, "Werkzeug", [
      { heading: "Regal", text: "Regal" },
      { heading: "Regal", text: "Schraubendreher liegen im Regal drei." },
    ]);
    const tools = w.acme.prepare("SELECT seq, version, passage_no AS passageNo FROM passage WHERE source_id = ? ORDER BY passage_no LIMIT 1").get(TOOLS) as { seq: number; version: number; passageNo: number };
    return { ...w, tools };
  }

  it("a passage only stage b found heads its page, found via semantic with its cosine as rank b", async () => {
    const w = twoPages();
    const a = await run(w.stores, { scopes: ["acme"], text: "Spedition" });
    expect(passageHeads(a).map((h) => h.source.id)).toEqual([PAGE]);
    const b = passageStageB(({ scope }) => Promise.resolve({ state: "ran", reason: null, passages: [{ scope, sourceId: TOOLS, ...w.tools, score: 0.81 }] }));
    const stages: SearchStages = { b, c: null };
    const r = await run(w.stores, { scopes: ["acme"], text: "Spedition" }, NOW, SETTINGS, stages);
    const tools = passageHeads(r).find((h) => h.source.id === TOOLS);
    expect(tools?.found_via).toContain("semantic");
    expect(tools?.rank.b).toBe(0.81);
    expect(tools?.rank.a).toBeNull();
    expect(passageHeads(r).some((h) => h.source.id === PAGE)).toBe(true);
    expect(r.stages.b).toMatchObject({ state: "ran", reason: null });
  });

  it("an error or a failure in the passage run keeps stage a's passages and names the reason", async () => {
    const w = twoPages();
    const failures: [string, SearchStage][] = [
      ["passages: internal error", passageStageB(() => Promise.reject(new Error("SQLITE_BUSY")))],
      ["passages: index empty: 0 of 3 passages embedded, indexing in background", passageStageB(() => Promise.resolve({ state: "failed", reason: "index empty: 0 of 3 passages embedded, indexing in background" }))],
    ];
    for (const [reason, b] of failures) {
      const r = await run(w.stores, { scopes: ["acme"], text: "Spedition" }, NOW, SETTINGS, { b, c: null });
      expect(passageHeads(r).map((h) => h.source.id), reason).toEqual([PAGE]);
      expect(r.stages.b, reason).toMatchObject({ state: "ran", reason });
    }
  });
});

describe("min_coverage on passages without stage c", () => {
  it("drops a passage below min_coverage and keeps it at its own coverage", async () => {
    const w = world();
    const body = { scopes: ["acme"], text: "Spedition Kaffeemaschine" };
    const open = await run(w.stores, body);
    const coverage = passageHeads(open)[0]?.coverage ?? 0;
    expect(coverage).toBeGreaterThan(0);
    expect(coverage).toBeLessThan(0.9);
    const strict = await run(w.stores, body, NOW, { ...SETTINGS, minCoverage: 0.9 });
    expect(strict.bundles).toEqual([]);
    expect(strict.abstained).toEqual({ reason: "below-min-coverage", best_coverage: coverage, min_coverage: 0.9 });
    const exact = await run(w.stores, body, NOW, { ...SETTINGS, minCoverage: coverage });
    expect(passageHeads(exact)).toHaveLength(1);
  });
});

describe("a new page version between search and bundling", () => {
  const NEWER: Segment[] = [
    { heading: "Versand", text: "Versand" },
    { heading: "Versand", text: "Haken gehen jetzt mit der Post raus." },
  ];
  const visibility = { today: "2026-11-09", asOf: null, includeProposals: false };

  it("buildPassageBundle gives null for a hit of the replaced version", () => {
    const w = world();
    const pool = passagePool(w.acme, SETTINGS.lexical, { text: "Spedition", terms: undefined, day: visibility.today }, null);
    const [hit] = pool.heads;
    if (hit === undefined) throw new Error("no passage hit");
    const head = { hit, rankA: null, rankB: null, rankRrf: null, rankReranker: null };
    const ctx = { scope: "acme", zone: "Europe/Berlin", now: NOW, visibility, others: [], headRules: new Set<string>(), check: { state: "unchecked", reason: "off" } as const };
    expect(buildPassageBundle(w.acme, head, ctx)?.head.ref).toBe(`source/${PAGE}@1#${String(hit.passageNo)}`);
    storePage(w.acme, PAGE, "Lager", NEWER, "2026-03-20T08:00:00.000Z");
    expect(buildPassageBundle(w.acme, head, ctx)).toBeNull();
  });

  it("the answer leaves the head out when the page changes while stage c runs", async () => {
    const w = world();
    const c = passageStageC(() => {
      storePage(w.acme, PAGE, "Lager", NEWER, "2026-03-20T08:00:00.000Z");
    });
    const r = await run(w.stores, { scopes: ["acme"], text: "Spedition" }, NOW, SETTINGS, { b: null, c });
    expect(r.stages.c.state).toBe("ran");
    expect(passageHeads(r)).toEqual([]);
  });
});

describe("the compact form under the size cap", () => {
  it("cuts the text of a leading passage with an ellipsis and sets quote_cut", async () => {
    const w = searchScopes();
    const long = `Haken gehen mit der Spedition raus. ${"Die Paletten werden vorher gewogen und beschriftet. ".repeat(8)}`.trim();
    storePage(w.acme, PAGE, "Lager", [{ heading: "Versand", text: "Versand" }, { heading: "Versand", text: long }]);
    const full = await run(w.stores, { scopes: ["acme"], text: "Spedition" });
    const size = (v: unknown): number => JSON.stringify(v).length;
    const whole = compactResponse(full, size);
    expect(whole.truncated).toBeNull();
    const cap = size(whole) - 100;
    const compact = CompactSearchResponse.parse(compactResponse(full, size, cap));
    const head = compact.bundles[0]?.head;
    if (head?.kind !== "passage") throw new Error("no passage head");
    expect(size(compact)).toBeLessThanOrEqual(cap);
    expect(head.text.endsWith("…")).toBe(true);
    expect(`Versand\n${long}`.startsWith(head.text.slice(0, -1))).toBe(true);
    expect(compact.truncated).toMatchObject({ quote_cut: true });
  });
});

describe("feedback on passages and entries", () => {
  const passage = `source/${PAGE}@1#2`;

  it("a passage needs its scope, an entry must not name one", () => {
    expect(FeedbackRequest.safeParse({ bundles: [{ ref: passage, verdict: "relevant" }], missing: [] }).success).toBe(false);
    expect(FeedbackRequest.safeParse({ bundles: [{ ref: "rule/acme-0001@2", scope: "acme", verdict: "relevant" }], missing: [] }).success).toBe(false);
    expect(FeedbackRequest.safeParse({ bundles: [{ ref: passage, scope: "beta", verdict: "irrelevant" }, { ref: "rule/acme-0001@2", verdict: "relevant" }], missing: [] }).success).toBe(true);
  });

  it("feedbackScopes takes the scope a passage item names", () => {
    const request = FeedbackRequest.parse({ bundles: [{ ref: passage, scope: "beta", verdict: "irrelevant" }, { ref: "rule/acme-0001@2", verdict: "relevant" }], missing: ["rule/gamma-0004"] });
    expect(feedbackScopes(request)).toEqual(["beta", "acme", "gamma"]);
  });
});
