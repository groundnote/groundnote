/**
 * Q17 suggestions (docs/proposals/q17-one-off.md, "Review mode"): sorts every case of the label sample into
 * the scheme with the subscription runner (`claude -p`, the way of the practice tests) and writes the answers
 * next to the labels, outside the repository. Resumes: a case with a suggestion is not asked again. Once the
 * review mode has begun, only the cases still open in pass 1 are asked (the `unklar` ones to be shown again
 * included); a changed prompt sets the earlier file aside as `suggestions.<prompt_id>.json`.
 *
 *   pnpm eval:one-off-suggest            all cases without a suggestion
 *   options: --scopes <dir>  --out <dir>  --model <id>  --parallel <n>  --limit <n>  --command <path>
 */
import { existsSync, renameSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { parseArgs } from "node:util";
import { LIST_PRICES, listCostUsd } from "../../src/config/memory/prices.js";
import { claudeCliModel } from "../../src/extraction/claude-cli.js";
import { openInPassOne, readLabelFile, requeueUnclear } from "./labels.js";
import { readProposal } from "./proposals.js";
import {
  ANSWER_SCHEMA,
  PROMPT_ID,
  SUGGEST_MODEL,
  SYSTEM_PROMPT,
  parseAnswer,
  readSuggestionFile,
  suggestionPath,
  userPrompt,
  writeSuggestionFile,
  type SuggestionFile,
} from "./suggestions.js";

const PRAXIS = join(homedir(), ".groundnote-praxis");
const REPO = resolve(import.meta.dirname, "../..");

const { values } = parseArgs({
  options: {
    scopes: { type: "string", default: join(PRAXIS, "r3", "data", "scopes") },
    out: { type: "string", default: join(PRAXIS, "labels", "q17") },
    model: { type: "string", default: SUGGEST_MODEL },
    parallel: { type: "string", default: "4" },
    limit: { type: "string" },
    command: { type: "string", default: "claude" },
  },
});

function fail(message: string): never {
  process.stderr.write(`${message}\n`);
  process.exit(1);
}

const out = resolve(values.out);
const rel = relative(REPO, out);
if (!(rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel))) fail("--out liegt im Repository; Vorschläge gehören nach ~/.groundnote-praxis.");
const price = LIST_PRICES[values.model];
if (price === undefined) fail(`Kein Listenpreis für ${values.model}: die Kosten ließen sich nicht messen.`);
const parallel = Number(values.parallel);
if (!Number.isInteger(parallel) || parallel < 1 || parallel > 8) fail("--parallel ist 1 bis 8.");

const labels = readLabelFile(out) ?? fail("Keine Labeldatei: erst `pnpm eval:one-off-label` starten.");
const frozenModel = labels.review === undefined ? undefined : (labels.review.updates?.at(-1)?.model ?? labels.review.model);
if (frozenModel !== undefined && frozenModel !== values.model) fail(`Eingefroren sind Vorschläge von ${frozenModel}; neue müssen vom selben Modell kommen.`);
let existing = readSuggestionFile(out);
if (existing !== null && existing.seed !== labels.seed) fail("Die Vorschläge gehören zu einer anderen Stichprobe; sie braucht ein neues --out.");
if (existing !== null && existing.model !== values.model) fail(`Vorschläge stammen von ${existing.model}; ein anderes Modell braucht ein neues --out.`);
if (existing !== null && existing.prompt_id !== PROMPT_ID) {
  // The frozen copy in the label file stays; the file of the earlier prompt is kept beside, never overwritten.
  const aside = join(out, `suggestions.${existing.prompt_id}.json`);
  if (existsSync(aside)) fail(`${aside} gibt es schon; bitte von Hand prüfen.`);
  renameSync(suggestionPath(out), aside);
  process.stdout.write(`Vorschläge des Prompts ${existing.prompt_id} beiseitegelegt: ${aside}\n`);
  existing = null;
}
const file: SuggestionFile = existing ?? { version: 1, model: values.model, prompt_id: PROMPT_ID, seed: labels.seed, suggestions: {}, runs: [] };
/** The cases the label tool will need: the whole sample before the review, afterwards those open in pass 1. */
function wanted(): string[] {
  if (labels.review === undefined) return labels.sample;
  const copy = structuredClone(labels);
  requeueUnclear(copy);
  return openInPassOne(copy);
}
const target = wanted();
const open = target.filter((ref) => file.suggestions[ref] === undefined);
const limit = values.limit === undefined ? open.length : Number(values.limit);
if (!Number.isInteger(limit) || limit < 1) fail("--limit ist eine ganze Zahl über 0.");
const todo = open.slice(0, limit);

const model = claudeCliModel({ command: values.command, model: values.model, timeoutMs: 120_000 });
const started = new Date();
const run = { calls: 0, failures: 0, input_tokens: 0, output_tokens: 0 };
let next = 0;

async function ask(ref: string): Promise<void> {
  const view = readProposal(values.scopes, ref);
  for (let attempt = 1; attempt <= 2; attempt++) {
    const t0 = Date.now();
    run.calls++;
    try {
      const answer = await model.complete({ system: SYSTEM_PROMPT, user: userPrompt(view) }, { maxTokens: 1024, schema: ANSWER_SCHEMA });
      run.input_tokens += answer.usage.input_tokens;
      run.output_tokens += answer.usage.output_tokens;
      const suggested = parseAnswer(answer.text);
      file.suggestions[ref] = { ...suggested, input_tokens: answer.usage.input_tokens, output_tokens: answer.usage.output_tokens, ms: Date.now() - t0 };
      writeSuggestionFile(out, file);
      return;
    } catch (error) {
      // A failed case stays without a suggestion and is asked again by the next start.
      run.failures++;
      process.stderr.write(`\nFehlversuch ${String(attempt)}: ${error instanceof Error ? error.message.slice(0, 200) : "unbekannt"}\n`);
    }
  }
}

async function worker(): Promise<void> {
  for (;;) {
    const ref = todo[next++];
    if (ref === undefined) return;
    await ask(ref);
    process.stdout.write(`\r${String(target.filter((r) => file.suggestions[r] !== undefined).length)}/${String(target.length)} · Fehlversuche ${String(run.failures)}`);
  }
}

await Promise.all(Array.from({ length: Math.min(parallel, Math.max(todo.length, 1)) }, () => worker()));
const finished = new Date();
file.runs.push({
  started_at: started.toISOString(),
  finished_at: finished.toISOString(),
  ...run,
  list_cost_usd: Math.round(listCostUsd(run, price) * 10_000) / 10_000,
  wall_s: Math.round((finished.getTime() - started.getTime()) / 100) / 10,
});
writeSuggestionFile(out, file);
const missing = target.filter((ref) => file.suggestions[ref] === undefined).length;
process.stdout.write(`\n${JSON.stringify({ model: file.model, prompt_id: file.prompt_id, wanted: target.length, suggested: target.length - missing, missing, run: file.runs.at(-1) }, null, 1)}\n`);
if (missing > 0 && values.limit === undefined) process.exitCode = 1;
