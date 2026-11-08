/**
 * The label file of the Q17 measurement (docs/proposals/q17-one-off.md): the drawn sample, the order of
 * each pass and every label given. It lives with the operator, never in the repository; this module
 * holds no case data, only the shape and the arithmetic.
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";

/**
 * Keys 1 to 7 in this order; `entscheidung-verlauf` and `falsch-extrahiert` came with the review mode (v2),
 * `quelle-nicht-kopieren` on 2026-11-08: a statement a maintained source already holds is not copied.
 */
export const LABELS = ["dauerhaft", "einmalig-relevant", "einmalig-ohne-wert", "unklar", "entscheidung-verlauf", "falsch-extrahiert", "quelle-nicht-kopieren"] as const;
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
  /** Taken over from the shown suggestion with Enter; a later correction drops it. */
  accepted: z.literal(true).optional(),
}).refine((g) => (g.label === "einmalig-relevant") === (g.target !== undefined), { message: "target goes with einmalig-relevant only" });
export type Given = z.infer<typeof Given>;

const PassState = z.strictObject({
  order: z.array(z.string()),
  labels: z.record(z.string(), Given),
  completed_at: z.iso.datetime().optional(),
});
export type PassState = z.infer<typeof PassState>;

/** The suggestion of the review mode as frozen into the label file; the reason is shown, never summarized. */
const Suggestion = z.strictObject({
  label: z.enum(LABELS),
  target: z.enum(TARGETS).optional(),
  reason: z.string().min(1).max(200),
}).refine((s) => (s.label === "einmalig-relevant") === (s.target !== undefined), { message: "target goes with einmalig-relevant only" });
export type Suggestion = z.infer<typeof Suggestion>;

/** Size of the blind control group of the review mode. */
export const BLIND_SIZE = 50;

/** A later prompt's suggestions, frozen in for the refs still open in pass 1 at that moment. */
const SuggestionUpdate = z.strictObject({
  at: z.iso.datetime(),
  model: z.string().min(1),
  prompt_id: z.string().min(1),
  refs: z.array(z.string()),
});
export type SuggestionUpdate = z.infer<typeof SuggestionUpdate>;

/**
 * The review mode (v2): pass 1 shows a suggestion for every ref but the blind control group. Refs labelled
 * before the review stay (`kept`) except `unklar`, which moves to `earlier` and is shown again; both stay out
 * of the anchor comparison, since they were not assigned at random. `requeued` holds the `unklar` labels given
 * in the review before key 7 existed: shown again at the end, each ref keeping its group. Its absence marks a
 * file from before key 7.
 */
const Review = z.strictObject({
  started_at: z.iso.datetime(),
  model: z.string().min(1),
  prompt_id: z.string().min(1),
  blind: z.array(z.string()),
  kept: z.array(z.string()),
  earlier: z.record(z.string(), Given),
  suggested: z.record(z.string(), Suggestion),
  requeued: z.record(z.string(), Given).optional(),
  updates: z.array(SuggestionUpdate).optional(),
});
export type Review = z.infer<typeof Review>;

export const LabelFile = z.strictObject({
  version: z.literal(2),
  seed: z.string().min(1),
  created_at: z.iso.datetime(),
  frame: z.strictObject({ hits: z.number().int(), non_hits: z.number().int() }),
  sample: z.array(z.string()),
  passes: z.strictObject({ "1": PassState.optional(), "2": PassState.optional(), "3": PassState.optional() }),
  review: Review.optional(),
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

/** The refs labelled twice: the blind control group in the review mode, else the whole sample. */
export function twicePassed(file: LabelFile): string[] {
  return file.review?.blind ?? file.sample;
}

/** The order of a pass: 1 and 2 each shuffle their refs with their own seed, 3 shuffles the disagreements. */
export function orderOf(file: LabelFile, pass: Pass): string[] {
  const refs = pass === 3 ? disagreements(file) : pass === 2 ? twicePassed(file) : file.sample;
  return shuffled(refs, `${file.seed}/pass-${String(pass)}`);
}

export type Group = "reviewed" | "blind" | "kept" | "redone";

/** How a ref met the person in pass 1 of the review mode; derived, never stored per label. */
export function groupOf(review: Review, ref: string): Group {
  if (review.blind.includes(ref)) return "blind";
  if (review.kept.includes(ref)) return "kept";
  if (review.earlier[ref] !== undefined) return "redone";
  return "reviewed";
}

/** The suggestion pass 1 shows for a ref, or null: none for the blind group, the kept refs and every later pass. */
export function shownSuggestion(file: LabelFile, pass: Pass, ref: string): Suggestion | null {
  const review = file.review;
  if (pass !== 1 || review === undefined) return null;
  const group = groupOf(review, ref);
  return group === "reviewed" || group === "redone" ? (review.suggested[ref] ?? null) : null;
}

/**
 * Starts the review mode on pass 1. Every ref needs a suggestion, the blind ones too (their comparison value).
 * The blind group is drawn from the refs not yet labelled, hits and non-hits in proportion so that chance
 * cannot load it with the detector's stratum; the `unklar` refs go to the end of the order to be seen again.
 */
export function startReview(
  file: LabelFile,
  input: { model: string; prompt_id: string; suggested: Record<string, Suggestion>; hits: ReadonlySet<string>; size?: number; now: Date },
): void {
  if (file.review !== undefined) throw new Error("review already started");
  if (file.passes["2"] !== undefined) throw new Error("pass 2 has begun");
  const missing = file.sample.filter((ref) => input.suggested[ref] === undefined);
  if (missing.length > 0) throw new Error(`${String(missing.length)} refs without a suggestion`);
  const one = file.passes["1"] ?? { order: orderOf(file, 1), labels: {} };
  const earlier = Object.fromEntries(Object.entries(one.labels).filter(([, g]) => g.label === "unklar"));
  const kept = Object.keys(one.labels).filter((ref) => earlier[ref] === undefined).sort();
  const open = one.order.filter((ref) => one.labels[ref] === undefined);
  const size = input.size ?? BLIND_SIZE;
  if (size > open.length) throw new Error(`blind group of ${String(size)} needs as many open refs, found ${String(open.length)}`);
  const openHits = open.filter((ref) => input.hits.has(ref));
  const openNon = open.filter((ref) => !input.hits.has(ref));
  const blindHits = Math.round((size * openHits.length) / open.length);
  const blind = [
    ...shuffled(openHits, `${file.seed}/blind-hits`).slice(0, blindHits),
    ...shuffled(openNon, `${file.seed}/blind`).slice(0, size - blindHits),
  ].sort();
  const labels = Object.fromEntries(Object.entries(one.labels).filter(([ref]) => earlier[ref] === undefined));
  const order = [...one.order.filter((ref) => earlier[ref] === undefined), ...one.order.filter((ref) => earlier[ref] !== undefined)];
  file.passes["1"] = { order, labels };
  file.review = { started_at: input.now.toISOString(), model: input.model, prompt_id: input.prompt_id, blind, kept, earlier, suggested: input.suggested, requeued: {} };
}

/**
 * Once, on a review begun before key 7: the `unklar` labels of pass 1 are taken back and their refs move to the
 * end of the order, to be seen again with the earlier label in view; each ref keeps its group. Returns the
 * number of refs moved. A pass 1 closed by pass 2 is left alone.
 */
export function requeueUnclear(file: LabelFile): number {
  const review = file.review;
  const one = file.passes["1"];
  if (review === undefined || one === undefined || review.requeued !== undefined || file.passes["2"] !== undefined) return 0;
  const requeued = Object.fromEntries(Object.entries(one.labels).filter(([, g]) => g.label === "unklar"));
  const moved = (ref: string) => requeued[ref] !== undefined;
  file.passes["1"] = {
    order: [...one.order.filter((ref) => !moved(ref)), ...one.order.filter(moved)],
    labels: Object.fromEntries(Object.entries(one.labels).filter(([ref]) => !moved(ref))),
    ...(Object.keys(requeued).length > 0 || one.completed_at === undefined ? {} : { completed_at: one.completed_at }),
  };
  review.requeued = requeued;
  return Object.keys(requeued).length;
}

/** The prompt of the suggestions pass 1 shows for its open refs. */
export function currentPromptId(review: Review): string {
  return review.updates?.at(-1)?.prompt_id ?? review.prompt_id;
}

/** The refs of pass 1 without a label, in sample order. */
export function openInPassOne(file: LabelFile): string[] {
  const labels = file.passes["1"]?.labels ?? {};
  return file.sample.filter((ref) => labels[ref] === undefined);
}

/**
 * Freezes a later prompt's suggestions in for every ref still open in pass 1, the blind ones included (their
 * comparison value); a labelled ref keeps the suggestion it was labelled with. Group, blind draw and order stay.
 */
export function updateSuggestions(
  file: LabelFile,
  input: { model: string; prompt_id: string; suggested: Record<string, Suggestion>; now: Date },
): number {
  const review = file.review;
  if (review === undefined) throw new Error("review not started");
  if (file.passes["2"] !== undefined) throw new Error("pass 2 has begun");
  const open = openInPassOne(file);
  const missing = open.filter((ref) => input.suggested[ref] === undefined);
  if (missing.length > 0) throw new Error(`${String(missing.length)} open refs without a suggestion`);
  for (const ref of open) {
    const suggestion = input.suggested[ref];
    if (suggestion !== undefined) review.suggested[ref] = suggestion;
  }
  review.updates = [...(review.updates ?? []), { at: input.now.toISOString(), model: input.model, prompt_id: input.prompt_id, refs: open }];
  return open.length;
}

/** `unklar` carries one line why, whether typed or taken from a suggestion; a note given before counts. */
export function needsNote(label: Label, note: string | undefined, before: Given | undefined): boolean {
  return label === "unklar" && note === undefined && before?.note === undefined;
}

/**
 * After a label at `at`: closes the pass when every ref has one and returns the next position, or -1 when the
 * last ref of a complete pass was labelled. In an open pass a labelled next ref jumps to the first open one.
 */
export function afterLabel(state: PassState, at: number, now: Date): number {
  if (resumeAt(state) === state.order.length) state.completed_at ??= now.toISOString();
  if (state.completed_at !== undefined && at === state.order.length - 1) return -1;
  const next = Math.min(at + 1, state.order.length - 1);
  return state.labels[refAt(state, next)] !== undefined && state.completed_at === undefined ? resumeAt(state) : next;
}

/** The label Enter gives: the shown suggestion, marked as taken over. */
export function acceptSuggestion(suggestion: Suggestion, before: Given | undefined, note: string | undefined, now: Date, ms: number): Given {
  const kept = note ?? before?.note;
  return {
    label: suggestion.label,
    ...(suggestion.target === undefined ? {} : { target: suggestion.target }),
    ...(kept === undefined ? {} : { note: kept }),
    at: now.toISOString(),
    ms: before?.ms ?? ms,
    accepted: true,
  };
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
  const twice = new Set(twicePassed(file));
  const out = new Map<string, Label>();
  for (const ref of file.sample) {
    const decided = three[ref]?.label;
    const a = one[ref]?.label;
    if (decided !== undefined) out.set(ref, decided);
    else if (a !== undefined && (!twice.has(ref) || a === two[ref]?.label)) out.set(ref, a);
  }
  return out;
}

/** Wilson 95 % score interval of k in n, rounded to 3 places; null without cases. */
export function wilson(k: number, n: number): [number, number] | null {
  const interval = wilsonExact(k, n);
  return interval === null ? null : [round3(interval[0]), round3(interval[1])];
}

function wilsonExact(k: number, n: number): [number, number] | null {
  if (n === 0) return null;
  const z = 1.96;
  const p = k / n;
  const centre = (p + (z * z) / (2 * n)) / (1 + (z * z) / n);
  const half = (z / (1 + (z * z) / n)) * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n));
  return [Math.max(0, centre - half), Math.min(1, centre + half)];
}

/** Newcombe's hybrid score interval (method 10) of p1 − p2 from two independent Wilson intervals. */
export function newcombe(k1: number, n1: number, k2: number, n2: number): [number, number] | null {
  const a = wilsonExact(k1, n1);
  const b = wilsonExact(k2, n2);
  if (a === null || b === null) return null;
  const p1 = k1 / n1;
  const p2 = k2 / n2;
  const d = p1 - p2;
  return [round3(d - Math.sqrt((p1 - a[0]) ** 2 + (b[1] - p2) ** 2)), round3(d + Math.sqrt((a[1] - p1) ** 2 + (p2 - b[0]) ** 2))];
}

function round3(value: number): number {
  return Math.round(value * 1000) / 1000;
}

interface Share {
  k: number;
  n: number;
  rate: number | null;
  wilson: [number, number] | null;
}

function share(k: number, n: number): Share {
  return { k, n, rate: n === 0 ? null : round3(k / n), wilson: wilson(k, n) };
}

/** The two one-off classes whose loss counts: kept as a lasting rule they are lost (q17-one-off.md, Metrics). */
export const LOSS_LABELS = ["einmalig-relevant", "entscheidung-verlauf"] as const satisfies readonly Label[];
/** Classes whose share per group is compared: the loss classes, and `quelle-nicht-kopieren`, which stores nothing. */
export const SHARE_LABELS = [...LOSS_LABELS, "quelle-nicht-kopieren"] as const satisfies readonly Label[];

export interface ReviewSummary {
  /** Pass 1, per group: the person's label equals the suggestion (label, and target with `einmalig-relevant`). */
  agreement: { reviewed: Share & { median_s: number | null }; blind: Share & { median_s: number | null } };
  /** Reviewed minus blind agreement with a Newcombe interval: above 0 the suggestion pulls labels towards itself. */
  anchor: { difference: number | null; newcombe: [number, number] | null };
  /** Of the reviewed labels, taken with Enter. */
  accepted: number;
  /**
   * Per loss class and for `quelle-nicht-kopieren`, how often it is labelled in each group (pass 1). Fewer loss
   * labels, or more `quelle-nicht-kopieren`, when reviewed hints at loss by anchoring.
   */
  class_share: Record<(typeof SHARE_LABELS)[number], { reviewed: Share; blind: Share }>;
  /**
   * Per loss class, over the blind group's final labels: cases the suggestion puts elsewhere, so that accepting
   * it would lose them. Descriptive at n = 50, not a gate.
   */
  suggestion_miss: Record<(typeof LOSS_LABELS)[number], Share>;
  /** Blind group, final labels: suggestion (rows) × person (columns), counts only. */
  confusion: Record<Label, Record<Label, number>>;
  /** Refs labelled before the review: kept, and `unklar` shown again. Both stay out of the comparison. */
  kept: number;
  redone: { of: number; labelled: number };
  /** `unklar` of the review shown again after key 7 came; they stay in their group. */
  requeued: { of: number; labelled: number };
  /** Of the pass 1 labels, how many were given with the suggestion of a later prompt in view (or blind under it). */
  updated_prompt: number;
}

function sameAs(given: Given, suggestion: Suggestion): boolean {
  return given.label === suggestion.label && given.target === suggestion.target;
}

function reviewSummary(file: LabelFile, review: Review, finals: Map<string, Label>): ReviewSummary {
  const one = file.passes["1"]?.labels ?? {};
  const inGroup = (group: Group) => Object.entries(one).flatMap(([ref, given]) => {
    const suggestion = review.suggested[ref];
    return groupOf(review, ref) === group && suggestion !== undefined ? [{ given, suggestion }] : [];
  });
  const reviewed = inGroup("reviewed");
  const blind = inGroup("blind");
  const agreeOf = (rows: typeof reviewed) => rows.filter((r) => sameAs(r.given, r.suggestion)).length;
  const groupAgreement = (rows: typeof reviewed) => ({ ...share(agreeOf(rows), rows.length), median_s: median(rows.map((r) => r.given.ms)) });
  const a = groupAgreement(reviewed);
  const b = groupAgreement(blind);
  const confusion = Object.fromEntries(LABELS.map((row) => [row, Object.fromEntries(LABELS.map((col) => [col, 0]))])) as Record<Label, Record<Label, number>>;
  for (const ref of review.blind) {
    const final = finals.get(ref);
    const suggestion = review.suggested[ref];
    if (final !== undefined && suggestion !== undefined) confusion[suggestion.label][final]++;
  }
  const classShare = {} as ReviewSummary["class_share"];
  const miss = {} as ReviewSummary["suggestion_miss"];
  for (const label of SHARE_LABELS) {
    classShare[label] = {
      reviewed: share(reviewed.filter((r) => r.given.label === label).length, reviewed.length),
      blind: share(blind.filter((r) => r.given.label === label).length, blind.length),
    };
  }
  for (const label of LOSS_LABELS) {
    const truth = review.blind.filter((ref) => finals.get(ref) === label);
    miss[label] = share(truth.filter((ref) => review.suggested[ref]?.label !== label).length, truth.length);
  }
  const redone = Object.keys(review.earlier);
  const requeued = Object.keys(review.requeued ?? {});
  const updated = new Set((review.updates ?? []).flatMap((u) => u.refs));
  return {
    agreement: { reviewed: a, blind: b },
    anchor: { difference: a.rate === null || b.rate === null ? null : round3(a.rate - b.rate), newcombe: newcombe(a.k, a.n, b.k, b.n) },
    accepted: reviewed.filter((r) => r.given.accepted === true).length,
    class_share: classShare,
    suggestion_miss: miss,
    confusion,
    kept: review.kept.length,
    redone: { of: redone.length, labelled: redone.filter((ref) => one[ref] !== undefined).length },
    requeued: { of: requeued.length, labelled: requeued.filter((ref) => one[ref] !== undefined).length },
    updated_prompt: Object.keys(one).filter((ref) => updated.has(ref)).length,
  };
}

export interface Summary {
  sample: number;
  passes: Record<string, { labelled: number; of: number; completed: boolean; median_s: number | null; over_10_s: number }>;
  /** Pass 1 against pass 2 over the refs labelled twice (the blind group in the review mode). */
  agreement: { compared: number; agree: number; wilson: [number, number] | null; kappa: number | null } | null;
  /** Over the refs both passes label `einmalig-relevant`: how often they name the same target. */
  target_agreement: { compared: number; agree: number } | null;
  final: Record<Label, number> & { open: number };
  /** Share of each label among the pass 1 labels given so far, with a Wilson interval. */
  pass1_shares: Record<Label, Share> | null;
  /** Targets of the final `einmalig-relevant` labels, from the pass that decided them. */
  targets: Record<Target, number>;
  review: ReviewSummary | null;
}

function median(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const upper = sorted[mid] ?? 0;
  const value = sorted.length % 2 === 1 ? upper : ((sorted[mid - 1] ?? upper) + upper) / 2;
  return Math.round(value / 100) / 10;
}

/** Counts only: a summary never carries a ref, a statement, a reason or a note. */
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
  const agree = pairs.filter(([a, b]) => a === b).length;
  const agreement = pairs.length === 0 ? null : { compared: pairs.length, agree, wilson: wilson(agree, pairs.length), kappa: cohensKappa(pairs) };
  const both = file.sample.flatMap((ref) => {
    const a = one[ref];
    const b = two[ref];
    return a?.label === "einmalig-relevant" && b?.label === "einmalig-relevant" ? [a.target === b.target] : [];
  });
  const target_agreement = both.length === 0 ? null : { compared: both.length, agree: both.filter(Boolean).length };
  const finals = finalLabels(file);
  const final = { ...(Object.fromEntries(LABELS.map((l) => [l, 0])) as Record<Label, number>), open: file.sample.length - finals.size };
  for (const label of finals.values()) final[label]++;
  const targets = { commitment: 0, note: 0, event: 0 };
  for (const [ref, label] of finals) {
    if (label !== "einmalig-relevant") continue;
    const target = (file.passes["3"]?.labels[ref] ?? file.passes["2"]?.labels[ref] ?? one[ref])?.target;
    if (target !== undefined) targets[target]++;
  }
  const review = file.review === undefined ? null : reviewSummary(file, file.review, finals);
  const firsts = Object.values(one);
  const pass1_shares = firsts.length === 0 ? null : (Object.fromEntries(LABELS.map((l) => [l, share(firsts.filter((g) => g.label === l).length, firsts.length)])) as Record<Label, Share>);
  return { sample: file.sample.length, passes, agreement, target_agreement, final, pass1_shares, targets, review };
}

export function labelPath(dir: string): string {
  return join(dir, "labels.json");
}

/** Version 1 is version 2 without a review and with four of the seven labels: it reads as such, in memory only. */
function migrated(raw: unknown): unknown {
  if (raw !== null && typeof raw === "object" && (raw as { version?: unknown }).version === 1) return { ...raw, version: 2 };
  return raw;
}

export function readLabelFile(dir: string): LabelFile | null {
  const path = labelPath(dir);
  if (!existsSync(path)) return null;
  return LabelFile.parse(migrated(JSON.parse(readFileSync(path, "utf8"))));
}

/** Before the first write in version 2: the version 1 file is kept once as `labels.v1.json`, owner-only. */
export function keepVersion1(dir: string): void {
  const path = labelPath(dir);
  const copy = join(dir, "labels.v1.json");
  if (!existsSync(path) || existsSync(copy)) return;
  if ((JSON.parse(readFileSync(path, "utf8")) as { version?: unknown }).version !== 1) return;
  copyFileSync(path, copy);
}

/** Write to a sibling and rename: a crash leaves the old file or the new one, never half of one. */
export function writeLabelFile(dir: string, file: LabelFile): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = labelPath(dir);
  const next = join(dirname(path), ".labels.json.next");
  writeFileSync(next, `${JSON.stringify(LabelFile.parse(file), null, 1)}\n`, { mode: 0o600 });
  renameSync(next, path);
}
