import { performance } from "node:perf_hooks";
import { describe, expect, it } from "vitest";
import type { RerankerConfig } from "../../src/config/file.js";
import { storeAndRefresh } from "../../src/decision/policy/source-refresh.js";
import { SourceRequest } from "../../src/domain/source-schemas.js";
import { jsonLogger } from "../../src/log.js";
import { compactResponse } from "../../src/search/compact.js";
import { storeFeedback } from "../../src/search/feedback.js";
import { jevClient } from "../../src/search/rerank/jev-client.js";
import { RerankStage } from "../../src/search/rerank/stage-c.js";
import { CompactSearchResponse, FeedbackRequest } from "../../src/search/schemas.js";
import type { PassageCheck, PassageCheckResult, SearchStages } from "../../src/search/search.js";
import { notionConnector } from "../../src/connectors/notion/connector.js";
import { passageCheck } from "../../src/connectors/runtime/check.js";
import { pendingOf, saveItem } from "../../src/connectors/runtime/state.js";
import type { IngestConnectorConfig } from "../../src/config/memory/connectors.js";
import type { GrantKind } from "../../src/db/ops-store.js";
import { FakeNotion, TOKEN } from "../memory/sources/fake-notion.js";
import { annotateForeign, resultUnits } from "../../src/security/model-output.js";
import { insert, NOW } from "../support/db.js";
import { tombstone } from "../support/redaction.js";
import { API_KEY, answerWith, FakeJev } from "./rerank/fake-jev.js";
import { addRule, CALLER, run, searchScopes, SETTINGS } from "./support.js";
import { CHECKED_AT, EDITED, fakeCheck, fourPages, log, loggedCheck, PAGE, PAGES, passageHeads, storePage, withCheck } from "./passage-fixtures.js";

function world() {
  const w = searchScopes();
  const request = SourceRequest.parse({
    scope: "acme",
    source: { kind: "notion", id: PAGE, title: "Lager", occurred_at: EDITED, sender: null, link: "https://www.notion.so/lager" },
    segments: [
      { start_s: 0, speaker: null, text: "Einkauf", heading_path: ["Einkauf"] },
      { start_s: 0, speaker: null, text: "Schwarze Haken nur über den Einkauf bestellen.", heading_path: ["Einkauf"] },
      { start_s: 0, speaker: null, text: "Versand", heading_path: ["Versand"] },
      { start_s: 0, speaker: null, text: "Haken gehen mit der Spedition raus.", heading_path: ["Versand"] },
    ],
    attachments: [],
  });
  const stored = storeAndRefresh(w.acme, request, { feeder: "connector:acme-notion", now: NOW, search: SETTINGS, approval: undefined, release: undefined, agentEmails: new Set<string>(), log });
  if (!stored.ok) throw new Error(stored.conflict);
  return w;
}

describe("passage heads in the answer (D404)", () => {
  it("one head per page with its text, heading path, link and an unchecked freshness; the other hit is a group", async () => {
    const w = world();
    const r = await run(w.stores, { scopes: ["acme"], text: "Haken" });
    const heads = passageHeads(r);
    expect(heads).toHaveLength(1);
    const [head] = heads;
    expect(head).toMatchObject({
      kind: "passage",
      scope: "acme",
      title: "Lager",
      link: "https://www.notion.so/lager",
      date: EDITED,
      source: { kind: "notion", id: PAGE, version: 1 },
      freshness: { state: "unchecked", edited_at: EDITED, checked_at: null, reason: "off" },
    });
    expect(head?.ref).toMatch(new RegExp(`^source/${PAGE}@1#[12]$`));
    const bundle = r.bundles.find((b) => b.head.kind === "passage");
    expect(bundle?.groups.map((g) => [g.kind, g.count])).toEqual([["passage", 1]]);
    expect(bundle?.line).toMatch(/^Notion passage from 2026-03-10: Lager — with 1 more passage; unchecked, edited \d+ days ago$/);
    expect(JSON.parse(w.acme.prepare("SELECT refs FROM search_log WHERE id = ?").pluck().get(r.search_id) as string)).toContain(head?.ref);
  });

  it("an entry resting on the page is its group source, unless it heads a bundle of its own", async () => {
    const w = world();
    addRule(w.acme, { status: "confirmed", sourceId: PAGE, timestampS: null, statement: "Bestellungen gehen über den Einkauf.", keywords: ["bestellung"], quote: "Schwarze Haken nur über den Einkauf bestellen." });
    const r = await run(w.stores, { scopes: ["acme"], text: "Spedition" });
    const bundle = r.bundles.find((b) => b.head.kind === "passage");
    expect(bundle?.groups.find((g) => g.kind === "source")?.entries.map((e) => e.ref)).toEqual(["rule/acme-0001@2"]);
    const both = await run(w.stores, { scopes: ["acme"], text: "Einkauf" });
    const withRule = both.bundles.find((b) => b.head.kind === "passage");
    expect(both.bundles.some((b) => b.head.ref === "rule/acme-0001@2")).toBe(true);
    expect(withRule?.groups.some((g) => g.kind === "source")).toBe(false);
  });

  it("no passages where the request narrows to entries, or the search serves a message", async () => {
    const w = world();
    for (const narrow of [{ kinds: ["rule"] }, { as_of: "2026-03-11" }, { relation: { kind: "product", name: "Haken" } }, { purpose: "message" }]) {
      expect(passageHeads(await run(w.stores, { scopes: ["acme"], text: "Haken", ...narrow })), JSON.stringify(narrow)).toEqual([]);
    }
    expect(passageHeads(await run(w.stores, { scopes: ["acme"], text: "Haken", kinds: ["passage"] }))).toHaveLength(1);
  });

  it("a redacted page heads nothing", async () => {
    const w = world();
    insert(w.acme, "redaction", { seq: 1, id: "acme-t0001", target: `source/${PAGE}`, category: "other", decided_by: "person:1", decided_by_identity: "p@example.org", redacted_at: "2026-03-12T11:00:00Z" });
    expect(passageHeads(await run(w.stores, { scopes: ["acme"], text: "Haken" }))).toEqual([]);
  });

  it("the compact form keeps the passage, and the model text frames its title, heading path and text as foreign", async () => {
    const w = world();
    const full = await run(w.stores, { scopes: ["acme"], text: "Spedition" });
    const compact = CompactSearchResponse.parse(compactResponse(full, (v) => JSON.stringify(v).length));
    const head = compact.bundles[0]?.head;
    expect(head).toMatchObject({ kind: "passage", heading_path: ["Versand"], text: "Versand\nHaken gehen mit der Spedition raus.", freshness: { state: "unchecked" } });
    const units = resultUnits(annotateForeign(compact));
    for (const foreign of ["Haken gehen mit der Spedition raus.", "Lager"]) {
      const holding = units.filter((u) => u.text.includes(foreign));
      expect(holding.length, foreign).toBeGreaterThan(0);
      expect(holding.every((u) => u.provenance.kind === "untrusted"), foreign).toBe(true);
    }
    expect(units.some((u) => u.provenance.kind === "groundnote" && u.text.includes(`ref: ${head?.ref ?? "?"}`))).toBe(true);
  });

  it("feedback on a passage names its scope and is stored under the passage ref", async () => {
    const w = world();
    const r = await run(w.stores, { scopes: ["acme"], text: "Spedition" });
    const ref = passageHeads(r)[0]?.ref ?? "";
    const request = FeedbackRequest.parse({ bundles: [{ ref, scope: "acme", verdict: "relevant" }], missing: [] });
    expect(storeFeedback({ scopes: w.stores.scopes, now: () => NOW }, "service:1", r.search_id, request)).toEqual({ kind: "stored", stored: 1 });
    expect(w.acme.prepare("SELECT ref, verdict FROM feedback").all()).toEqual([{ ref, verdict: "relevant" }]);
    expect(FeedbackRequest.safeParse({ bundles: [{ ref, verdict: "relevant" }], missing: [] }).success).toBe(false);
  });
});

const ON: RerankerConfig = { enabled: true, provider: "typesafe", model: "jev-1.14.0", monthly_cap_usd: 5, monthly_cap_usd_per_grant: 1, monthly_cap_usd_agents: 1, timeout_ms: 600_000, threshold: 0.5, threshold_proactive: 0.5 };

describe("passages in stage c (D405)", () => {
  it("scores passage heads in the same call as the entries and orders both by score; below the threshold a passage drops", async () => {
    const w = world();
    addRule(w.acme, { status: "confirmed", statement: "Black hooks are out of stock until May.", keywords: ["haken"] });
    const jev = new FakeJev([answerWith((text) => (text.includes("Spedition") ? 0.9 : text.startsWith("Black") ? 0.7 : 0.1))]);
    const client = jevClient({ apiKey: API_KEY, model: "jev-1.14.0", fetch: jev.fetch, now: () => performance.now() });
    const stages: SearchStages = { b: null, c: new RerankStage({ reranker: ON, scopes: [{ name: "acme", reranker: true, providers_allowed: ["typesafe"] }], client, ops: w.stores.ops, zone: "Europe/Berlin", now: () => NOW, log }) };
    const r = await run(w.stores, { scopes: ["acme"], text: "Haken" }, NOW, SETTINGS, stages);
    expect(jev.calls).toHaveLength(1);
    expect(jev.calls[0]?.body).toContain("Lager › Versand\\nVersand\\nHaken gehen mit der Spedition raus.");
    expect(r.bundles.map((b) => [b.head.kind, b.head.rank.reranker])).toEqual([
      ["passage", 0.9],
      ["rule", 0.7],
    ]);
  });
  it("under search_order pool keeps the same heads, entry and passage in turn as without c (stages-b-c.md §17, T7)", async () => {
    const w = world();
    addRule(w.acme, { status: "confirmed", statement: "Black hooks are out of stock until May.", keywords: ["haken"] });
    const answer = async (search_order: "reranker" | "pool") => {
      const jev = new FakeJev([answerWith((text) => (text.includes("Spedition") ? 0.9 : text.startsWith("Black") ? 0.7 : 0.1))]);
      const client = jevClient({ apiKey: API_KEY, model: "jev-1.14.0", fetch: jev.fetch, now: () => performance.now() });
      const stages: SearchStages = { b: null, c: new RerankStage({ reranker: ON, scopes: [{ name: "acme", reranker: true, search_order, providers_allowed: ["typesafe"] }], client, ops: w.stores.ops, zone: "Europe/Berlin", now: () => NOW, log }) };
      return run(w.stores, { scopes: ["acme"], text: "Haken" }, NOW, SETTINGS, stages);
    };
    const plain = await run(w.stores, { scopes: ["acme"], text: "Haken" });
    const reranker = await answer("reranker");
    const pool = await answer("pool");
    const heads = (r: Awaited<ReturnType<typeof run>>) => r.bundles.map((b) => [b.head.kind, b.head.ref, b.head.rank.reranker]);
    expect(plain.bundles.map((b) => b.head.kind)).toEqual(["rule", "passage"]);
    expect(heads(pool)).toEqual([heads(reranker)[1], heads(reranker)[0]]);
    expect(heads(pool).map(([kind, , score]) => [kind, score])).toEqual([
      ["rule", 0.7],
      ["passage", 0.9],
    ]);
    expect(pool.coverage).toBe(reranker.coverage);
  });
  it("c's order at limit 1 delivers the passage alone: no verdict call, coverage from its score (stages-b-c.md §17.10, R12)", async () => {
    const w = world();
    addRule(w.acme, { status: "confirmed", statement: "Black hooks are out of stock until May.", keywords: ["haken"] });
    const verdict = { kind: "json", body: { answers: { "0": { noul: 0.1 } }, usage: { input_tokens: 10, output_tokens: 1 } } } as const;
    const jev = new FakeJev([answerWith((text) => (text.includes("Spedition") ? 0.9 : text.startsWith("Black") ? 0.7 : 0.1)), verdict]);
    const client = jevClient({ apiKey: API_KEY, model: "jev-1.14.0", fetch: jev.fetch, now: () => performance.now() });
    const stages: SearchStages = { b: null, c: new RerankStage({ reranker: ON, scopes: [{ name: "acme", reranker: true, providers_allowed: ["typesafe"] }], client, asker: client, ops: w.stores.ops, zone: "Europe/Berlin", now: () => NOW, log }) };
    const r = await run(w.stores, { scopes: ["acme"], text: "Haken", limit: 1 }, NOW, SETTINGS, stages);
    expect(r.bundles.map((b) => [b.head.kind, b.head.rank.reranker])).toEqual([["passage", 0.9]]);
    // the verdict never judges passages, and the rule at 0.7 is not delivered: no second call, nothing holds the claim down
    expect(jev.calls).toHaveLength(1);
    expect(r.coverage).toBe("covered");
  });
  it("a passage whose page was erased between the 429 and the retry sends no retry: c fails, a+b stays (D472)", async () => {
    const w = world();
    const jev = new FakeJev([
      () => {
        tombstone(w.acme, `source/${PAGE}`);
        return { kind: "text", status: 429, body: "", headers: { "Retry-After": "0" } };
      },
      answerWith(() => 0.9),
    ]);
    const client = jevClient({ apiKey: API_KEY, model: "jev-1.14.0", fetch: jev.fetch, now: () => performance.now() });
    const stages: SearchStages = { b: null, c: new RerankStage({ reranker: ON, scopes: [{ name: "acme", reranker: true, providers_allowed: ["typesafe"] }], client, ops: w.stores.ops, zone: "Europe/Berlin", now: () => NOW, log }) };
    const r = await run(w.stores, { scopes: ["acme"], text: "Haken" }, NOW, SETTINGS, stages);
    expect(r.stages.c).toMatchObject({ state: "failed", reason: "withdrawn before sending" });
    expect(jev.calls).toHaveLength(1);
  });

  it("a passage with a secret never goes to the judge: it stays behind the scored heads unscored, and the log counts it (D406)", async () => {
    const w = world();
    const vault = SourceRequest.parse({
      scope: "acme",
      source: { kind: "notion", id: "notion:7c7c7c7c-2d2d-4e3e-9f4f-6a6a6a6a6a6a", title: "Zugänge", occurred_at: EDITED, sender: null, link: null },
      segments: [{ start_s: 0, speaker: null, text: "Das Passwort für den Haken-Shop im Lager lautet Hund1234!" }],
      attachments: [],
    });
    const stored = storeAndRefresh(w.acme, vault, { feeder: "connector:acme-notion", now: NOW, search: SETTINGS, approval: undefined, release: undefined, agentEmails: new Set<string>(), log });
    if (!stored.ok) throw new Error(stored.conflict);
    const jev = new FakeJev([answerWith(() => 0.9)]);
    const client = jevClient({ apiKey: API_KEY, model: "jev-1.14.0", fetch: jev.fetch, now: () => performance.now() });
    const stages: SearchStages = { b: null, c: new RerankStage({ reranker: ON, scopes: [{ name: "acme", reranker: true, providers_allowed: ["typesafe"] }], client, ops: w.stores.ops, zone: "Europe/Berlin", now: () => NOW, log }) };
    const lines: string[] = [];
    const r = await run(w.stores, { scopes: ["acme"], text: "Haken" }, NOW, SETTINGS, stages, { log: jsonLogger((line) => lines.push(line)) });
    expect(jev.calls).toHaveLength(1);
    expect(jev.calls[0]?.body).not.toContain("Hund1234");
    expect(r.bundles.map((b) => [b.head.kind === "passage" ? b.head.title : b.head.kind, b.head.rank.reranker])).toEqual([
      ["Lager", 0.9],
      ["Zugänge", null],
    ]);
    const withheld = lines.filter((line) => line.includes("reranker-passages-withheld"));
    expect(withheld).toHaveLength(1);
    expect(withheld[0]).not.toMatch(/Hund1234|Zugänge|Passwort/);
    expect(JSON.parse(withheld[0] ?? "{}")).toMatchObject({ scope: "acme", count: 1, reason: "secret" });
  });

  it("with every passage withheld and no entry, nothing goes to the judge and the passage still answers", async () => {
    const { stores, acme } = searchScopes();
    const vault = SourceRequest.parse({
      scope: "acme",
      source: { kind: "notion", id: "notion:7c7c7c7c-2d2d-4e3e-9f4f-6a6a6a6a6a6a", title: "Zugänge", occurred_at: EDITED, sender: null, link: null },
      segments: [{ start_s: 0, speaker: null, text: "Das Passwort für den Haken-Shop im Lager lautet Hund1234!" }],
      attachments: [],
    });
    const stored = storeAndRefresh(acme, vault, { feeder: "connector:acme-notion", now: NOW, search: SETTINGS, approval: undefined, release: undefined, agentEmails: new Set<string>(), log });
    if (!stored.ok) throw new Error(stored.conflict);
    const jev = new FakeJev([]);
    const client = jevClient({ apiKey: API_KEY, model: "jev-1.14.0", fetch: jev.fetch, now: () => performance.now() });
    const stages: SearchStages = { b: null, c: new RerankStage({ reranker: ON, scopes: [{ name: "acme", reranker: true, providers_allowed: ["typesafe"] }], client, ops: stores.ops, zone: "Europe/Berlin", now: () => NOW, log }) };
    const r = await run(stores, { scopes: ["acme"], text: "Haken" }, NOW, SETTINGS, stages);
    expect(jev.calls).toHaveLength(0);
    expect(r.stages.c).toMatchObject({ state: "ran", reason: "nothing to rerank" });
    expect(r.bundles.map((b) => [b.head.kind, b.head.rank.reranker])).toEqual([["passage", null]]);
    const strict = await run(stores, { scopes: ["acme"], text: "Haken Spedition" }, NOW, { ...SETTINGS, minCoverage: 1 }, stages);
    expect(strict.bundles).toEqual([]);
    expect(strict.abstained?.reason).toBe("below-min-coverage");
  });
});

describe("the check before quoting (D408)", () => {
  it("checks the first three passage heads in answer order with their feeder; the fourth stays unchecked beyond the limit", async () => {
    const w = fourPages();
    const port = fakeCheck(() => ({ state: "checked", checked_at: CHECKED_AT }));
    const r = await run(w.stores, { scopes: ["acme"], text: "Haken" }, NOW, SETTINGS, undefined, { output: withCheck(port) });
    const heads = passageHeads(r);
    expect(heads).toHaveLength(4);
    expect(port.asked).toHaveLength(1);
    expect(port.asked[0]).toEqual(heads.slice(0, 3).map((h) => ({ scope: "acme", sourceId: h.source.id, feeder: "connector:acme-notion" })));
    expect(heads.map((h) => h.freshness)).toEqual([
      ...heads.slice(0, 3).map(() => ({ state: "checked", edited_at: EDITED, checked_at: CHECKED_AT, reason: null })),
      { state: "unchecked", edited_at: EDITED, checked_at: null, reason: "beyond-limit" },
    ]);
    const lines = r.bundles.filter((b) => b.head.kind === "passage").map((b) => b.line);
    expect(lines[0]).toMatch(/; checked, edited \d+ days ago$/);
    expect(lines[3]).toMatch(/; unchecked, edited \d+ days ago$/);
    expect(r.stages.check).toMatchObject({ state: "ran", reason: null });
    expect(r.stages.check.duration_ms).toEqual(expect.any(Number));
    expect(loggedCheck(w, r.search_id)).toMatchObject({ state: "ran", reason: null });
  });

  it("says a stale page changed since and points to its link, a failed check its code", async () => {
    const w = fourPages();
    const answers: Record<string, PassageCheckResult> = { [`notion:${PAGES[0] ?? ""}`]: { state: "stale", checked_at: CHECKED_AT } };
    const port = fakeCheck((head) => answers[head.sourceId] ?? { state: "failed", reason: "http-502" });
    const r = await run(w.stores, { scopes: ["acme"], text: "Haken Regal 1" }, NOW, SETTINGS, undefined, { output: withCheck(port) });
    const bundles = r.bundles.filter((b) => b.head.kind === "passage");
    const stale = bundles.find((b) => b.head.kind === "passage" && b.head.source.id === `notion:${PAGES[0] ?? ""}`);
    expect(stale?.head).toMatchObject({ freshness: { state: "stale", edited_at: EDITED, checked_at: CHECKED_AT, reason: null } });
    expect(stale?.line).toMatch(/^Notion passage from 2026-03-10: Seite 1; changed in Notion since, see the link$/);
    const failed = bundles.find((b) => b.head.kind === "passage" && b.head.freshness.state === "failed");
    expect(failed?.head).toMatchObject({ freshness: { state: "failed", checked_at: null, reason: "http-502" } });
    expect(failed?.line).toMatch(/; check failed \(http-502\), edited \d+ days ago$/);
    expect(r.stages.check.state).toBe("ran");
  });

  it("without a link, a stale line names no link", async () => {
    const w = searchScopes();
    storePage(w, PAGES[0] ?? "", "Ohne Link", "Haken ohne Link.", null);
    const port = fakeCheck(() => ({ state: "stale", checked_at: CHECKED_AT }));
    const r = await run(w.stores, { scopes: ["acme"], text: "Haken" }, NOW, SETTINGS, undefined, { output: withCheck(port) });
    expect(r.bundles[0]?.line).toMatch(/; changed in Notion since$/);
  });

  it("keeps the heads a port answered by its limit, though it reports the rest as timeout only then", async () => {
    const w = fourPages();
    const port: PassageCheck = {
      limit: 2,
      timeoutMs: 200,
      // Like the real check: it settles at the abort and answers after its own bookkeeping, a chain of awaits rather
      // than a timer, so its answer never depends on how the timers of a loaded runner come due.
      check: (heads, signal) =>
        new Promise((resolve) => {
          const answer = (): void => {
            resolve(heads.map((_h, i) => (i === 0 ? { state: "checked", checked_at: CHECKED_AT } : { state: "failed", reason: "timeout" })));
          };
          signal.addEventListener(
            "abort",
            () => {
              queueMicrotask(answer);
            },
            { once: true },
          );
        }),
    };
    const r = await run(w.stores, { scopes: ["acme"], text: "Haken" }, NOW, SETTINGS, undefined, { output: withCheck(port) });
    expect(passageHeads(r).map((h) => (h.freshness.reason === null ? h.freshness.state : `${h.freshness.state}:${h.freshness.reason}`))).toEqual(["checked", "failed:timeout", "unchecked:beyond-limit", "unchecked:beyond-limit"]);
    expect(r.stages.check).toMatchObject({ state: "ran", reason: null });
  });

  it("keeps that answer though the event loop stalls past both deadlines while an earlier search waits too", async () => {
    const w = fourPages();
    let began = (): void => undefined;
    const earlierAsked = new Promise<void>((resolve) => {
      began = resolve;
    });
    const port = (asked: () => void): PassageCheck => ({
      limit: 2,
      timeoutMs: 100,
      check: (heads, signal) => {
        asked();
        return new Promise((resolve) => {
          signal.addEventListener(
            "abort",
            () => {
              queueMicrotask(() => {
                resolve(heads.map((_h, i) => (i === 0 ? { state: "checked", checked_at: CHECKED_AT } : { state: "failed", reason: "timeout" })));
              });
            },
            { once: true },
          );
        });
      },
    });
    const earlier = run(w.stores, { scopes: ["acme"], text: "Haken" }, NOW, SETTINGS, undefined, { output: withCheck(port(began)) });
    await earlierAsked;
    // More than the grace later, so every timer of the earlier search falls due before the same timer of this one.
    await new Promise((resolve) => {
      setTimeout(resolve, 110);
    });
    // A starved runner that does not schedule the process past timeoutMs and the grace. Only a stalled loop makes
    // timers fall due in one pass; Atomics.wait holds it without spinning, for timeoutMs + grace + 20 ms.
    const stall = (): void => {
      queueMicrotask(() => {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 220);
      });
    };
    const later = run(w.stores, { scopes: ["acme"], text: "Haken" }, NOW, SETTINGS, undefined, { output: withCheck(port(stall)) });
    for (const r of await Promise.all([earlier, later])) {
      expect(passageHeads(r).map((h) => (h.freshness.reason === null ? h.freshness.state : `${h.freshness.state}:${h.freshness.reason}`))).toEqual(["checked", "failed:timeout", "unchecked:beyond-limit", "unchecked:beyond-limit"]);
    }
  });

  it("drops a head whose page is redacted while the check waits", async () => {
    const w = fourPages();
    const port = fakeCheck((head) => {
      if (head.sourceId === `notion:${PAGES[0] ?? ""}`) {
        insert(w.acme, "redaction", { seq: 1, id: "acme-t0001", target: `source/${head.sourceId}`, category: "other", decided_by: "person:1", decided_by_identity: "p@example.org", redacted_at: "2026-03-12T11:00:00Z" });
      }
      return { state: "checked", checked_at: CHECKED_AT };
    });
    const r = await run(w.stores, { scopes: ["acme"], text: "Haken" }, NOW, SETTINGS, undefined, { output: withCheck(port) });
    expect(port.asked[0]?.map((h) => h.sourceId)).toContain(`notion:${PAGES[0] ?? ""}`);
    expect(passageHeads(r).map((h) => h.source.id)).not.toContain(`notion:${PAGES[0] ?? ""}`);
    expect(passageHeads(r)).toHaveLength(3);
  });

  it("says a page edited moments before its read is not yet confirmed", async () => {
    const w = fourPages();
    const port = fakeCheck(() => ({ state: "unchecked", reason: "settling" }));
    const r = await run(w.stores, { scopes: ["acme"], text: "Haken" }, NOW, SETTINGS, undefined, { output: withCheck(port) });
    const [first] = r.bundles.filter((b) => b.head.kind === "passage");
    expect(first?.head).toMatchObject({ freshness: { state: "unchecked", edited_at: EDITED, checked_at: null, reason: "settling" } });
    expect(first?.line).toMatch(/; not yet confirmed, edited \d+ days ago$/);
    expect(r.stages.check).toMatchObject({ state: "ran", reason: null });
  });

  it("calls a check that only hit its budget budget", async () => {
    const w = fourPages();
    const r = await run(w.stores, { scopes: ["acme"], text: "Haken" }, NOW, SETTINGS, undefined, { output: withCheck(fakeCheck(() => ({ state: "failed", reason: "budget" }))) });
    expect(r.stages.check).toMatchObject({ state: "budget", reason: "budget" });
  });

  it("is off without a port or with k = 0, and skipped for a search serving a message or without a passage head", async () => {
    const w = fourPages();
    const none = await run(w.stores, { scopes: ["acme"], text: "Haken" });
    expect(passageHeads(none).every((h) => h.freshness.state === "unchecked" && h.freshness.reason === "off")).toBe(true);
    expect(none.stages.check).toEqual({ state: "off", duration_ms: null, reason: "not available" });
    expect(loggedCheck(w, none.search_id)).toEqual({ state: "off", duration_ms: null, reason: "not available" });
    const zero = fakeCheck(() => ({ state: "checked", checked_at: CHECKED_AT }), 0);
    const off = await run(w.stores, { scopes: ["acme"], text: "Haken" }, NOW, SETTINGS, undefined, { output: withCheck(zero) });
    expect(passageHeads(off).every((h) => h.freshness.state === "unchecked" && h.freshness.reason === "off")).toBe(true);
    expect(off.stages.check).toEqual({ state: "off", duration_ms: null, reason: "disabled in config" });
    const port = fakeCheck(() => ({ state: "checked", checked_at: CHECKED_AT }));
    const proactive = await run(w.stores, { scopes: ["acme"], text: "Haken" }, NOW, SETTINGS, undefined, { output: withCheck(port), caller: { ...CALLER, channel: "proactive" } });
    expect(proactive.stages.check).toMatchObject({ state: "skipped", reason: "a search for a message is not checked" });
    const entries = await run(w.stores, { scopes: ["acme"], text: "Haken", kinds: ["rule"] }, NOW, SETTINGS, undefined, { output: withCheck(port) });
    expect(entries.stages.check).toMatchObject({ state: "skipped", reason: "no passage head to check" });
    expect([...zero.asked, ...port.asked]).toEqual([]);
  });

  it("with the real check and a Notion that answers, a page read after its edit is checked and a page edited since is stale and queued", async () => {
    const w = searchScopes();
    const [current, edited] = PAGES;
    if (current === undefined || edited === undefined) throw new Error("pages");
    storePage(w, current, "Aktuell", "Haken im Regal oben.");
    storePage(w, edited, "Geändert", "Haken im Regal unten.");
    const fake = new FakeNotion();
    const config: IngestConnectorConfig = { id: "acme-notion", kind: "ingest", system: "notion", scope: "acme", roots: ["workspace"], extract: "off", poll_minutes: 60, token_env: "GROUNDNOTE_CONNECTOR_NOTION_ACME", mcp: null };
    const connector = notionConnector(config, { fetch: fake.fetch, now: fake.now, token: TOKEN }, { sleep: fake.sleep });
    const ops = w.stores.ops.db;
    const read = Date.parse("2026-03-12T09:30:00.000Z");
    for (const uuid of [current, edited]) {
      saveItem(ops, "connector:acme-notion", { external_id: uuid, scope: "acme", source_id: `notion:${uuid}`, state: "present", content_sha: null, edited_at: "2026-03-12T09:00:00.000Z" }, new Date(read));
    }
    fake.edit(edited, "2026-03-12T10:00:00.000Z");
    const checker = passageCheck({ connectors: new Map([["acme-notion", { config, connector }]]), ops, now: fake.now, log });
    const r = await run(w.stores, { scopes: ["acme"], text: "Haken Regal" }, NOW, SETTINGS, undefined, { output: withCheck({ limit: 3, timeoutMs: 1000, ...checker }) });
    const state = new Map(passageHeads(r).map((h) => [h.source.id, h.freshness.state]));
    expect(state.get(`notion:${current}`)).toBe("checked");
    expect(state.get(`notion:${edited}`)).toBe("stale");
    expect(pendingOf(ops, "connector:acme-notion", 10)).toEqual([edited]);
    expect(fake.calls.every((c) => c.url.pathname.startsWith("/v1/pages/"))).toBe(true);
    expect(r.stages.check.state).toBe("ran");
  });

  it("an agent's search, or one of a kind it does not know, asks Notion nothing, queues nothing and leaves the budget; a person's still checks (§5.4)", async () => {
    const w = searchScopes();
    const [current, edited] = PAGES;
    if (current === undefined || edited === undefined) throw new Error("pages");
    storePage(w, current, "Aktuell", "Haken im Regal oben.");
    storePage(w, edited, "Geändert", "Haken im Regal unten.");
    const fake = new FakeNotion();
    const config: IngestConnectorConfig = { id: "acme-notion", kind: "ingest", system: "notion", scope: "acme", roots: ["workspace"], extract: "off", poll_minutes: 60, token_env: "GROUNDNOTE_CONNECTOR_NOTION_ACME", mcp: null };
    const connector = notionConnector(config, { fetch: fake.fetch, now: fake.now, token: TOKEN }, { sleep: fake.sleep });
    const ops = w.stores.ops.db;
    for (const uuid of [current, edited]) {
      saveItem(ops, "connector:acme-notion", { external_id: uuid, scope: "acme", source_id: `notion:${uuid}`, state: "present", content_sha: null, edited_at: "2026-03-12T09:00:00.000Z" }, new Date(Date.parse("2026-03-12T09:30:00.000Z")));
    }
    fake.edit(edited, "2026-03-12T10:00:00.000Z");
    const checker = passageCheck({ connectors: new Map([["acme-notion", { config, connector }]]), ops, now: fake.now, log });
    // The budget of 60 a minute lives in the checker and counts only what `check` sends: not called, not spent.
    let checks = 0;
    const output = withCheck({ limit: 3, timeoutMs: 1000, check: (heads, signal) => {
        checks += 1;
        return checker.check(heads, signal);
      },
    });
    const off = { state: "off", duration_ms: null, reason: "only for a person or a service" };
    // "robot" stands for a kind added later or a value the type does not know
    const kinds: readonly string[] = ["agent", "robot"];
    for (const kind of kinds as readonly GrantKind[]) {
      const r = await run(w.stores, { scopes: ["acme"], text: "Haken Regal" }, NOW, SETTINGS, undefined, { output, caller: { grantId: "agent:1", kind, channel: "mcp" } });
      expect(passageHeads(r).map((h) => h.freshness), kind).toEqual([0, 1].map(() => ({ state: "unchecked", edited_at: EDITED, checked_at: null, reason: "off" })));
      expect(r.stages.check, kind).toEqual(off);
      expect(loggedCheck(w, r.search_id), kind).toEqual(off);
    }
    expect(checks).toBe(0);
    expect(fake.calls).toEqual([]);
    expect(pendingOf(ops, "connector:acme-notion", 10)).toEqual([]);
    const person = await run(w.stores, { scopes: ["acme"], text: "Haken Regal" }, NOW, SETTINGS, undefined, { output, caller: { grantId: "person:1", kind: "person", channel: "mcp" } });
    expect(new Map(passageHeads(person).map((h) => [h.source.id, h.freshness.state]))).toEqual(new Map([[`notion:${current}`, "checked"], [`notion:${edited}`, "stale"]]));
    expect(checks).toBe(1);
    expect(fake.calls).toHaveLength(2);
    expect(pendingOf(ops, "connector:acme-notion", 10)).toEqual([edited]);
    expect(person.stages.check.state).toBe("ran");
  });
});
