import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  MIN_GAP_MS,
  blockedReason,
  cohensKappa,
  disagreements,
  drawSample,
  finalLabels,
  keepVersion1,
  orderOf,
  readLabelFile,
  resumeAt,
  shuffled,
  summarize,
  writeLabelFile,
  type Label,
  type LabelFile,
} from "../../eval/one-off/labels.js";
import { LINE_CHARS, locate, mailWindow, shownContext } from "../../eval/one-off/proposals.js";

const at = "2026-11-08T10:00:00.000Z";
const given = (label: Label, ms = 4000) => ({ label, at, ms, ...(label === "einmalig-relevant" ? { target: "commitment" as const } : {}) });

function file(sample: string[]): LabelFile {
  return { version: 2, seed: "gq-fixture", created_at: at, frame: { hits: 1, non_hits: sample.length - 1 }, sample, passes: {} };
}

describe("sample and order", () => {
  const nonHits = Array.from({ length: 40 }, (_, i) => `acme-${String(i + 100).padStart(4, "0")}`);

  it("keeps every hit, draws the non-hits by seed, and ignores the input order", () => {
    const a = drawSample(["acme-0001"], nonHits, 10, "s");
    const b = drawSample(["acme-0001"], [...nonHits].reverse(), 10, "s");
    expect(a).toEqual(b);
    expect(a).toHaveLength(11);
    expect(a).toContain("acme-0001");
    expect(drawSample(["acme-0001"], nonHits, 10, "t")).not.toEqual(a);
  });

  it("refuses a sample larger than the non-hits", () => {
    expect(() => drawSample([], nonHits, 41, "s")).toThrow(/needs at least/u);
  });

  it("shuffles each pass differently, and pass 3 only over disagreements", () => {
    const f = file(nonHits.slice(0, 20));
    const one = orderOf(f, 1);
    expect([...one].sort()).toEqual(f.sample);
    expect(orderOf(f, 2)).not.toEqual(one);
    expect(shuffled(f.sample, "x")).toEqual(shuffled([...f.sample].reverse(), "x"));
    f.passes["1"] = { order: one, labels: { "acme-0100": given("dauerhaft"), "acme-0101": given("unklar") } };
    f.passes["2"] = { order: orderOf(f, 2), labels: { "acme-0100": given("einmalig-relevant"), "acme-0101": given("unklar") } };
    expect(disagreements(f)).toEqual(["acme-0100"]);
    f.passes["1"].labels["acme-0102"] = given("einmalig-relevant");
    f.passes["2"].labels["acme-0102"] = { ...given("einmalig-relevant"), target: "note" };
    expect(disagreements(f)).toEqual(["acme-0100", "acme-0102"]);
    expect(summarize(f).target_agreement).toEqual({ compared: 1, agree: 0 });
    expect([...orderOf(f, 3)].sort()).toEqual(["acme-0100", "acme-0102"]);
  });
});

describe("passes", () => {
  it("resumes at the first ref without a label", () => {
    const state = { order: ["a", "b", "c"], labels: { a: given("dauerhaft"), c: given("unklar") } };
    expect(resumeAt(state)).toBe(1);
    expect(resumeAt({ ...state, labels: { ...state.labels, b: given("unklar") } })).toBe(3);
  });

  it("starts pass 2 a day after pass 1 and pass 3 after pass 2", () => {
    const f = file(["a"]);
    expect(blockedReason(f, 2, new Date(at))).toMatch(/nicht abgeschlossen/u);
    f.passes["1"] = { order: ["a"], labels: { a: given("dauerhaft") }, completed_at: at };
    expect(blockedReason(f, 2, new Date(Date.parse(at) + 3_600_000))).toMatch(/einen Tag/u);
    expect(blockedReason(f, 2, new Date(Date.parse(at) + MIN_GAP_MS))).toBeNull();
    expect(blockedReason(f, 3, new Date(at))).toMatch(/Durchgang 2/u);
    f.passes["2"] = { order: ["a"], labels: {} };
    expect(blockedReason(f, 1, new Date(at))).toMatch(/geschlossen/u);
    f.passes["3"] = { order: [], labels: {} };
    expect(blockedReason(f, 2, new Date(Date.parse(at) + MIN_GAP_MS))).toMatch(/geschlossen/u);
  });
});

describe("agreement", () => {
  it("computes Cohen's kappa", () => {
    expect(cohensKappa([])).toBeNull();
    expect(cohensKappa([["dauerhaft", "dauerhaft"], ["unklar", "unklar"]])).toBe(1);
    // 2x2 textbook case: p_o = 0.7, p_e = 0.5 → 0.4
    const pairs: [Label, Label][] = [
      ...Array<[Label, Label]>(4).fill(["dauerhaft", "dauerhaft"]),
      ...Array<[Label, Label]>(3).fill(["einmalig-relevant", "einmalig-relevant"]),
      ...Array<[Label, Label]>(1).fill(["dauerhaft", "einmalig-relevant"]),
      ...Array<[Label, Label]>(2).fill(["einmalig-relevant", "dauerhaft"]),
    ];
    expect(cohensKappa(pairs)).toBeCloseTo(0.4, 10);
  });

  it("takes the agreed label or the third look, and summarizes counts only", () => {
    const f = file(["a", "b", "c"]);
    f.passes["1"] = { order: ["a", "b", "c"], labels: { a: given("dauerhaft", 2000), b: given("einmalig-relevant", 12_000), c: given("unklar", 6000) }, completed_at: at };
    f.passes["2"] = { order: ["c", "b", "a"], labels: { a: given("dauerhaft"), b: given("einmalig-ohne-wert"), c: given("unklar") }, completed_at: at };
    f.passes["3"] = { order: ["b"], labels: { b: given("einmalig-relevant") } };
    expect(Object.fromEntries(finalLabels(f))).toEqual({ a: "dauerhaft", b: "einmalig-relevant", c: "unklar" });
    const summary = summarize(f);
    expect(summary.passes["1"]).toEqual({ labelled: 3, of: 3, completed: true, median_s: 6, over_10_s: 1 });
    expect(summary.agreement).toMatchObject({ compared: 3, agree: 2, wilson: [0.208, 0.939] });
    expect(summary.review).toBeNull();
    expect(summary.final).toEqual({ dauerhaft: 1, "einmalig-relevant": 1, "einmalig-ohne-wert": 0, unklar: 1, "entscheidung-verlauf": 0, "falsch-extrahiert": 0, "quelle-nicht-kopieren": 0, open: 0 });
    expect(summary.targets).toEqual({ commitment: 1, note: 0, event: 0 });
    expect(JSON.stringify(summary)).not.toMatch(/"a"|"b"|"c"/u);
  });
});

describe("label file", () => {
  let dir: string | undefined;
  afterEach(() => {
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  });

  it("round-trips with owner-only modes and rejects a broken file", () => {
    dir = mkdtempSync(join(tmpdir(), "gn-q17-"));
    const out = join(dir, "labels");
    const f = file(["a"]);
    f.passes["1"] = { order: ["a"], labels: { a: { ...given("unklar"), note: "kurz" } } };
    writeLabelFile(out, f);
    expect(readLabelFile(out)).toEqual(f);
    expect(statSync(out).mode & 0o777).toBe(0o700);
    expect(statSync(join(out, "labels.json")).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(join(out, "labels.json"), "utf8"))).toMatchObject({ version: 2 });
    expect(() => { writeLabelFile(out, { ...f, version: 3 } as unknown as LabelFile); }).toThrow();
    const noTarget = { ...f, passes: { "1": { order: ["a"], labels: { a: { label: "einmalig-relevant" as const, at, ms: 1 } } } } };
    expect(() => { writeLabelFile(out, noTarget); }).toThrow(/target/u);
    expect(readLabelFile(join(dir, "missing"))).toBeNull();
  });

  it("reads version 1 as version 2 in memory and keeps one copy of it before the first write", () => {
    dir = mkdtempSync(join(tmpdir(), "gn-q17-"));
    const out = join(dir, "labels");
    const v1 = { ...file(["a"]), version: 1, passes: { "1": { order: ["a"], labels: { a: given("unklar") } } } };
    mkdirSync(out, { mode: 0o700 });
    writeFileSync(join(out, "labels.json"), JSON.stringify(v1), { mode: 0o600 });
    expect(readLabelFile(out)).toMatchObject({ version: 2, passes: { "1": { labels: { a: { label: "unklar" } } } } });
    expect(JSON.parse(readFileSync(join(out, "labels.json"), "utf8"))).toMatchObject({ version: 1 });
    keepVersion1(out);
    expect(JSON.parse(readFileSync(join(out, "labels.v1.json"), "utf8"))).toEqual(v1);
    writeLabelFile(out, file(["b"]));
    keepVersion1(out);
    expect(JSON.parse(readFileSync(join(out, "labels.v1.json"), "utf8"))).toEqual(v1);
  });
});

describe("quote window", () => {
  it("finds a quote across punctuation, case and line breaks", () => {
    expect(locate("Hallo,\nwir  SCHICKEN das Angebot morgen raus.", "wir schicken das Angebot morgen")).toBe(7);
    expect(locate("nichts davon", "wir schicken das Angebot")).toBe(-1);
    expect(locate("egal", "…")).toBe(-1);
  });

  it("cuts a mail around the quote at whole lines", () => {
    const excerpt = ["Zeile eins", "Zeile zwei", "Wir schicken das Angebot morgen raus.", "Zeile vier", "Zeile fünf"].join("\n");
    const [shown] = mailWindow(excerpt, "Wir schicken das Angebot morgen", 17);
    expect(shown?.text).toBe("Zeile zwei\nWir schicken das Angebot morgen raus.\nZeile vier");
    expect(mailWindow(excerpt, "Wir schicken das Angebot morgen", 12)[0]?.text).toBe("Zeile zwei\nWir schicken das Angebot morgen raus.");
    expect(mailWindow(excerpt, "steht hier nicht drin")).toEqual([]);
  });

  it("centres on the quoted line, clips long lines and keeps to the budget", () => {
    const quote = "wir schicken das Angebot morgen";
    const context = [
      { speaker: "A", text: "eins" },
      { speaker: "B", text: `${"x".repeat(2000)} Wir schicken das Angebot morgen raus. ${"y".repeat(2000)}` },
      { speaker: "C", text: "z".repeat(5000) },
      { speaker: "D", text: "vier" },
    ];
    const shown = shownContext(context, quote, 1200);
    expect(shown.map((l) => l.speaker)).toEqual(["A", "B", "C"]);
    expect(shown[1]?.quoted).toBe("Wir schicken das Angebot morgen");
    expect(shown[1]?.before.startsWith("… ")).toBe(true);
    expect(shown[1]?.after.endsWith(" …")).toBe(true);
    expect(shown[2]?.before.length).toBe(LINE_CHARS + 2);
    expect(shownContext([], quote, 1200)).toEqual([]);
  });
});
