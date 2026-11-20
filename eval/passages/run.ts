/**
 * Passage recall on real questions (D403, D404): pages of a Notion export as Markdown and colleague
 * questions, both outside the repository. Each page is stored as a Notion source of a connector, cut into
 * passages and embedded; `search()` answers each question with its default limit cut to 5. A question
 * counts as found when a passage head of a gold page is among the first five bundles; every passage head
 * must carry a freshness with `edited_at`, counted per state: without a check port (no network) every head is
 * `unchecked: off` (D408). Prints counts and question ids only, never page or question text.
 *
 *   GROUNDNOTE_PASSAGE_EVAL=<dir> pnpm eval:passages [--model-dir <dir>] [--lexical-only]
 *
 * <dir> holds `corpus/<page-id>.md` (head lines `title:`, `edited:`, `url:`, then `---`, then Markdown)
 * and `questions.json` (`[{id, q, gold: [page-id]}]`).
 */
import { readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { storeAndRefresh } from "../../src/decision/policy/source-refresh.js";
import { SourceRequest } from "../../src/domain/source-schemas.js";
import { jsonLogger } from "../../src/log.js";
import { NO_STAGES, search, type SearchRunSettings, type SearchStages } from "../../src/search/search.js";
import { SearchRequest } from "../../src/search/schemas.js";
import { missingPassageVectors, writePassageVectors } from "../../src/search/semantic/passage-store.js";
import { MODELS } from "../../src/search/semantic/models.js";
import { resolveOptions } from "../../src/search/lexical/options.js";
import { openStores, tempDir } from "../../test/support/db.js";
import { loadEmbedder, stageB } from "../semantic/harness.js";

const SCOPE = "eval";
const TOP = 5;
const FEEDER = "connector:eval-notion";
const log = jsonLogger(() => undefined);

interface Question {
  id: string;
  q: string;
  gold: string[];
}

interface Page {
  id: string;
  title: string;
  edited: string;
  url: string | null;
  segments: { text: string; heading_path?: string[] }[];
}

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i === -1 ? undefined : process.argv[i + 1];
}

/**
 * A page as the Notion connector stores it: a heading is its own segment and carries its path including
 * itself; every other block (paragraph, list item, table row) a segment under the headings above it.
 */
export function parsePage(file: string, raw: string): Page {
  const [head = "", ...rest] = raw.split(/^---$/m);
  const field = (name: string): string | null => new RegExp(`^${name}: (.*)$`, "m").exec(head)?.[1]?.trim() ?? null;
  const path: string[] = [];
  const segments: Page["segments"] = [];
  for (const block of rest.join("---").split(/\n\s*\n|\n(?=[-*] |\d+\. |\|)/)) {
    const text = block.trim();
    if (text === "") continue;
    const heading = /^(#{1,3}) (.+)$/.exec(text);
    if (heading !== null) {
      const level = (heading[1] ?? "#").length;
      path.length = Math.min(path.length, level - 1);
      path.push((heading[2] ?? "").trim());
    }
    segments.push({ text, ...(path.length === 0 ? {} : { heading_path: [...path] }) });
  }
  const edited = field("edited") ?? "";
  return { id: `notion:${basename(file, ".md")}`, title: field("title") ?? basename(file, ".md"), edited, url: field("url"), segments };
}

const SETTINGS: SearchRunSettings = {
  zone: "Europe/Berlin",
  synonyms: [],
  languages: ["de", "en"],
  minCoverage: 0,
  recheckAfterDays: 180,
  proposedMinConfidence: null,
  lexical: resolveOptions({ synonyms: [], languages: ["de", "en"] }),
};

async function main(): Promise<void> {
  const dir = process.env.GROUNDNOTE_PASSAGE_EVAL;
  if (dir === undefined || dir === "") throw new Error("set GROUNDNOTE_PASSAGE_EVAL to the directory with corpus/ and questions.json");
  const questions = JSON.parse(readFileSync(join(dir, "questions.json"), "utf8")) as Question[];
  const files = readdirSync(join(dir, "corpus")).filter((f) => f.endsWith(".md"));
  const stores = openStores(tempDir("groundnote-passage-eval-"), [SCOPE]);
  stores.scopes.create(SCOPE);
  const db = stores.scopes.open(SCOPE);
  const now = new Date();
  for (const file of files) {
    const page = parsePage(file, readFileSync(join(dir, "corpus", file), "utf8"));
    const request = SourceRequest.parse({
      scope: SCOPE,
      source: { kind: "notion", id: page.id, title: page.title, occurred_at: page.edited, sender: null, link: page.url },
      segments: page.segments.map((s) => ({ start_s: 0, speaker: null, ...s })),
      attachments: [],
    });
    const stored = storeAndRefresh(db, request, { feeder: FEEDER, now, search: SETTINGS, approval: undefined, release: undefined, log, agentEmails: new Set() });
    if (!stored.ok) throw new Error(`page ${page.id} not stored: ${stored.conflict}`);
  }
  let stages: SearchStages = NO_STAGES;
  if (!process.argv.includes("--lexical-only")) {
    const spec = MODELS["granite-embedding-311m-multilingual-r2"];
    const handle = await loadEmbedder(arg("--model-dir") ?? join(homedir(), ".groundnote-eval", "models"), spec);
    const ready = await handle.ready;
    if (ready.state !== "ready") throw new Error("embedder not ready");
    const missing = missingPassageVectors(db, spec);
    for (let i = 0; i < missing.length; i += 16) {
      const batch = missing.slice(i, i + 16);
      const vectors = await ready.embedder.embed(
        batch.map((m) => m.text),
        "document",
      );
      writePassageVectors(db, batch.map((m, j) => ({ seq: m.seq, model: spec.id, dims: spec.dims, textSha256: m.textSha256, vector: vectors[j] ?? new Float32Array(spec.dims) })), now);
    }
    stages = { b: stageB(handle, log), c: null };
  }
  const passages = db.prepare("SELECT count(*) FROM passage").pluck().get() as number;
  let found = 0;
  let headsWithFreshness = 0;
  const freshness: Record<string, number> = {};
  let passageHeads = 0;
  const missed: string[] = [];
  for (const question of questions) {
    const answer = await search(
      { scopes: { open: () => db }, settings: SETTINGS, stages, now: () => now, log },
      { grantId: "service:eval", kind: "service", channel: "api" },
      SearchRequest.parse({ scopes: [SCOPE], text: question.q, limit: TOP }),
    );
    const gold = new Set(question.gold.map((id) => `notion:${id}`));
    let hit = false;
    for (const bundle of answer.bundles.slice(0, TOP)) {
      if (bundle.head.kind !== "passage") continue;
      passageHeads += 1;
      if (bundle.head.freshness.edited_at !== "") headsWithFreshness += 1;
      const state = bundle.head.freshness.state === "unchecked" || bundle.head.freshness.state === "failed" ? `${bundle.head.freshness.state}:${bundle.head.freshness.reason}` : bundle.head.freshness.state;
      freshness[state] = (freshness[state] ?? 0) + 1;
      if (gold.has(bundle.head.source.id)) hit = true;
    }
    if (hit) found += 1;
    else missed.push(question.id);
  }
  process.stdout.write(
    `${JSON.stringify({ pages: files.length, passages, stage_b: stages.b !== null, questions: questions.length, recall_at_5: found, missed, passage_heads: passageHeads, with_freshness: headsWithFreshness, freshness }, null, 2)}\n`,
  );
}

await main();
