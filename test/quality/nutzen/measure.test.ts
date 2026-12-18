import { describe, expect, it } from "vitest";
import type { QuoteCheck } from "../../../src/domain/quote-check.js";
import type { UseCase } from "../../../src/quality/nutzen/cases.js";
import { measureUse, purposeOf, sameRanking, type UseHead, type UsePorts, type UsePurpose } from "../../../src/quality/nutzen/measure.js";

const AT = new Date("2026-11-01T12:00:00Z");
const QUOTE_A = "Bei den schwarzen Haken erst die Lieferzeit abfragen";
const QUOTE_B = "Die Lieferung kommt immer dienstags am Vormittag";

const head = (n: number, id: string, quote: string, extra: Partial<UseHead> = {}): UseHead => ({
  ref: `rule/acme-${String(n).padStart(4, "0")}@2`,
  passage: false,
  source: { kind: id.split(":")[0] ?? "", id, quote, redacted: false },
  trust: "confirmed",
  ...extra,
});
const A = head(1, "mail:<gu-fixture-a@example.org>", QUOTE_A);
const B = head(2, "jamie:gu-fixture-b", QUOTE_B);
const OTHER = head(3, "mail:<gu-fixture-c@example.org>", "Etwas ganz anderes steht in dieser Mail");
const PASSAGE = head(4, "notion:gu-fixture-page", QUOTE_A, { ref: "passage/acme-p-0001", passage: true, trust: null });
const REDACTED = head(5, "mail:<gu-fixture-r@example.org>", "[redacted]", { source: { kind: "mail", id: "mail:<gu-fixture-r@example.org>", quote: "[redacted]", redacted: true } });
const MANUAL = head(6, "manual:gu-fixture-m", "von Hand eingetragen");

const positive = (id: string, art: UseCase["art"], expected: UseHead[], at?: string): UseCase => ({
  id,
  art,
  text: `${id} text`,
  expected: expected.map((h) => ({ quote: h.source.quote, source: { id: h.source.id } })),
  ...(at === undefined ? {} : { at }),
});
const negative = (id: string, art: UseCase["art"] = "question"): UseCase => ({ id, art, text: `${id} text`, expected: [] });

interface Call {
  text: string;
  purpose: UsePurpose;
  now: string;
  proposals: boolean;
}

/** `answers` with proposals; `plain` answers the default request (none when absent). */
function ports(
  answers: Record<string, UseHead[]>,
  checks: Record<string, QuoteCheck> = {},
  stageB: (text: string) => string = () => "ran",
  plain: Record<string, UseHead[]> = {},
  held: ReadonlySet<string> | null = null,
): { ports: UsePorts; calls: Call[]; checked: string[] } {
  const calls: Call[] = [];
  const checked: string[] = [];
  return {
    calls,
    checked,
    ports: {
      search: {
        search(_scope, text, purpose, now, proposals) {
          calls.push({ text, purpose, now: now.toISOString(), proposals });
          return Promise.resolve({ heads: (proposals ? answers[text] : plain[text]) ?? [], stageB: stageB(text), stageC: "off: disabled for this scope" });
        },
      },
      quotes: {
        check(h) {
          checked.push(h.ref);
          return checks[h.ref] ?? "found";
        },
      },
      // `held` names the source ids the scope holds; null: every expected statement is on record
      record: { holds: (expected) => held === null || held.has(expected.source.id) },
      vectorsMissing: () => 0,
    },
  };
}

describe("measureUse (SCHNITT §2)", () => {
  it("counts top-1, top-5, recall and false hits; passages are dropped before ranking", async () => {
    const cases = [
      positive("gu-fixture-q1", "question", [A]),
      positive("gu-fixture-q2", "question", [B]),
      positive("gu-fixture-m1", "mail", [A, B]),
      positive("gu-fixture-m2", "mail", [B]),
      negative("gu-fixture-n1"),
      negative("gu-fixture-n2", "mail"),
    ];
    const { ports: p } = ports(
      {
      "gu-fixture-q1 text": [PASSAGE, A],
      "gu-fixture-q2 text": [OTHER, OTHER, OTHER, OTHER, OTHER, B],
      "gu-fixture-m1 text": [OTHER, B],
      "gu-fixture-m2 text": [B],
      "gu-fixture-n1 text": [PASSAGE],
      "gu-fixture-n2 text": [OTHER],
      },
      {},
      () => "ran",
      { "gu-fixture-m2 text": [B] },
    );
    const result = await measureUse("acme", cases, p, AT, true);
    if (!result.ok) throw new Error(result.error);
    const n = result.numbers;
    expect(n.cases).toEqual({ question: 2, mail: 2, negative: 2 });
    expect(n.metrics.top1).toEqual({ numerator: 2, denominator: 4 });
    expect(n.metrics.top5).toEqual({ numerator: 3, denominator: 4 });
    expect(n.metrics.false_hits).toEqual({ numerator: 1, denominator: 2 });
    expect(n.by_art.question).toEqual({ top1: { numerator: 1, denominator: 2 }, top5: { numerator: 1, denominator: 2 } });
    expect(n.by_art.mail).toEqual({ top1: { numerator: 1, denominator: 2 }, top5: { numerator: 2, denominator: 2 } });
    expect(n.reported.recall_at_5).toEqual({ numerator: 3, denominator: 5 });
    expect(n.reported.wrong_top1_message).toEqual({ numerator: 1, denominator: 2 });
    expect(n.reported.stage_b_ran).toBe(10);
    expect(n.metrics.default_top5).toEqual({ numerator: 1, denominator: 4 });
    expect(n.metrics.default_top1).toEqual({ numerator: 1, denominator: 4 });
    expect(n.top5_hits).toEqual(["gu-fixture-m1", "gu-fixture-m2", "gu-fixture-q1"]);
    expect(n.ranked["gu-fixture-q1"]).toEqual([A.ref]);
    expect(n.ranked["gu-fixture-q2"]).toHaveLength(5);
  });

  it("counts a positive case reachable when the scope holds one of its expected statements; negatives are not counted", async () => {
    const cases = [
      positive("gu-fixture-q1", "question", [A]),
      positive("gu-fixture-q2", "question", [B]),
      positive("gu-fixture-m1", "mail", [A, B]),
      negative("gu-fixture-n1"),
    ];
    const { ports: p } = ports({}, {}, () => "ran", {}, new Set([B.source.id]));
    const result = await measureUse("acme", cases, p, AT, false);
    if (!result.ok) throw new Error(result.error);
    expect(result.numbers.reachable).toEqual({ numerator: 2, denominator: 3 });
    expect(result.numbers.metrics.top5).toEqual({ numerator: 0, denominator: 3 });
  });

  it("checks the quote of every top-5 head from jamie, mail or chat that is not redacted; source-unknown counts apart", async () => {
    const { ports: p, checked } = ports(
      { "gu-fixture-q1 text": [A, B, REDACTED, MANUAL, PASSAGE, OTHER], "gu-fixture-q2 text": [A] },
      { [B.ref]: "source-unknown", [OTHER.ref]: "not-found" },
    );
    const result = await measureUse("acme", [positive("gu-fixture-q1", "question", [A]), positive("gu-fixture-q2", "question", [A])], p, AT, true);
    if (!result.ok) throw new Error(result.error);
    expect(result.numbers.metrics.quote_fidelity).toEqual({ numerator: 2, denominator: 4 });
    expect(result.numbers.reported.fidelity_source_unknown).toBe(1);
    expect(checked).toEqual([A.ref, B.ref, OTHER.ref]);
  });

  it("without requireB a search without stage b is measured and only not counted as stage b", async () => {
    const { ports: p } = ports({ "gu-fixture-q1 text": [A] }, {}, () => "off");
    const result = await measureUse("acme", [positive("gu-fixture-q1", "question", [A])], p, AT, false);
    if (!result.ok) throw new Error(result.error);
    expect(result.numbers.metrics.top1).toEqual({ numerator: 1, denominator: 1 });
    expect(result.numbers.reported.stage_b_ran).toBe(0);
  });

  it("ends the scope when stage b was required and did not run for a search: never stage-a numbers", async () => {
    const { ports: p } = ports({}, {}, (text) => (text === "gu-fixture-q2 text" ? "failed" : "ran"));
    const result = await measureUse("acme", [positive("gu-fixture-q1", "question", [A]), positive("gu-fixture-q2", "question", [A])], p, AT, true);
    expect(result).toEqual({ ok: false, error: "stage-b-missing" });
  });

  it("asks negatives and mails as a message, questions as a lookup, at the case's moment or the fallback", async () => {
    const { ports: p, calls } = ports({});
    await measureUse(
      "acme",
      [positive("gu-fixture-q1", "question", [A], "2026-06-01T08:00:00Z"), positive("gu-fixture-m1", "mail", [A]), negative("gu-fixture-n1"), negative("gu-fixture-n2", "mail")],
      p,
      AT,
      true,
    );
    expect(calls).toEqual([
      { text: "gu-fixture-q1 text", purpose: "lookup", now: "2026-06-01T08:00:00.000Z", proposals: true },
      { text: "gu-fixture-q1 text", purpose: "lookup", now: "2026-06-01T08:00:00.000Z", proposals: false },
      { text: "gu-fixture-m1 text", purpose: "message", now: AT.toISOString(), proposals: true },
      { text: "gu-fixture-m1 text", purpose: "message", now: AT.toISOString(), proposals: false },
      { text: "gu-fixture-n1 text", purpose: "message", now: AT.toISOString(), proposals: true },
      { text: "gu-fixture-n2 text", purpose: "message", now: AT.toISOString(), proposals: true },
    ]);
    expect(purposeOf(negative("gu-fixture-n3"))).toBe("message");
  });

  it("reads the trust of the default request: confirmed share, unconfirmed off target and the refs shown unconfirmed (§17.8)", async () => {
    const unconfirmed = (h: UseHead): UseHead => ({ ...h, trust: "unconfirmed" });
    const C = { ...head(7, "mail:<gu-fixture-d@example.org>", "Noch eine Aussage in einer Mail"), trust: "conflict" as const };
    const cases = [positive("gu-fixture-q1", "question", [A]), positive("gu-fixture-q2", "question", [B]), positive("gu-fixture-q3", "question", [A]), negative("gu-fixture-n1")];
    const { ports: p } = ports(
      { "gu-fixture-q1 text": [A], "gu-fixture-q2 text": [B], "gu-fixture-q3 text": [A], "gu-fixture-n1 text": [unconfirmed(OTHER)] },
      {},
      () => "ran",
      {
        // rank 1 unconfirmed and on target; rank 1 unconfirmed and off target; rank 1 confirmed
        "gu-fixture-q1 text": [unconfirmed(A), PASSAGE, C],
        "gu-fixture-q2 text": [unconfirmed(OTHER), B, unconfirmed(A)],
        "gu-fixture-q3 text": [A],
      },
    );
    const result = await measureUse("acme", cases, p, AT, true);
    if (!result.ok) throw new Error(result.error);
    const n = result.numbers;
    expect(n.metrics.default_top1).toEqual({ numerator: 2, denominator: 3 });
    expect(n.metrics.default_top5).toEqual({ numerator: 3, denominator: 3 });
    expect(n.reported.default_confirmed_share).toEqual({ numerator: 2, denominator: 6 });
    expect(n.reported.unconfirmed_off_target).toEqual({ numerator: 1, denominator: 2 });
    // negatives ask no default request; a ref shown twice is kept once
    expect(n.unconfirmed_refs).toEqual([A.ref, OTHER.ref, C.ref].sort());
  });

  it("two passes with other ranked refs are not the same", async () => {
    const cases = [positive("gu-fixture-q1", "question", [A])];
    const one = await measureUse("acme", cases, ports({ "gu-fixture-q1 text": [A, B] }).ports, AT, true);
    const two = await measureUse("acme", cases, ports({ "gu-fixture-q1 text": [B, A] }).ports, AT, true);
    if (!one.ok || !two.ok) throw new Error("stage b");
    expect(sameRanking(one.numbers, one.numbers)).toBe(true);
    expect(sameRanking(one.numbers, two.numbers)).toBe(false);
    expect(two.numbers.metrics.top1).toEqual({ numerator: 0, denominator: 1 });
  });

  it("two passes whose default request ranked other refs are not the same either (R5 of the V5 review)", async () => {
    const cases = [positive("gu-fixture-q1", "question", [A])];
    const answers = { "gu-fixture-q1 text": [A, B] };
    const one = await measureUse("acme", cases, ports(answers, {}, () => "ran", { "gu-fixture-q1 text": [A, B] }).ports, AT, true);
    const two = await measureUse("acme", cases, ports(answers, {}, () => "ran", { "gu-fixture-q1 text": [B, A] }).ports, AT, true);
    if (!one.ok || !two.ok) throw new Error("stage b");
    expect(one.numbers.ranked).toEqual(two.numbers.ranked);
    expect(sameRanking(one.numbers, two.numbers)).toBe(false);
  });
});
