import { afterEach, describe, expect, it } from "vitest";
import { answerChars } from "../../src/mcp/tools/search-rules.js";
import { compactResponse, RELATED_TITLE_CHARS, SEARCH_COMPACT_MAX_CHARS } from "../../src/search/compact.js";
import { CompactSearchResponse, SearchResponse } from "../../src/search/schemas.js";
import { closeStores, type Stores } from "../support/db.js";
import { addRule, run, searchScopes } from "./support.js";
import { compactRuleHead } from "../support/heads.js";

const opened: Stores[] = [];
afterEach(() => {
  for (const stores of opened.splice(0)) closeStores(stores);
});

const SHARED = [{ kind: "product", name: "Haken RAL 9005", ref: null }];

async function threeRelated(): Promise<SearchResponse> {
  const { stores, acme } = searchScopes();
  opened.push(stores);
  for (let i = 1; i <= 3; i += 1) addRule(acme, { status: "confirmed", relations: SHARED, statement: `Ask for the delivery time of black hooks, series ${String(i)}.` });
  return run(stores, { scopes: ["acme"], text: "Haken Lieferzeit" });
}

describe("compactResponse", () => {
  it("keeps the first head even when nothing fits, without its refs and quote, and says so", async () => {
    const full = await threeRelated();
    const compact = CompactSearchResponse.parse(compactResponse(full, () => Number.MAX_SAFE_INTEGER, 1));
    expect(compact.bundles.map((b) => b.head.ref)).toEqual([full.bundles[0]?.head.ref]);
    const refs = full.bundles[0]?.groups.filter((g) => g.kind !== "source").reduce((n, g) => n + g.entries.length, 0);
    expect(compact.truncated).toEqual({ omitted: 2, omitted_refs: refs, quote_cut: true });
    expect(compactRuleHead(compact.bundles[0]).quote).toBe("");
    expect(compact.bundles[0]?.groups.flatMap((g) => g.refs)).toEqual([]);
    expect(compact.related).toEqual([]);
  });

  it("drops the source group and marks proposed entries by ref", async () => {
    const full = await threeRelated();
    const [first] = full.bundles;
    const group = first?.groups.find((g) => g.kind === "same-relation");
    const [entry] = group?.entries ?? [];
    if (entry === undefined) throw new Error("no same-relation entry");
    entry.proposed = true;
    const compact = compactResponse(full, () => 0);
    const [head] = compact.bundles;
    expect(head?.groups.map((g) => g.kind)).toEqual(["same-relation"]);
    expect(head?.groups[0]?.proposed_refs).toEqual([entry.ref]);
    expect(compact.bundles[1]?.groups[0]).not.toHaveProperty("proposed_refs");
    expect(compact.bundles[1]?.groups[0]).not.toHaveProperty("auto_adopted_refs");
    entry.auto_adopted = true;
    expect(CompactSearchResponse.parse(compactResponse(full, () => 0)).bundles[0]?.groups[0]?.auto_adopted_refs).toEqual([entry.ref]);
    expect(compact.truncated).toBeNull();
  });

  it("stays within the cap when foreign titles of the first bundle alone would exceed it (5 thread mails)", () => {
    const full = synthetic({ bundles: 10, kinds: ["thread"], title: "Hi. ".repeat(125) });
    let renders = 0;
    const compact = CompactSearchResponse.parse(
      compactResponse(full, (v) => {
        renders += 1;
        return answerChars(v);
      }),
    );
    expect(answerChars(compact)).toBeLessThanOrEqual(SEARCH_COMPACT_MAX_CHARS);
    expect(compact.bundles).toHaveLength(1);
    expect(compact.truncated?.omitted).toBe(9);
    expect(compact.truncated?.omitted_refs).toBeGreaterThan(0);
    for (const entry of compact.related) {
      expect(Array.from(entry.title)).toHaveLength(RELATED_TITLE_CHARS);
      expect(entry.title.endsWith("…")).toBe(true);
    }
    const named = compact.bundles.flatMap((b) => b.groups.flatMap((g) => g.refs));
    expect(compact.related.map((r) => r.ref)).toEqual(named);
    expect(renders).toBeLessThanOrEqual(20);
  });

  it("answers limit 50 with long titles in every group within the cap in a bounded number of renders", () => {
    const full = synthetic({ bundles: 50, kinds: ["thread", "attachment", "entity", "predecessor", "successor", "contradicts", "same-relation"], title: "s".repeat(3200) });
    let renders = 0;
    const compact = CompactSearchResponse.parse(
      compactResponse(full, (v) => {
        renders += 1;
        return answerChars(v);
      }),
    );
    expect(answerChars(compact)).toBeLessThanOrEqual(SEARCH_COMPACT_MAX_CHARS);
    expect(compact.bundles.length).toBeGreaterThanOrEqual(1);
    expect(renders).toBeLessThanOrEqual(30);
  });

  it("cuts the quote of the first head last, with an ellipsis, when the head alone is over the cap", () => {
    const full = synthetic({ bundles: 2, kinds: ["thread"], title: "Hi. ".repeat(125), quote: "Hi. ".repeat(500), statement: "Hi. ".repeat(125) });
    const compact = CompactSearchResponse.parse(compactResponse(full, answerChars));
    expect(answerChars(compact)).toBeLessThanOrEqual(SEARCH_COMPACT_MAX_CHARS);
    expect(compact.truncated).toMatchObject({ omitted: 1, omitted_refs: 5, quote_cut: true });
    expect(compactRuleHead(compact.bundles[0]).quote.endsWith("…")).toBe(true);
    expect(compact.bundles[0]?.head.title).toBe(full.bundles[0]?.head.title);
    expect(compact.bundles[0]?.line).toBe(full.bundles[0]?.line);
  });
});

/** A search answer at the proposal limits: statement ≤ 500, quote ≤ 2000, five entries per group. */
function synthetic(o: { bundles: number; kinds: string[]; title: string; quote?: string; statement?: string }): SearchResponse {
  const words = (n: number, seed: string): string => Array.from({ length: n }, (_, i) => `${seed}wort${String(i % 97)} ist hier. `).join("").slice(0, n);
  const statement = o.statement ?? words(500, "t");
  return SearchResponse.parse({
    coverage: "partial",
    not_connected: [],
    live: [],
    search_id: "00000000-0000-4000-8000-000000000000",
    scopes: ["support"],
    stages: { a: { state: "ran", duration_ms: 1, reason: null }, b: { state: "off", duration_ms: null, reason: null }, c: { state: "off", duration_ms: null, reason: null }, check: { state: "off", duration_ms: null, reason: null } },
    query: { terms: ["x"], variants: {} },
    abstained: null,
    bundles: Array.from({ length: o.bundles }, (_, b) => ({
      head: {
        ref: `rule/support-${String(1000 + b)}`,
        kind: "rule",
        date: "2026-11-01T00:00:00Z",
        title: statement,
        excerpt: null,
        link: null,
        scope: "support",
        status: "confirmed",
        unconfirmed: false,
        adoption: { kind: "person", at: "2026-11-01T00:00:00Z", source: `mail:m${String(b)}`, marking: null },
        valid_from: "2026-01-01",
        valid_until: null,
        expires_on: null,
        superseded_by: null,
        last_reviewed_at: "2026-11-01T00:00:00Z",
        age_days: 3,
        recheck: null,
        source: { kind: "mail", id: `m${String(b)}`, quote: o.quote ?? words(2000, "q"), timestamp: null, link: null },
        speaker: null,
        relations: [],
        rank: { a: 1, b: null, rrf: null, reranker: null },
        found_via: ["a"],
        coverage: 1,
        matched_terms: 1,
        evidence: { sources: 1, channels: ["mail"], confirmed_by: "person", last_evidence_at: "2026-11-01T00:00:00Z" },
        trust: { level: "confirmed", basis: "person", conflicts: [] },
        why_found: "matches a",
        entities: [],
      },
      groups: o.kinds.map((kind, g) => ({
        kind,
        count: 5,
        more: 0,
        entries: Array.from({ length: 5 }, (_, i) => ({
          ref: `source/mail-${String(b)}-${String(g)}-${String(i)}@example.org`,
          kind: "mail",
          date: "2026-11-01T00:00:00Z",
          title: o.title,
          excerpt: words(300, "x"),
          link: null,
          origin: "deterministic",
          proposed: false,
          adoption: null,
        })),
      })),
      line: `Rule from 2026-11-01: ${statement}`,
    })),
  });
}
