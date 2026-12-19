import { performance } from "node:perf_hooks";
import { describe, expect, it } from "vitest";
import type { RerankerConfig } from "../../../src/config/file.js";
import type { Db } from "../../../src/db/connection.js";
import { jsonLogger } from "../../../src/log.js";
import { candidateText, CONTEXT_MAX_CHARS, FEATURE_COLUMNS, FEATURE_MAX_CHARS, ITEM_MAX_CHARS, SOURCE_REDACTION_CLEARS, tiedToSource } from "../../../src/search/rerank/candidate-text.js";
import { jevClient } from "../../../src/search/rerank/jev-client.js";
import { CANDIDATE_FEATURES } from "../../../src/search/rerank/probe.js";
import { PseudonymTable } from "../../../src/search/rerank/pseudonyms.js";
import { RerankStage } from "../../../src/search/rerank/stage-c.js";
import type { Candidate } from "../../../src/search/stage.js";
import { insert, jamieSource, NOW } from "../../support/db.js";
import { tombstone } from "../../support/redaction.js";
import { addRule, run, searchScopes, SETTINGS } from "../support.js";
import { answerWith, API_KEY, FakeJev, type Reply } from "./fake-jev.js";

/** F4 (stages-b-c.md §18.3): the candidate text from the schema's columns, with its cuts and its secret filter. */

const SECRET = `ghp_${"a".repeat(36)}`;
const ON: RerankerConfig = { enabled: true, provider: "typesafe", model: "jev-1.14.0", monthly_cap_usd: 5, monthly_cap_usd_per_grant: 1, monthly_cap_usd_agents: 1, timeout_ms: 600_000, threshold: 0.3, threshold_proactive: 0.5 };

function seeded(title = "Weekly hall meeting"): { stores: ReturnType<typeof searchScopes>["stores"]; db: Db; earlier: string; id: string; head: (id: string) => Candidate } {
  const { stores, acme } = searchScopes();
  insert(acme, "source", jamieSource({ id: "jamie:m2", title }));
  insert(acme, "source_segment", { source_id: "jamie:m2", n: 1, start_s: 0, speaker: "Lena Beispiel", text: "We open the meeting." });
  insert(acme, "source_segment", { source_id: "jamie:m2", n: 2, start_s: 100, speaker: "Lena Beispiel", text: "Black hooks stay out of stock until May, we order in spring." });
  insert(acme, "source_segment", { source_id: "jamie:m2", n: 3, start_s: 200, speaker: null, text: "Next point." });
  const earlier = addRule(acme, { status: "confirmed", statement: "Black hooks are ordered every month." });
  const id = addRule(acme, {
    status: "confirmed",
    statement: "Black hooks are out of stock until May.",
    sourceId: "jamie:m2",
    timestampS: 120,
    quote: "Black hooks stay out of stock until May",
    speaker: "Lena Beispiel",
    supersedes: earlier,
    saidAt: "2026-03-12T09:02:00Z",
  });
  const head = (rule: string): Candidate => ({ scope: "acme", ruleId: rule, seq: 0, version: 2, score: 0 });
  return { stores, db: acme, earlier, id, head };
}

describe("candidate text (F4)", () => {
  it("statement alone is today's text, the bare statement", () => {
    const { db, id, head } = seeded();
    // `people` is never sent: stage c reads it to pseudonymise the case
    expect(candidateText(db, head(id), ["statement"])).toEqual({ text: "Black hooks are out of stock until May.", sourceId: null, dropped: 0, people: ["Lena Beispiel"] });
  });

  it("one labelled part per feature from its columns, in the order asked, without an id, ref or scope name", () => {
    const { db, id, earlier, head } = seeded();
    const result = candidateText(db, head(id), CANDIDATE_FEATURES);
    expect(result).toEqual({
      text: [
        "Black hooks are out of stock until May.",
        "source: jamie",
        "date: said 2026-03-12; valid from 2026-03-12",
        "people: Lena Beispiel",
        "title: Weekly hall meeting",
        "quote: Black hooks stay out of stock until May",
        "context: Lena Beispiel: We open the meeting. / Lena Beispiel: Black hooks stay out of stock until May, we order in spring. / Next point.",
        "status: confirmed",
        "history: supersedes an earlier entry",
      ].join("\n"),
      sourceId: "jamie:m2",
      dropped: 0,
      people: ["Lena Beispiel"],
    });
    if (!("text" in result)) throw new Error("withheld");
    for (const forbidden of [id, earlier, "jamie:m2", "rule/", "acme"]) expect(result.text).not.toContain(forbidden);
  });

  it("a feature without a value is left out; the order follows the list", () => {
    const { db, earlier, head } = seeded();
    const result = candidateText(db, head(earlier), ["statement", "status", "details", "superseded", "source_type"]);
    expect(result).toMatchObject({ text: "Black hooks are ordered every month.\nstatus: confirmed\nsource: jamie", sourceId: "jamie:m1" });
  });

  it("cuts each feature at its constant and the item at its ceiling", () => {
    const { db, head } = seeded("T".repeat(FEATURE_MAX_CHARS * 3));
    const long = addRule(db, { status: "confirmed", statement: "Hooks are counted in the hall in March.", sourceId: "jamie:m2", timestampS: 120, quote: "Q".repeat(FEATURE_MAX_CHARS * 3) });
    const result = candidateText(db, head(long), CANDIDATE_FEATURES);
    if (!("text" in result)) throw new Error("withheld");
    for (const line of result.text.split("\n")) expect(Array.from(line).length).toBeLessThanOrEqual((line.startsWith("context: ") ? CONTEXT_MAX_CHARS : FEATURE_MAX_CHARS) + "context: ".length);
    expect(Array.from(result.text).length).toBeLessThanOrEqual(ITEM_MAX_CHARS);
  });

  it("a secret in the source title drops that feature, counted; in the statement it withholds the head", () => {
    const { db, id, head } = seeded(`Weekly ${SECRET}`);
    const result = candidateText(db, head(id), ["statement", "subject_title", "status"]);
    expect(result).toEqual({ text: "Black hooks are out of stock until May.\nstatus: confirmed", sourceId: "jamie:m2", dropped: 1, people: ["Lena Beispiel"] });
    const leaky = addRule(db, { status: "confirmed", statement: `The token is ${SECRET} for now.` });
    expect(candidateText(db, head(leaky), ["statement"])).toEqual({ withheld: "secret" });
  });

  it("a head whose source is erased reads no source feature", () => {
    const { db, id, head } = seeded();
    tombstone(db, "source/jamie:m2");
    expect(candidateText(db, head(id), ["statement", "source_type", "subject_title", "context"])).toEqual({
      text: "Black hooks are out of stock until May.",
      sourceId: null,
      dropped: 0,
      people: [],
    });
  });

  it("a source erased between read and send withdraws the request (D472)", async () => {
    const { stores, db } = seeded();
    const erasedThenBusy = (): Reply => {
      tombstone(db, "source/jamie:m2");
      return { kind: "text", status: 429, body: "", headers: { "Retry-After": "0" } };
    };
    const jev = new FakeJev([erasedThenBusy, answerWith(() => 0.9)]);
    const client = jevClient({ apiKey: API_KEY, model: "jev-1.14.0", fetch: jev.fetch, now: () => performance.now() });
    // a probe with features beyond the statement needs its table (R11): the case's, empty here
    const table = new PseudonymTable();
    const c = new RerankStage({ reranker: ON, scopes: [{ name: "acme", reranker: true, providers_allowed: ["typesafe"] }], client, ops: stores.ops, zone: "Europe/Berlin", now: () => NOW, log: jsonLogger(() => undefined), probe: { admit: "decided", features: ["statement", "subject_title"], pseudonyms: () => table } });
    const r = await run(stores, { scopes: ["acme"], text: "hooks", include_proposals: true, limit: 50 }, NOW, SETTINGS, { b: null, c });
    expect(r.stages.c).toMatchObject({ state: "failed", reason: "withdrawn before sending" });
    expect(jev.calls).toHaveLength(1);
    expect(jev.calls[0]?.body).toContain("title: Weekly hall meeting");
  });
});

describe("candidate text: what a source's erasure reaches (S-A) and secrets at the cut (S-B)", () => {
  it("every feature is placed in the column registry, so a new one cannot skip the D472 decision", () => {
    expect(Object.keys(FEATURE_COLUMNS).sort()).toEqual([...CANDIDATE_FEATURES].sort());
    for (const feature of CANDIDATE_FEATURES) expect(FEATURE_COLUMNS[feature].length, feature).toBeGreaterThan(0);
  });

  it("the rule_version columns a source's erasure clears are the ones the redaction guard of the scope file names", () => {
    const { db } = seeded();
    const sql = (db.prepare("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = 'rule_version_redaction_only'").get() as { sql: string }).sql;
    const sourceBranch = sql.slice(sql.lastIndexOf("target = 'source/' || OLD.source_id"));
    const cleared = [...sourceBranch.matchAll(/NEW\.(\w+) IS (?:NULL|'\[redacted, see tombstone\]')/g)].map((m) => `rule_version.${m[1] ?? ""}`);
    expect([...SOURCE_REDACTION_CLEARS].sort()).toEqual([...new Set(cleared)].sort());
  });

  it("quote, details and the rule's speaker are tied to the source: reading one makes the source a D472 target", () => {
    for (const feature of ["quote", "details", "speaker_sender", "subject_title", "context", "source_type"] as const) expect(tiedToSource(feature), feature).toBe(true);
    for (const feature of ["statement", "date_validity", "status", "superseded"] as const) expect(tiedToSource(feature), feature).toBe(false);
    const { db, id, head } = seeded();
    expect(candidateText(db, head(id), ["statement", "quote"])).toMatchObject({ sourceId: "jamie:m2" });
  });

  it("a head whose source is erased sends neither its quote nor its speaker", () => {
    const { db, id, head } = seeded();
    tombstone(db, "source/jamie:m2");
    expect(candidateText(db, head(id), ["statement", "quote", "speaker_sender", "status"])).toEqual({ text: "Black hooks are out of stock until May.\nstatus: confirmed", sourceId: null, dropped: 0, people: [] });
  });

  it("a source erased between read and send withdraws a request that carries only its quote (D472)", async () => {
    const { stores, db } = seeded();
    const erasedThenBusy = (): Reply => {
      tombstone(db, "source/jamie:m2");
      return { kind: "text", status: 429, body: "", headers: { "Retry-After": "0" } };
    };
    const jev = new FakeJev([erasedThenBusy, answerWith(() => 0.9)]);
    const client = jevClient({ apiKey: API_KEY, model: "jev-1.14.0", fetch: jev.fetch, now: () => performance.now() });
    const table = new PseudonymTable();
    const c = new RerankStage({ reranker: ON, scopes: [{ name: "acme", reranker: true, providers_allowed: ["typesafe"] }], client, ops: stores.ops, zone: "Europe/Berlin", now: () => NOW, log: jsonLogger(() => undefined), probe: { admit: "decided", features: ["statement", "quote"], pseudonyms: () => table } });
    const r = await run(stores, { scopes: ["acme"], text: "hooks", include_proposals: true, limit: 50 }, NOW, SETTINGS, { b: null, c });
    expect(r.stages.c).toMatchObject({ state: "failed", reason: "withdrawn before sending" });
    expect(jev.calls).toHaveLength(1);
  });

  it("a secret across the cut of a feature drops the whole feature; none of it is sent", () => {
    const straddling = `${"T".repeat(FEATURE_MAX_CHARS - 10)} ${SECRET}`;
    const { db, id, head } = seeded(straddling);
    const result = candidateText(db, head(id), ["statement", "subject_title", "status"]);
    expect(result).toEqual({ text: "Black hooks are out of stock until May.\nstatus: confirmed", sourceId: "jamie:m2", dropped: 1, people: ["Lena Beispiel"] });
  });
});
