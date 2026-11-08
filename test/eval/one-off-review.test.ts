import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  acceptSuggestion,
  afterLabel,
  finalLabels,
  groupOf,
  needsNote,
  newcombe,
  orderOf,
  shownSuggestion,
  startReview,
  summarize,
  wilson,
  type Label,
  type LabelFile,
  type Suggestion,
} from "../../eval/one-off/labels.js";
import {
  ANSWER_SCHEMA,
  PROMPT_ID,
  SYSTEM_PROMPT,
  parseAnswer,
  readSuggestionFile,
  shownDate,
  userPrompt,
  writeSuggestionFile,
  type SuggestionFile,
} from "../../eval/one-off/suggestions.js";

const at = "2026-11-08T10:00:00.000Z";
const now = new Date("2026-11-09T08:00:00.000Z");
const given = (label: Label, ms = 4000) => ({ label, at, ms, ...(label === "einmalig-relevant" ? { target: "commitment" as const } : {}) });
const suggest = (label: Label): Suggestion => ({ label, reason: "eine Zeile", ...(label === "einmalig-relevant" ? { target: "commitment" as const } : {}) });

const refs = Array.from({ length: 120 }, (_, i) => `acme-${String(i + 1).padStart(4, "0")}`);
const hits = new Set(refs.slice(0, 12));

/** 120 refs, pass 1 begun with 25 labels, 7 of them `unklar`, and a suggestion for every ref. */
function begun(): { file: LabelFile; suggested: Record<string, Suggestion> } {
  const file: LabelFile = { version: 2, seed: "gq-fixture", created_at: at, frame: { hits: 12, non_hits: 108 }, sample: refs, passes: {} };
  const order = orderOf(file, 1);
  const labels = Object.fromEntries(order.slice(0, 25).map((ref, i) => [ref, given(i < 7 ? "unklar" : "dauerhaft")]));
  file.passes["1"] = { order, labels };
  return { file, suggested: Object.fromEntries(refs.map((ref) => [ref, suggest("dauerhaft")])) };
}

describe("starting the review mode", () => {
  it("draws 50 blind refs from the open ones, in proportion to the hits, and the same every time", () => {
    const a = begun();
    const before = { ...a.file.passes["1"]?.labels };
    startReview(a.file, { model: "m", prompt_id: "p", suggested: a.suggested, hits, now });
    const review = a.file.review;
    expect(review?.blind).toHaveLength(50);
    expect(review?.blind.some((ref) => before[ref] !== undefined)).toBe(false);
    const openRefs = refs.filter((ref) => before[ref] === undefined);
    const expectedHits = Math.round((50 * openRefs.filter((ref) => hits.has(ref)).length) / openRefs.length);
    expect(review?.blind.filter((ref) => hits.has(ref))).toHaveLength(expectedHits);
    const b = begun();
    startReview(b.file, { model: "m", prompt_id: "p", suggested: b.suggested, hits, now });
    expect(b.file.review?.blind).toEqual(review?.blind);
  });

  it("keeps the 18 labels, moves the 7 unklar to earlier and to the end of the order", () => {
    const { file, suggested } = begun();
    const oldOrder = file.passes["1"]?.order ?? [];
    startReview(file, { model: "m", prompt_id: "p", suggested, hits, now });
    const review = file.review;
    if (review === undefined) throw new Error("no review");
    const one = file.passes["1"];
    expect(review.kept).toHaveLength(18);
    expect(Object.keys(review.earlier).sort()).toEqual(oldOrder.slice(0, 7).sort());
    expect(Object.keys(one?.labels ?? {})).toHaveLength(18);
    expect(one?.order.slice(-7)).toEqual(oldOrder.slice(0, 7));
    expect([...(one?.order ?? [])].sort()).toEqual([...refs].sort());
    expect(one?.completed_at).toBeUndefined();
    expect(groupOf(review, oldOrder[0] ?? "")).toBe("redone");
    expect(groupOf(review, oldOrder[10] ?? "")).toBe("kept");
  });

  it("refuses a missing suggestion, a second start and a start after pass 2", () => {
    const { file, suggested } = begun();
    const partial = { ...suggested };
    delete partial["acme-0001"];
    expect(() => { startReview(file, { model: "m", prompt_id: "p", suggested: partial, hits, now }); }).toThrow(/without a suggestion/u);
    startReview(file, { model: "m", prompt_id: "p", suggested, hits, now });
    expect(() => { startReview(file, { model: "m", prompt_id: "p", suggested, hits, now }); }).toThrow(/already/u);
    const other = begun();
    other.file.passes["2"] = { order: [], labels: {} };
    expect(() => { startReview(other.file, { model: "m", prompt_id: "p", suggested: other.suggested, hits, now }); }).toThrow(/pass 2/u);
  });
});

describe("the review passes", () => {
  it("shows a suggestion only in pass 1 and never to the blind group or the kept labels", () => {
    const { file, suggested } = begun();
    startReview(file, { model: "m", prompt_id: "p", suggested, hits, now });
    const review = file.review;
    if (review === undefined) throw new Error("no review");
    const blind = review.blind[0] ?? "";
    const kept = review.kept[0] ?? "";
    const redone = Object.keys(review.earlier)[0] ?? "";
    const reviewed = refs.find((ref) => groupOf(review, ref) === "reviewed") ?? "";
    expect(shownSuggestion(file, 1, blind)).toBeNull();
    expect(shownSuggestion(file, 1, kept)).toBeNull();
    expect(shownSuggestion(file, 1, redone)).toEqual(suggested[redone]);
    expect(shownSuggestion(file, 1, reviewed)).toEqual(suggested[reviewed]);
    expect(shownSuggestion(file, 2, reviewed)).toBeNull();
    expect([...orderOf(file, 2)].sort()).toEqual(review.blind);
  });

  it("takes a reviewed label from pass 1 alone and a blind one only when passes agree", () => {
    const { file, suggested } = begun();
    startReview(file, { model: "m", prompt_id: "p", suggested, hits, now });
    const review = file.review;
    const one = file.passes["1"];
    if (review === undefined || one === undefined) throw new Error("no review");
    const [b1 = "", b2 = ""] = review.blind;
    const reviewed = refs.find((ref) => groupOf(review, ref) === "reviewed") ?? "";
    one.labels[reviewed] = given("einmalig-relevant");
    one.labels[b1] = given("dauerhaft");
    one.labels[b2] = given("dauerhaft");
    file.passes["2"] = { order: orderOf(file, 2), labels: { [b1]: given("dauerhaft"), [b2]: given("unklar") } };
    const finals = finalLabels(file);
    expect(finals.get(reviewed)).toBe("einmalig-relevant");
    expect(finals.get(b1)).toBe("dauerhaft");
    expect(finals.has(b2)).toBe(false);
  });

  it("marks a label taken with Enter and keeps the first time and the note", () => {
    const first = { ...given("unklar", 7000), note: "warum" };
    const taken = acceptSuggestion(suggest("einmalig-relevant"), first, undefined, now, 500);
    expect(taken).toEqual({ label: "einmalig-relevant", target: "commitment", note: "warum", at: now.toISOString(), ms: 7000, accepted: true });
    expect(acceptSuggestion(suggest("dauerhaft"), undefined, undefined, now, 500)).toEqual({ label: "dauerhaft", at: now.toISOString(), ms: 500, accepted: true });
  });
});

describe("keys", () => {
  it("asks one line why for unklar, typed or taken, unless a note exists", () => {
    expect(needsNote("unklar", undefined, undefined)).toBe(true);
    expect(needsNote("unklar", "weil", undefined)).toBe(false);
    expect(needsNote("unklar", undefined, { ...given("dauerhaft"), note: "alt" })).toBe(false);
    expect(needsNote("falsch-extrahiert", undefined, undefined)).toBe(false);
  });

  it("moves on to the next open ref, closes a full pass and ends after its last ref", () => {
    const state: { order: string[]; labels: Record<string, ReturnType<typeof given>>; completed_at?: string } = { order: ["a", "b", "c", "d"], labels: { a: given("dauerhaft"), c: given("dauerhaft") } };
    expect(afterLabel(state, 0, now)).toBe(1);
    state.labels.b = given("dauerhaft");
    expect(afterLabel(state, 1, now)).toBe(3);
    expect(state.completed_at).toBeUndefined();
    state.labels.d = given("dauerhaft");
    expect(afterLabel(state, 3, now)).toBe(-1);
    expect(state.completed_at).toBe(now.toISOString());
    expect(afterLabel(state, 1, now)).toBe(2);
  });
});

describe("intervals", () => {
  it("computes Wilson's score interval", () => {
    expect(wilson(0, 0)).toBeNull();
    expect(wilson(0, 35)?.[1]).toBeCloseTo(0.099, 3);
    expect(wilson(5, 10)).toEqual([0.237, 0.763]);
  });

  it("computes Newcombe's interval of a difference (Newcombe 1998, example: 56/70 vs 48/80)", () => {
    expect(newcombe(56, 70, 48, 80)).toEqual([0.052, 0.334]);
    expect(newcombe(1, 0, 1, 2)).toBeNull();
  });
});

describe("review summary", () => {
  it("compares agreement with the suggestion, reviewed against blind, with counts only", () => {
    const { file, suggested } = begun();
    // The blind group's suggestions: every fifth one-off relevant, the rest lasting.
    startReview(file, { model: "m", prompt_id: "p", suggested, hits, now });
    const review = file.review;
    const one = file.passes["1"];
    if (review === undefined || one === undefined) throw new Error("no review");
    const reviewed = refs.filter((ref) => groupOf(review, ref) === "reviewed");
    // Reviewed (45): 30 taken with Enter, the rest changed to einmalig-relevant.
    reviewed.forEach((ref, i) => {
      one.labels[ref] = i < 30 ? acceptSuggestion(suggest("dauerhaft"), undefined, undefined, now, 2000) : given("einmalig-relevant", 9000);
    });
    // Blind: 30 lasting (as suggested), 15 einmalig-relevant, 5 entscheidung-verlauf; pass 2 agrees.
    const blindLabel = (i: number): Label => (i < 30 ? "dauerhaft" : i < 45 ? "einmalig-relevant" : "entscheidung-verlauf");
    review.blind.forEach((ref, i) => { one.labels[ref] = given(blindLabel(i), 8000); });
    file.passes["2"] = { order: orderOf(file, 2), labels: Object.fromEntries(review.blind.map((ref, i) => [ref, given(blindLabel(i))])) };
    const summary = summarize(file).review;
    expect(summary?.agreement.reviewed).toMatchObject({ k: 30, n: 45, median_s: 2 });
    expect(summary?.agreement.blind).toMatchObject({ k: 30, n: 50, rate: 0.6, median_s: 8 });
    expect(summary?.accepted).toBe(30);
    expect(summary?.anchor.difference).toBeCloseTo(30 / 45 - 0.6, 3);
    expect(summary?.anchor.newcombe).toEqual(newcombe(30, 45, 30, 50));
    expect(summary?.class_share["einmalig-relevant"].blind).toMatchObject({ k: 15, n: 50 });
    expect(summary?.class_share["entscheidung-verlauf"].reviewed).toMatchObject({ k: 0 });
    expect(summary?.suggestion_miss["einmalig-relevant"]).toMatchObject({ k: 15, n: 15, rate: 1 });
    expect(summary?.suggestion_miss["entscheidung-verlauf"]).toMatchObject({ k: 5, n: 5 });
    expect(summary?.confusion.dauerhaft).toMatchObject({ dauerhaft: 30, "einmalig-relevant": 15, "entscheidung-verlauf": 5 });
    expect(summary?.kept).toBe(18);
    expect(summary?.redone).toEqual({ of: 7, labelled: 0 });
    const text = JSON.stringify(summarize(file));
    expect(text).not.toMatch(/acme-|eine Zeile/u);
  });
});

describe("suggestions", () => {
  let dir: string | undefined;
  afterEach(() => {
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  });

  it("takes a fitting answer and refuses a target that does not fit its label", () => {
    expect(parseAnswer(JSON.stringify({ label: "einmalig-relevant", target: "note", reason: "  gilt  diese Woche " }))).toEqual({ label: "einmalig-relevant", target: "note", reason: "gilt diese Woche" });
    expect(parseAnswer(JSON.stringify({ label: "falsch-extrahiert", target: "none", reason: "x" }))).toEqual({ label: "falsch-extrahiert", reason: "x" });
    expect(() => parseAnswer(JSON.stringify({ label: "dauerhaft", target: "note", reason: "x" }))).toThrow(/target/u);
    expect(() => parseAnswer(JSON.stringify({ label: "einmalig-relevant", target: "none", reason: "x" }))).toThrow(/target/u);
    expect(() => parseAnswer(JSON.stringify({ label: "lasting", target: "none", reason: "x" }))).toThrow();
    expect(parseAnswer(JSON.stringify({ label: "unklar", target: "none", reason: "y".repeat(500) })).reason).toHaveLength(200);
    expect(() => parseAnswer(JSON.stringify({ label: "unklar", target: "none", reason: "   " }))).toThrow(/empty/u);
  });

  it("shows the model what the person sees and nothing of the detector", () => {
    const text = userPrompt({
      ref: "acme-0001",
      kind: "rule",
      statement: "Anna schickt das Angebot.",
      quote: "ich schick das Angebot morgen",
      speaker: "Anna",
      saidAt: at,
      source: { kind: "jamie", title: "Jour fixe", sender: null },
      context: [{ speaker: "Ben", text: "Und das Angebot?" }, { speaker: "Anna", text: "Ja, ich schick das Angebot morgen raus." }],
    });
    expect(text).toContain("«ich schick das Angebot morgen»");
    expect(text).toContain(`Datum: ${shownDate(at)} (Europe/Berlin)`);
    // 23:30 UTC on a Sunday in winter is 00:30 on Monday in Berlin (CET), the day "morgen" counts from.
    expect(shownDate("2026-11-08T23:30:00.000Z")).toMatch(/^Montag, 09\.11\.2026, 00:30/u);
    expect(text).toContain("Ben: Und das Angebot?");
    expect(text).not.toMatch(/acme-0001|one-off|hit/iu);
    expect(SYSTEM_PROMPT).not.toMatch(/JEV|Does this hold/u);
    expect(ANSWER_SCHEMA).toMatchObject({ required: ["label", "target", "reason"] });
    expect(PROMPT_ID).toMatch(/^[0-9a-f]{12}$/u);
  });

  it("round-trips the suggestion file owner-only", () => {
    dir = mkdtempSync(join(tmpdir(), "gn-q17-"));
    const out = join(dir, "labels");
    const file: SuggestionFile = {
      version: 1,
      model: "claude-sonnet-5-5",
      prompt_id: PROMPT_ID,
      seed: "gq-fixture",
      suggestions: { "acme-0001": { label: "dauerhaft", reason: "x", input_tokens: 10, output_tokens: 5, ms: 900 } },
      runs: [],
    };
    writeSuggestionFile(out, file);
    expect(readSuggestionFile(out)).toEqual(file);
    expect(statSync(join(out, "suggestions.json")).mode & 0o777).toBe(0o600);
    expect(() => { writeSuggestionFile(out, { ...file, suggestions: { a: { label: "einmalig-relevant", reason: "x", input_tokens: 1, output_tokens: 1, ms: 1 } } }); }).toThrow(/target/u);
  });
});
