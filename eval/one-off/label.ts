/**
 * Q17 label tool (docs/proposals/q17-one-off.md, measurement): one person labels the rule and note
 * proposals of a practice run blind to every detector output, by keyboard; `einmalig-relevant` also asks where
 * it belongs. Pass 1 is the review mode: a suggestion of `pnpm eval:one-off-suggest` per case, Enter takes it,
 * a digit changes it; a fixed blind control group of 50 is mixed in without one. A changed prompt brings new
 * suggestions for the refs still open in pass 1 only. Pass 2 labels the blind group
 * again a day later, pass 3 decides its disagreements. Mac only, local only: it reads the scope files
 * read-only and writes its labels outside the repository after every key.
 *
 *   pnpm eval:one-off-label            next open pass (1, then 2, then 3)
 *   pnpm eval:one-off-label status     counts, agreement and kappa, no content
 *   options: --pass 1|2|3  --scopes <dir>  --out <dir>  --seed <text>  --size <n>
 */
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import {
  PASSES,
  PASS_KEY,
  acceptSuggestion,
  afterLabel,
  blockedReason,
  currentPromptId,
  drawSample,
  keepVersion1,
  needsNote,
  openInPassOne,
  orderOf,
  readLabelFile,
  refAt,
  requeueUnclear,
  resumeAt,
  shownSuggestion,
  startReview,
  summarize,
  updateSuggestions,
  writeLabelFile,
  type Label,
  type LabelFile,
  type Pass,
  type PassState,
  type Target,
} from "./labels.js";
import { readFrame, readProposal, shownContext, type ProposalView } from "./proposals.js";
import { PROMPT_ID, readSuggestionFile, type SuggestionFile } from "./suggestions.js";

const PRAXIS = join(homedir(), ".groundnote-praxis");
const REPO = resolve(import.meta.dirname, "../..");
const CONTEXT_CHARS = 1800;
const KEYS: Readonly<Record<string, Label>> = {
  "1": "dauerhaft",
  "2": "einmalig-relevant",
  "3": "einmalig-ohne-wert",
  "4": "unklar",
  "5": "entscheidung-verlauf",
  "6": "falsch-extrahiert",
  "7": "quelle-nicht-kopieren",
};
const TARGET_KEYS: Readonly<Record<string, Target>> = { c: "commitment", o: "note", e: "event" };
const ZONE = "Europe/Berlin";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    pass: { type: "string" },
    scopes: { type: "string", default: join(PRAXIS, "r3", "data", "scopes") },
    out: { type: "string", default: join(PRAXIS, "labels", "q17") },
    seed: { type: "string", default: "q17-praxis-3" },
    size: { type: "string", default: "250" },
  },
});

function fail(message: string): never {
  process.stderr.write(`${message}\n`);
  process.exit(1);
}

/** Labels are case data: they never land in the repository, whatever `--out` says. */
function outsideRepo(dir: string): string {
  const path = resolve(dir);
  const rel = relative(REPO, path);
  const outside = rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel);
  if (!outside) fail("--out liegt im Repository; Labels gehören nach ~/.groundnote-praxis.");
  return path;
}

function start(out: string): LabelFile {
  const existing = readLabelFile(out);
  if (existing !== null) return existing;
  const frame = readFrame(values.scopes);
  const size = Number(values.size);
  if (!Number.isInteger(size) || size < 1) fail("--size muss eine ganze Zahl über 0 sein.");
  const file: LabelFile = {
    version: 2,
    seed: values.seed,
    created_at: new Date().toISOString(),
    frame: { hits: frame.hits.length, non_hits: frame.nonHits.length },
    sample: drawSample(frame.hits, frame.nonHits, size, values.seed),
    passes: {},
  };
  writeLabelFile(out, file);
  return file;
}

/** The suggestion file of the current prompt, covering `refs`; anything else stops the tool. */
function currentSuggestions(out: string, file: LabelFile, refs: readonly string[]): SuggestionFile {
  const suggestions = readSuggestionFile(out);
  if (suggestions === null) fail("Keine Vorschläge: erst `pnpm eval:one-off-suggest` laufen lassen.");
  if (suggestions.seed !== file.seed) fail("Die Vorschläge gehören zu einer anderen Stichprobe.");
  if (suggestions.prompt_id !== PROMPT_ID) fail(`Die Vorschläge stammen von Prompt ${suggestions.prompt_id}, gültig ist ${PROMPT_ID}: erst \`pnpm eval:one-off-suggest\` laufen lassen.`);
  const missing = refs.filter((ref) => suggestions.suggestions[ref] === undefined).length;
  if (missing > 0) fail(`${String(missing)} Fälle ohne Vorschlag: \`pnpm eval:one-off-suggest\` erneut starten.`);
  return suggestions;
}

function suggestedFor(suggestions: SuggestionFile, refs: readonly string[]): Record<string, { label: Label; target?: Target; reason: string }> {
  return Object.fromEntries(refs.map((ref) => {
    const { label, target, reason } = suggestions.suggestions[ref] ?? fail("Vorschlag fehlt.");
    return [ref, { label, ...(target === undefined ? {} : { target }), reason }];
  }));
}

/**
 * Pass 1 runs as the review mode: it freezes the complete suggestions into the label file once. A changed prompt
 * freezes new suggestions for the open refs, from the same model as before.
 */
function ensureReview(out: string, file: LabelFile): void {
  if (file.review === undefined) {
    const suggestions = currentSuggestions(out, file, file.sample);
    startReview(file, { model: suggestions.model, prompt_id: suggestions.prompt_id, suggested: suggestedFor(suggestions, file.sample), hits: new Set(readFrame(values.scopes).hits), now: new Date() });
    return;
  }
  if (currentPromptId(file.review) === PROMPT_ID) return;
  const open = openInPassOne(file);
  const suggestions = currentSuggestions(out, file, open);
  const model = file.review.updates?.at(-1)?.model ?? file.review.model;
  if (suggestions.model !== model) fail(`Die Vorschläge stammen von ${suggestions.model}, eingefroren ist ${model}: der Vergleich braucht dasselbe Modell.`);
  updateSuggestions(file, { model: suggestions.model, prompt_id: suggestions.prompt_id, suggested: suggestedFor(suggestions, open), now: new Date() });
  process.stdout.write(`Neue Vorschläge (Prompt ${PROMPT_ID}) für ${String(open.length)} offene Fälle übernommen.\n`);
}

function nextPass(file: LabelFile): Pass | null {
  return PASSES.find((p) => file.passes[PASS_KEY[p]]?.completed_at === undefined) ?? null;
}

function passState(file: LabelFile, pass: Pass): PassState {
  const existing = file.passes[PASS_KEY[pass]];
  if (existing !== undefined) return existing;
  const state: PassState = { order: orderOf(file, pass), labels: {} };
  file.passes[PASS_KEY[pass]] = state;
  return state;
}

const dim = (t: string): string => `\x1b[2m${t}\x1b[0m`;
const bold = (t: string): string => `\x1b[1m${t}\x1b[0m`;
const mark = (t: string): string => `\x1b[7m${t}\x1b[0m`;

function when(iso: string): string {
  return new Intl.DateTimeFormat("de-DE", { timeZone: ZONE, dateStyle: "medium", timeStyle: "short" }).format(new Date(iso));
}

function indent(text: string): string {
  return text.replace(/^/gmu, "  ");
}

/** The context around the quote, the quote's span marked. */
function contextBlock(view: ProposalView): string {
  if (view.context.length === 0) return dim("  (Zitat im gespeicherten Text nicht gefunden)");
  const lines = shownContext(view.context, view.quote, CONTEXT_CHARS).map((l) => {
    const text = `${l.before}${l.quoted === "" ? "" : mark(l.quoted)}${l.after}`;
    return l.speaker === null ? text : `${bold(l.speaker)}: ${text}`;
  });
  return indent(lines.join("\n"));
}

function render(file: LabelFile, pass: Pass, state: PassState, at: number, note: string | undefined): void {
  const ref = refAt(state, at);
  const view = readProposal(values.scopes, ref);
  const given = state.labels[ref];
  const done = Object.keys(state.labels).length;
  const out: string[] = ["\x1b[2J\x1b[H"];
  out.push(dim(`Durchgang ${String(pass)} · ${String(at + 1)}/${String(state.order.length)} · ${String(done)} gelabelt`));
  out.push(`${dim("Art")} ${view.kind}   ${dim("Quelle")} ${view.source.kind}${view.source.title === null ? "" : ` · ${view.source.title}`}`);
  out.push(`${dim("Datum")} ${when(view.saidAt)}   ${dim("Sprecher")} ${view.speaker ?? "–"}${view.source.sender === null ? "" : `   ${dim("Absender")} ${view.source.sender}`}`);
  out.push("", bold("AUSSAGE"), indent(view.statement), "", bold("ZITAT"), indent(view.quote), "", bold("UMFELD"), contextBlock(view), "");
  if (pass === 3) {
    const one = file.passes["1"]?.labels[ref];
    const two = file.passes["2"]?.labels[ref];
    out.push(`${dim("Durchgang 1")} ${one?.label ?? "–"}${one?.target === undefined ? "" : ` → ${one.target}`}${one?.note === undefined ? "" : ` (${one.note})`}   ${dim("Durchgang 2")} ${two?.label ?? "–"}${two?.target === undefined ? "" : ` → ${two.target}`}${two?.note === undefined ? "" : ` (${two.note})`}`);
  }
  if (pass === 1) {
    const suggestion = shownSuggestion(file, pass, ref);
    out.push(suggestion === null ? `${bold("VORSCHLAG")} ${dim("keiner, bitte selbst einordnen")}` : `${bold("VORSCHLAG")} ${suggestion.label}${suggestion.target === undefined ? "" : ` → ${suggestion.target}`}   ${dim(suggestion.reason)}`);
    for (const earlier of [file.review?.earlier[ref], file.review?.requeued?.[ref]]) {
      if (earlier !== undefined) out.push(`${dim("früher")} ${earlier.label}${earlier.note === undefined ? "" : ` · ${earlier.note}`}`);
    }
  }
  if (given !== undefined) out.push(`${dim("bisher")} ${given.label}${given.target === undefined ? "" : ` → ${given.target}`}${given.note === undefined ? "" : ` · ${given.note}`}`);
  if (note !== undefined) out.push(`${dim("Notiz")} ${note}`);
  out.push(dim(`${shownSuggestion(file, pass, ref) === null ? "" : "Enter passt · "}1 dauerhaft · 2 einmalig-relevant · 3 einmalig-ohne-wert · 4 unklar · 5 entscheidung-verlauf · 6 falsch-extrahiert · 7 quelle-nicht-kopieren · ← / b zurück · n Notiz · q Ende`));
  process.stdout.write(`${out.join("\n")}\n`);
}

async function askNote(current: string | undefined): Promise<string | undefined> {
  process.stdin.setRawMode(false);
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const answer = (await rl.question(`Notiz${current === undefined ? "" : ` [${current}]`}: `)).trim().slice(0, 500);
  rl.close();
  process.stdin.setRawMode(true);
  process.stdin.resume();
  return answer === "" ? current : answer;
}

function nextKey(): Promise<string> {
  return new Promise((resolveKey) => process.stdin.once("data", (data: Buffer) => { resolveKey(data.toString("utf8")); }));
}

/** After a label: closes the pass when it is full, saves, and returns the next position, or -1 at the end. */
function advance(out: string, file: LabelFile, state: PassState, at: number): number {
  const next = afterLabel(state, at, new Date());
  writeLabelFile(out, file);
  return next;
}

async function label(out: string, file: LabelFile): Promise<void> {
  // Before choosing the pass: a pass 1 that was complete reopens for its requeued refs.
  const requeued = requeueUnclear(file);
  if (requeued > 0) {
    writeLabelFile(out, file);
    process.stdout.write(`${String(requeued)} unklar-Fälle kommen am Ende von Durchgang 1 erneut.\n`);
  }
  const requested = values.pass === undefined ? nextPass(file) : (Number(values.pass) as Pass);
  if (requested === null) { process.stdout.write("Alle Durchgänge abgeschlossen.\n"); return; }
  if (!PASSES.includes(requested)) fail("--pass ist 1, 2 oder 3.");
  const blocked = blockedReason(file, requested, new Date());
  if (blocked !== null) fail(blocked);
  if (requested === 1) ensureReview(out, file);
  const state = passState(file, requested);
  if (state.order.length === 0) {
    state.completed_at = new Date().toISOString();
    writeLabelFile(out, file);
    process.stdout.write(`Durchgang ${String(requested)}: nichts zu tun.\n`);
    return;
  }
  writeLabelFile(out, file);
  if (!process.stdin.isTTY) fail("Das Werkzeug braucht ein Terminal.");
  process.stdin.setRawMode(true);
  process.stdin.resume();
  let at = Math.min(resumeAt(state), state.order.length - 1);
  let note: string | undefined;
  let shown = Date.now();
  let shownRef = refAt(state, at);
  render(file, requested, state, at, note);
  for (;;) {
    const key = await nextKey();
    const ref = refAt(state, at);
    if (key === "q" || key === "\x03") break;
    if (key === "b" || key === "\x1b[D" || key === "\x7f") {
      if (at > 0) at--;
      note = undefined;
    } else if (key === "n") {
      const typing = Date.now();
      note = await askNote(note ?? state.labels[ref]?.note);
      shown += Date.now() - typing;
      const given = state.labels[ref];
      if (given !== undefined && note !== undefined) { state.labels[ref] = { ...given, note }; writeLabelFile(out, file); }
    } else if (key === "\r" || key === "\n") {
      const suggestion = shownSuggestion(file, requested, ref);
      if (suggestion === null) continue;
      if (needsNote(suggestion.label, note, state.labels[ref])) {
        // An `unklar` taken over still needs its one line why.
        const typing = Date.now();
        note = await askNote(undefined);
        shown += Date.now() - typing;
        if (note === undefined) { render(file, requested, state, at, note); continue; }
      }
      state.labels[ref] = acceptSuggestion(suggestion, state.labels[ref], note, new Date(), Date.now() - shown);
      at = advance(out, file, state, at);
      note = undefined;
      if (at === -1) break;
    } else {
      const chosen = KEYS[key];
      if (chosen === undefined) continue;
      let target: Target | undefined;
      if (chosen === "einmalig-relevant") {
        process.stdout.write(`${bold("Ablage?")} c Zusage (commitment) · o Notiz mit Ablauf (note) · e Ereignis (event) · andere Taste bricht ab\n`);
        target = TARGET_KEYS[await nextKey()];
        if (target === undefined) { render(file, requested, state, at, note); continue; }
      }
      if (needsNote(chosen, note, state.labels[ref])) {
        // The scheme asks one line why a case is unclear.
        const typing = Date.now();
        note = await askNote(undefined);
        shown += Date.now() - typing;
        if (note === undefined) { render(file, requested, state, at, note); continue; }
      }
      const before = state.labels[ref];
      const kept = note ?? before?.note;
      // A correction keeps the time of the first decision: the speed target is about that one.
      state.labels[ref] = { label: chosen, ...(target === undefined ? {} : { target }), ...(kept === undefined ? {} : { note: kept }), at: new Date().toISOString(), ms: before?.ms ?? Date.now() - shown };
      at = advance(out, file, state, at);
      note = undefined;
      if (at === -1) break;
    }
    // The clock runs per proposal: a note or a cancelled choice does not restart it, a new proposal does.
    if (refAt(state, at) !== shownRef) {
      shown = Date.now();
      shownRef = refAt(state, at);
    }
    render(file, requested, state, at, note);
  }
  process.stdin.setRawMode(false);
  process.stdin.pause();
  process.stdout.write(`\n${JSON.stringify(summarize(file), null, 1)}\n`);
}

const out = outsideRepo(values.out);
const command = positionals[0] ?? "label";
if (command === "status") {
  const file = readLabelFile(out);
  process.stdout.write(file === null ? "Noch keine Labels.\n" : `${JSON.stringify(summarize(file), null, 1)}\n`);
} else if (command === "label") {
  keepVersion1(out);
  await label(out, start(out));
} else {
  fail(`Unbekannter Befehl: ${command}`);
}
