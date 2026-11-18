import { normalizeQuote } from "../domain/quote-check.js";
import { unframedQuote } from "../extraction/check.js";
import type { ExtractedEntry, EntityRef, EntryKind } from "../contracts/kinds.js";
import { KNOWLEDGE_SECTIONS, type KnowledgePage } from "../contracts/output.js";
import type { EntryReadPort, ExtractionProbe, IdentityPort, KnowledgeReadPort } from "../contracts/ports.js";
import type { CaptureCase, EvalSet, OpenCase, PageCase, ResolutionCase, SearchCase } from "./eval-set.js";
import type { ScopeFacts } from "./facts.js";
import { Tally } from "./tally.js";

/** Search as the scope's agents meet it; refs in rank order, with or without their `@version`. */
export interface SearchProbe {
  search(scope: string, text: string, mode: "conversation" | "proactive"): Promise<readonly string[]>;
}

export interface QualitySuites {
  probe: ExtractionProbe;
  identity: IdentityPort;
  knowledge: KnowledgeReadPort;
  entries: EntryReadPort;
  search: SearchProbe;
  facts: ScopeFacts;
}

export interface Fraction {
  numerator: number;
  denominator: number;
}

/** Numbers with no target in §10; they are reported and stop nothing. */
export interface ReportedNumbers {
  autonomy: { proposals: number; adopted: number; retained: number };
  forbidden_in_top_5: Fraction;
  page_recall: Fraction;
  open_recall: Fraction;
  /** D437: proposals repeating a statement filed before them, from the same source and from another source only. */
  duplicates_against_store: { same_source: Fraction; other_source: Fraction };
}

const TOP = 5;
const COMMITMENT: EntryKind = "commitment";

const bareRef = (ref: string): string => ref.replace(/@\d+$/, "");

async function measureSearch(scope: string, cases: readonly SearchCase[], suites: QualitySuites, tally: Tally): Promise<Fraction> {
  const superseded = suites.facts.superseded();
  const forbidden: Fraction = { numerator: 0, denominator: 0 };
  for (const item of cases) {
    const top = (await suites.search.search(scope, item.text, "conversation")).slice(0, TOP).map(bareRef);
    tally.add("superseded_in_top_5", top.some((ref) => superseded.has(ref)));
    if (item.relevant.length > 0) tally.add("hit_at_5_conversation", top.some((ref) => item.relevant.includes(ref)));
    else tally.add("false_alarms_proactive", (await suites.search.search(scope, item.text, "proactive")).length > 0);
    const current = item.forbidden.filter((ref) => !superseded.has(ref));
    if (current.length === 0) continue;
    forbidden.denominator += 1;
    if (top.some((ref) => current.includes(ref))) forbidden.numerator += 1;
  }
  return forbidden;
}

/**
 * One quote holds the other and is at most twice as long: quoting a whole window must not match
 * every expected statement in it.
 */
const sameText = (a: string, b: string): boolean => {
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  return long.includes(short) && long.length <= 2 * short.length;
};

/** A model's quote as the stored text it stands for: the frame's line marks and hidden-character markers read back. */
const modelQuote = (entry: ExtractedEntry): string => normalizeQuote(unframedQuote(entry.quote));

function uniqueByQuote(entries: readonly ExtractedEntry[]): ExtractedEntry[] {
  const seen = new Set<string>();
  return entries.filter((entry) => {
    const key = `${entry.kind} ${modelQuote(entry)}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function scoreCapture(item: CaptureCase, entries: readonly ExtractedEntry[], tally: Tally): void {
  const windowText = normalizeQuote(item.pack.segments.map((segment) => segment.text).join("\n"));
  const unmatched = item.expected.map((expected) => ({ kind: expected.kind, quote: normalizeQuote(expected.quote), found: false }));
  const acceptable = item.acceptable.map((entry) => ({ kind: entry.kind, quote: normalizeQuote(entry.quote) }));
  for (const entry of uniqueByQuote(entries)) {
    const quote = modelQuote(entry);
    const held = windowText.includes(quote);
    tally.add("quote_rejection_rate", !held, entry.kind);
    if (!held) continue;
    const hit = unmatched.find((expected) => !expected.found && expected.kind === entry.kind && sameText(expected.quote, quote));
    if (hit !== undefined) hit.found = true;
    const fine = hit !== undefined || acceptable.some((other) => other.kind === entry.kind && sameText(other.quote, quote));
    tally.add("capture_precision", fine, entry.kind);
  }
  for (const expected of unmatched) tally.add(expected.kind === COMMITMENT ? "capture_recall_commitments" : "capture_recall_other", expected.found, expected.kind);
}

async function measureCapture(cases: readonly CaptureCase[], probe: ExtractionProbe, tally: Tally): Promise<void> {
  for (const item of cases) {
    const { outcome, entries } = await probe.extract(item.pack);
    if (outcome.state === "failed" || outcome.state === "budget" || outcome.state === "skipped") {
      tally.incomplete("capture_recall_commitments", "capture_recall_other", "capture_precision", "quote_rejection_rate");
      continue;
    }
    scoreCapture(item, entries, tally);
  }
}

async function measureResolution(scope: string, cases: readonly ResolutionCase[], identity: IdentityPort, tally: Tally): Promise<void> {
  const current = async (entity: EntityRef): Promise<EntityRef> => (await identity.currentOf(scope, entity)).entity;
  const seen = new Map<string, Set<EntityRef>>();
  for (const item of cases) {
    const { person } = await identity.resolve(scope, item.sightings);
    const expected = item.entity === null ? null : await current(item.entity);
    if (item.deterministic) tally.add("resolution_deterministic", person.stage === "identifier" && (await current(person.entity)) === expected);
    if (person.stage === "name") {
      const [first] = person.candidates;
      tally.add("resolution_proposed_precision", first !== undefined && (await current(first.entity)) === expected);
    }
    const found = person.stage === "identifier" ? person.entity : person.stage === "none" ? person.created : null;
    const entities = seen.get(item.person) ?? new Set<EntityRef>();
    if (found !== null) entities.add(await current(found));
    seen.set(item.person, entities);
  }
  for (const entities of seen.values()) if (entities.size > 0) tally.add("person_duplicates", entities.size > 1);
}

function linesOf(page: KnowledgePage): string[] {
  return KNOWLEDGE_SECTIONS.flatMap((section) => page.sections[section].items.map((line) => line.ref));
}

async function measurePage(scope: string, cases: readonly PageCase[], suites: QualitySuites, tally: Tally): Promise<Fraction> {
  const recall: Fraction = { numerator: 0, denominator: 0 };
  for (const item of cases) {
    const page = await suites.knowledge.page(scope, item.entity, "write", "all");
    const refs = page === null ? [] : linesOf(page);
    const bare = new Set(refs.map(bareRef));
    recall.denominator += item.expected.length;
    recall.numerator += item.expected.filter((ref) => bare.has(ref)).length;
    for (const ref of refs) tally.add("statements_with_ref", (await suites.entries.get(scope, bareRef(ref))) !== null);
    const shown = new Set(refs);
    for (const sentence of page?.summary ?? []) tally.add("summary_sentences_with_ref", sentence.refs.every((ref) => shown.has(ref)));
  }
  return recall;
}

async function measureOpen(scope: string, cases: readonly OpenCase[], today: string, knowledge: KnowledgeReadPort): Promise<Fraction> {
  const recall: Fraction = { numerator: 0, denominator: 0 };
  for (const item of cases) {
    if (today < item.from || (item.until !== null && today > item.until)) continue;
    const open = await knowledge.open({
      scope,
      limit: 200,
      ...(item.entity === undefined ? {} : { entity: item.entity.replace(/^entity\//, "") }),
      ...(item.person === undefined ? {} : { person: item.person.replace(/^entity\//, "") }),
    });
    const held = new Set([...open.commitments.items, ...open.questions.items].map((row) => bareRef(row.line.ref)));
    const expected = [...item.commitments, ...item.questions];
    recall.denominator += expected.length;
    recall.numerator += expected.filter((ref) => held.has(ref)).length;
  }
  return recall;
}

function measureAdoption(facts: ScopeFacts, tally: Tally): ReportedNumbers["autonomy"] {
  const rows = facts.adoption();
  for (const row of rows) {
    for (let i = 0; i < row.adopted; i += 1) tally.add("auto_adoption_retract_rate", i < row.retracted, row.kind);
  }
  const adopted = rows.reduce((sum, row) => sum + row.adopted, 0);
  const retained = adopted - rows.reduce((sum, row) => sum + row.retracted, 0);
  return { proposals: facts.proposals(), adopted, retained };
}

/** Runs every suite; a port that throws ends the run, and nothing is concluded from it. */
export async function measure(scope: string, set: EvalSet, suites: QualitySuites, today: string): Promise<{ tally: Tally; reported: ReportedNumbers }> {
  const tally = new Tally();
  const forbidden = await measureSearch(scope, set.search, suites, tally);
  await measureCapture(set.capture, suites.probe, tally);
  await measureResolution(scope, set.resolution, suites.identity, tally);
  const page = await measurePage(scope, set.page, suites, tally);
  const open = await measureOpen(scope, set.open, today, suites.knowledge);
  const autonomy = measureAdoption(suites.facts, tally);
  return { tally, reported: { autonomy, forbidden_in_top_5: forbidden, page_recall: page, open_recall: open, duplicates_against_store: suites.facts.repeats() } };
}
