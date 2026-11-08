/**
 * The label file of the Q17 measurement (docs/proposals/q17-one-off.md): the drawn sample, the order of
 * each pass and every label given. It lives with the operator, never in the repository; this module
 * holds no case data, only the shape and the arithmetic.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";

export const LABELS = ["dauerhaft", "einmalig-relevant", "einmalig-ohne-wert", "unklar"] as const;
export type Label = (typeof LABELS)[number];
/** Where an `einmalig-relevant` arrangement belongs instead of a lasting rule. */
export const TARGETS = ["commitment", "note", "event"] as const;
export type Target = (typeof TARGETS)[number];

/** Pass 3 is the third look: only the refs where passes 1 and 2 disagree. */
export const PASSES = [1, 2, 3] as const;
export type Pass = (typeof PASSES)[number];
/** The key of a pass in the file, which JSON keeps as text. */
export const PASS_KEY = { 1: "1", 2: "2", 3: "3" } as const satisfies Record<Pass, string>;

/** Passes 1 and 2 lie at least one day apart (measurement plan). */
export const MIN_GAP_MS = 24 * 60 * 60 * 1000;

const Given = z.strictObject({
  label: z.enum(LABELS),
  /** Only with `einmalig-relevant`, and there always. */
  target: z.enum(TARGETS).optional(),
  note: z.string().max(500).optional(),
  at: z.iso.datetime(),
  /** Time from showing the proposal to the key, for the < 10 s target. */
  ms: z.number().int().nonnegative(),
}).refine((g) => (g.label === "einmalig-relevant") === (g.target !== undefined), { message: "target goes with einmalig-relevant only" });
export type Given = z.infer<typeof Given>;

const PassState = z.strictObject({
  order: z.array(z.string()),
  labels: z.record(z.string(), Given),
  completed_at: z.iso.datetime().optional(),
});
export type PassState = z.infer<typeof PassState>;

export const LabelFile = z.strictObject({
  version: z.literal(1),
  seed: z.string().min(1),
  created_at: z.iso.datetime(),
  frame: z.strictObject({ hits: z.number().int(), non_hits: z.number().int() }),
  sample: z.array(z.string()),
  passes: z.strictObject({ "1": PassState.optional(), "2": PassState.optional(), "3": PassState.optional() }),
});
export type LabelFile = z.infer<typeof LabelFile>;

/** FNV-1a: a seed string to 32 bits, the same on every platform. */
function hash(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/** mulberry32: small, fixed and good enough to shuffle a few hundred refs. */
function generator(seed: string): () => number {
  let state = hash(seed);
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Fisher–Yates over a sorted copy, so the result depends on the seed and the set, not on the input order. */
export function shuffled(refs: readonly string[], seed: string): string[] {
  const out = [...refs].sort();
  const next = generator(seed);
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(next() * (i + 1));
    const a = out[i];
    const b = out[j];
    if (a === undefined || b === undefined) continue;
    out[i] = b;
    out[j] = a;
  }
  return out;
}

/** All hits plus `size` non-hits drawn with the seed; the detector's verdict is not kept. */
export function drawSample(hits: readonly string[], nonHits: readonly string[], size: number, seed: string): string[] {
  if (size > nonHits.length) throw new Error(`sample of ${String(size)} needs at least as many non-hits, found ${String(nonHits.length)}`);
  return [...hits, ...shuffled(nonHits, `${seed}/non-hits`).slice(0, size)].sort();
}

/** The refs pass 3 has to decide: labelled in both passes, with a different label or a different target. */
export function disagreements(file: LabelFile): string[] {
  const one = file.passes["1"]?.labels ?? {};
  const two = file.passes["2"]?.labels ?? {};
  return file.sample.filter((ref) => {
    const a = one[ref];
    const b = two[ref];
    return a !== undefined && b !== undefined && (a.label !== b.label || a.target !== b.target);
  });
}

/** The order of a pass: 1 and 2 each shuffle the sample with their own seed, 3 shuffles the disagreements. */
export function orderOf(file: LabelFile, pass: Pass): string[] {
  const refs = pass === 3 ? disagreements(file) : file.sample;
  return shuffled(refs, `${file.seed}/pass-${String(pass)}`);
}

/** The ref at a position of a pass's order. */
export function refAt(state: PassState, at: number): string {
  const ref = state.order[at];
  if (ref === undefined) throw new Error(`no ref at ${String(at)}`);
  return ref;
}

/** Where a pass resumes: the first ref of its order without a label, or the end. */
export function resumeAt(state: PassState): number {
  const at = state.order.findIndex((ref) => state.labels[ref] === undefined);
  return at === -1 ? state.order.length : at;
}

/**
 * Why a pass may not be opened, or null. A pass closes once the next one has started: a later change to pass 1
 * would void kappa, one to pass 1 or 2 would leave pass 3 deciding a stale list.
 */
export function blockedReason(file: LabelFile, pass: Pass, now: Date): string | null {
  if (pass === 1 && file.passes["2"] !== undefined) return "Durchgang 1 ist geschlossen, Durchgang 2 hat begonnen.";
  if (pass === 2 && file.passes["3"] !== undefined) return "Durchgang 2 ist geschlossen, Durchgang 3 hat begonnen.";
  if (pass === 1) return null;
  const one = file.passes["1"];
  if (one?.completed_at === undefined) return "Durchgang 1 ist noch nicht abgeschlossen.";
  if (pass === 2) {
    const wait = Date.parse(one.completed_at) + MIN_GAP_MS - now.getTime();
    if (wait > 0) return `Durchgang 2 erst einen Tag nach Durchgang 1 (noch ${String(Math.ceil(wait / 3_600_000))} h).`;
    return null;
  }
  if (file.passes["2"]?.completed_at === undefined) return "Durchgang 2 ist noch nicht abgeschlossen.";
  return null;
}

/** Cohen's kappa of two raters over the same refs; null when there is nothing to compare or no variance. */
export function cohensKappa(pairs: readonly (readonly [Label, Label])[]): number | null {
  if (pairs.length === 0) return null;
  const n = pairs.length;
  const agree = pairs.filter(([a, b]) => a === b).length / n;
  let expected = 0;
  for (const label of LABELS) {
    const left = pairs.filter(([a]) => a === label).length / n;
    const right = pairs.filter(([, b]) => b === label).length / n;
    expected += left * right;
  }
  if (expected === 1) return null;
  return (agree - expected) / (1 - expected);
}

/** Final label per ref: pass 3 where it decided, else the label passes 1 and 2 agree on. */
export function finalLabels(file: LabelFile): Map<string, Label> {
  const one = file.passes["1"]?.labels ?? {};
  const two = file.passes["2"]?.labels ?? {};
  const three = file.passes["3"]?.labels ?? {};
  const out = new Map<string, Label>();
  for (const ref of file.sample) {
    const decided = three[ref]?.label;
    const a = one[ref]?.label;
    if (decided !== undefined) out.set(ref, decided);
    else if (a !== undefined && a === two[ref]?.label) out.set(ref, a);
  }
  return out;
}

export interface Summary {
  sample: number;
  passes: Record<string, { labelled: number; of: number; completed: boolean; median_s: number | null; over_10_s: number }>;
  agreement: { compared: number; agree: number; kappa: number | null } | null;
  /** Over the refs both passes label `einmalig-relevant`: how often they name the same target. */
  target_agreement: { compared: number; agree: number } | null;
  final: Record<Label, number> & { open: number };
  /** Targets of the final `einmalig-relevant` labels, from the pass that decided them. */
  targets: Record<Target, number>;
}

function median(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const upper = sorted[mid] ?? 0;
  const value = sorted.length % 2 === 1 ? upper : ((sorted[mid - 1] ?? upper) + upper) / 2;
  return Math.round(value / 100) / 10;
}

/** Counts only: a summary never carries a ref, a statement or a note. */
export function summarize(file: LabelFile): Summary {
  const passes: Summary["passes"] = {};
  for (const pass of PASSES) {
    const state = file.passes[PASS_KEY[pass]];
    if (state === undefined) continue;
    const given = Object.values(state.labels);
    passes[String(pass)] = {
      labelled: given.length,
      of: state.order.length,
      completed: state.completed_at !== undefined,
      median_s: median(given.map((g) => g.ms)),
      over_10_s: given.filter((g) => g.ms > 10_000).length,
    };
  }
  const one = file.passes["1"]?.labels ?? {};
  const two = file.passes["2"]?.labels ?? {};
  const pairs = file.sample.flatMap((ref): [Label, Label][] => {
    const a = one[ref]?.label;
    const b = two[ref]?.label;
    return a !== undefined && b !== undefined ? [[a, b]] : [];
  });
  const agreement = pairs.length === 0 ? null : { compared: pairs.length, agree: pairs.filter(([a, b]) => a === b).length, kappa: cohensKappa(pairs) };
  const both = file.sample.flatMap((ref) => {
    const a = one[ref];
    const b = two[ref];
    return a?.label === "einmalig-relevant" && b?.label === "einmalig-relevant" ? [a.target === b.target] : [];
  });
  const target_agreement = both.length === 0 ? null : { compared: both.length, agree: both.filter(Boolean).length };
  const finals = finalLabels(file);
  const final = { dauerhaft: 0, "einmalig-relevant": 0, "einmalig-ohne-wert": 0, unklar: 0, open: file.sample.length - finals.size };
  for (const label of finals.values()) final[label]++;
  const targets = { commitment: 0, note: 0, event: 0 };
  for (const [ref, label] of finals) {
    if (label !== "einmalig-relevant") continue;
    const target = (file.passes["3"]?.labels[ref] ?? file.passes["2"]?.labels[ref] ?? one[ref])?.target;
    if (target !== undefined) targets[target]++;
  }
  return { sample: file.sample.length, passes, agreement, target_agreement, final, targets };
}

export function labelPath(dir: string): string {
  return join(dir, "labels.json");
}

export function readLabelFile(dir: string): LabelFile | null {
  const path = labelPath(dir);
  if (!existsSync(path)) return null;
  return LabelFile.parse(JSON.parse(readFileSync(path, "utf8")));
}

/** Write to a sibling and rename: a crash leaves the old file or the new one, never half of one. */
export function writeLabelFile(dir: string, file: LabelFile): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = labelPath(dir);
  const next = join(dirname(path), ".labels.json.next");
  writeFileSync(next, `${JSON.stringify(LabelFile.parse(file), null, 1)}\n`, { mode: 0o600 });
  renameSync(next, path);
}
