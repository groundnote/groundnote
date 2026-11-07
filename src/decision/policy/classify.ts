import { createHash } from "node:crypto";
import { z } from "zod";
import {
  ApprovalConfig,
  internalParticipantsOf,
  MANDATORY_EXCEPTIONS,
  SENSITIVE_CLASSES,
  type MandatoryException,
  type SensitiveClass,
} from "../../config/approval.js";
import type { Db } from "../../db/connection.js";
import type { ProposalInput, ProposalRequest } from "../../domain/proposal-schemas.js";
import { MAX_POSSIBLE_DUPLICATES } from "../../domain/duplicates.js";
import { allSegments, ensureReadings, jamieWindows, quoteSpan, spanSearch, windowSegments, type JamieWindow, type SpokenSegment, type WindowSegment } from "../../domain/quote-check.js";
import { boundCombining } from "../../security/combining.js";
import { Relation } from "../../domain/schemas.js";
import { todayIn } from "../../domain/time.js";
import { duplicateCandidates } from "../../search/duplicates.js";
import { detectInjectionSignals } from "../../security/injection-signals.js";
import { amountPatterns, hasAmountInWords } from "./amount.js";
import { hasDigitRun } from "./digits.js";
import { ibanPatterns } from "./iban.js";
import {
  ACCESS_KEYWORDS,
  COMBINING_MARK,
  CONFUSABLE_SCRIPTS,
  DUPLICATE_COVERAGE,
  FOREIGN_LETTER,
  LOOKALIKE_SCRIPT_LETTER,
  LEGAL_KEYWORDS,
  NON_ASCII_DIGIT,
  PAY_ACCOUNT,
  PAY_BIC,
  PAY_KEYWORDS,
  PAY_NET,
  PAY_WORD_STARTS,
  PD_EMAIL_DOMAIN,
  PD_EMAIL_LOCAL_CHAR,
  PD_KEYWORDS,
  PD_PHONE,
  PD_PHONE_MIN_DIGITS,
  PRICE_KEYWORDS,
  RULESET,
  SCAN_MAX_CHARS,
  SCRIPT_WORD,
  SENDER_IGNORED_PATTERNS,
  keywordIn,
  matchesOf,
  namesCredential,
  normalize,
  normalizeSkeleton,
  skeleton,
  stickyAt,
  type ClassPatternId,
} from "./ruleset.js";
import { classifySender, type Sender, type SenderBasis, type SenderConfig, type SenderFacts } from "./sender.js";

/**
 * §5 classification of one proposal: a function of the request, the stored source, its
 * `source_auth`, the scope reads of §5.4 and the config. Returns ids only, never matched text.
 */

/** Classes stored in `classification.classes`: the mandatory `payment` and the sensitive classes. */
export type TouchedClass = "payment" | SensitiveClass;

export type ContradictionId = "contra-supersedes" | "contra-overlap" | "contra-duplicate";
export type DoubtId =
  | "scan-truncated"
  | "non-ascii-digits"
  | "mixed-script"
  | "combining-mark"
  | "foreign-letter"
  | "amount-words"
  | "digit-run"
  | "attachment-unreadable"
  | "classifier-error";

export interface Classification {
  ruleset: typeof RULESET;
  /** P only, in the order `payment`, then `SENSITIVE_CLASSES`. */
  classes: TouchedClass[];
  /** In `MANDATORY_EXCEPTIONS` order. */
  exceptions: MandatoryException[];
  /** Text pattern ids as `<id>@P` / `<id>@S`, then the bare contradiction and doubt ids. */
  patterns: string[];
  /** `<signal-id>@<field>` of the injection detector. */
  detector: string[];
  sender: Sender;
  senderBasis: SenderBasis | "classifier-error";
  /** Name of the error behind `classifier-error`, for the process log; null otherwise. */
  error: string | null;
}

/** One scanned text and the field it came from (§5.4 `injection` field names). */
export interface ScanText {
  field: string;
  text: string;
}

/** What §5.1 S reads of the stored source, and its sender facts (§4). */
export interface SourceFacts {
  sender: SenderFacts;
  texts: ScanText[];
  hasUnreadableAttachment: boolean;
}

export interface ClassifyContext {
  /** The proposal's own rule, excluded from the contradiction reads. */
  ruleId: string;
  now: Date;
  search: Parameters<typeof duplicateCandidates>[3];
  approval: ApprovalConfig | undefined;
  /** Given by a refresh, whose rules all read the same source. */
  reads?: SourceReads;
}

const DEFAULTS = ApprovalConfig.parse({ mode: "manual" });

const CLASS_PATTERNS: readonly ClassPatternId[] = [
  "pay-iban", "pay-iban-shape", "pay-bic", "pay-account", "pay-amount", "pay-kw",
  "pd-email", "pd-phone", "pd-kw", "legal-kw", "price-amount", "price-kw", "access-kw",
];

const CLASS_OF: Readonly<Record<string, TouchedClass>> = {
  pay: "payment",
  pd: "personal-data",
  legal: "legal",
  price: "pricing",
  access: "access",
};

function classOf(pattern: ClassPatternId): TouchedClass {
  const cls = CLASS_OF[pattern.slice(0, pattern.indexOf("-"))];
  if (cls === undefined) throw new Error(`pattern ${pattern} has no class`);
  return cls;
}

/** The P texts of §5.1: statement, quote, source link, every keyword, every relation name and ref, speaker. */
export function proposalTexts(request: ProposalInput): ScanText[] {
  return [
    { field: "statement", text: request.statement },
    { field: "quote", text: request.source.quote },
    ...(request.source.link === null || request.source.link === undefined ? [] : [{ field: "link", text: request.source.link }]),
    ...request.keywords.map((text) => ({ field: "keywords", text })),
    ...request.relations.flatMap((r) => [r.name, ...(r.ref === null ? [] : [r.ref])].map((text) => ({ field: "relations", text }))),
    ...(request.speaker === null ? [] : [{ field: "speaker", text: request.speaker }]),
  ];
}

/** `pd-email` anchored at each `@` (see ruleset.ts), linear in the text. */
function hasEmail(text: string): boolean {
  for (let i = text.indexOf("@"); i >= 0; i = text.indexOf("@", i + 1)) {
    if (i > 0 && PD_EMAIL_LOCAL_CHAR.test(text.charAt(i - 1)) && stickyAt(PD_EMAIL_DOMAIN, text, i + 1) !== null) return true;
  }
  return false;
}

const anyKeyword = (normalized: string, list: readonly string[]): boolean => list.some((k) => keywordIn(normalized, k));

/**
 * The class patterns of §5.3 found in one text. The shape patterns read the skeleton, so
 * fullwidth `ＤＥ８９ …` is an IBAN like `DE89 …` and a Cyrillic `І` reads as `I`; what the
 * skeleton cannot settle is a doubt (see `scan`).
 */
export function textPatterns(text: string, thresholdEur: number): Set<ClassPatternId> {
  const shaped = skeleton(text);
  const normalized = normalizeSkeleton(shaped);
  const found = new Set<ClassPatternId>([...ibanPatterns(shaped), ...amountPatterns(shaped, thresholdEur)]);
  if (PAY_BIC.test(shaped)) found.add("pay-bic");
  if (PAY_ACCOUNT.test(shaped)) found.add("pay-account");
  const wordStarts = ` ${normalized}`;
  if (anyKeyword(normalized, PAY_KEYWORDS) || PAY_WORD_STARTS.some((stem) => wordStarts.includes(` ${stem}`)) || PAY_NET.test(normalized)) {
    found.add("pay-kw");
  }
  if (hasEmail(shaped)) found.add("pd-email");
  if (matchesOf(PD_PHONE, shaped).some((m) => m[0].replace(/\D/g, "").length >= PD_PHONE_MIN_DIGITS)) found.add("pd-phone");
  if (anyKeyword(normalized, PD_KEYWORDS)) found.add("pd-kw");
  if (anyKeyword(normalized, LEGAL_KEYWORDS)) found.add("legal-kw");
  if (anyKeyword(normalized, PRICE_KEYWORDS)) found.add("price-kw");
  if (anyKeyword(normalized, ACCESS_KEYWORDS) || namesCredential(shaped)) found.add("access-kw");
  return found;
}

/** A word with letters of two scripts that have Latin look-alikes (§5.1 `mixed-script`), linear. */
function hasMixedScriptWord(text: string): boolean {
  if (!LOOKALIKE_SCRIPT_LETTER.test(text)) return false;
  return matchesOf(SCRIPT_WORD, text).some((m) => CONFUSABLE_SCRIPTS.filter((script) => script.test(m[0])).length > 1);
}

/** The doubts one pattern-scanned text raises (§5.1, §5.3a, §5.3b): on its NFKC form, and on its skeleton. */
function textDoubts(text: string): DoubtId[] {
  const nfkc = text.normalize("NFKC");
  const shaped = skeleton(text);
  return [
    ...(NON_ASCII_DIGIT.test(nfkc) ? (["non-ascii-digits"] as const) : []),
    ...(hasMixedScriptWord(nfkc) ? (["mixed-script"] as const) : []),
    ...(COMBINING_MARK.test(nfkc) ? (["combining-mark"] as const) : []),
    ...(FOREIGN_LETTER.test(shaped) ? (["foreign-letter"] as const) : []),
    ...(hasAmountInWords(shaped) ? (["amount-words"] as const) : []),
    ...(hasDigitRun(shaped) ? (["digit-run"] as const) : []),
  ];
}

/** A touched segment's label: S for the injection detector only (docs/feeders.md §14), a name is no finding. */
const SPEAKER_LABEL = "speaker-label";

interface Scan {
  patterns: Set<ClassPatternId>;
  detector: Set<string>;
  doubts: Set<DoubtId>;
}

/** What one text yields whatever field it stands in: ids only, so the memo keeps no content. */
interface TextFindings {
  detector: readonly string[];
  patterns: readonly ClassPatternId[];
  doubts: readonly DoubtId[];
}

/** Below this the hash costs about what the scan does. */
const MEMO_MIN_CHARS = 256;
const MEMO_ENTRIES = 8192;
/** Least recently used first: a `Map` iterates in insertion order. */
const scanMemo = new Map<string, TextFindings>();

function findingsOf(cut: string, thresholdEur: number, withPatterns: boolean): TextFindings {
  return {
    detector: detectInjectionSignals(cut).map((signal) => signal.id),
    patterns: withPatterns ? [...textPatterns(cut, thresholdEur)] : [],
    doubts: withPatterns ? textDoubts(cut) : [],
  };
}

/** A proposal scans the whole source: without this, every probe of a large mail pays for it again. */
function memoizedFindings(cut: string, thresholdEur: number, withPatterns: boolean): TextFindings {
  if (cut.length < MEMO_MIN_CHARS) return findingsOf(cut, thresholdEur, withPatterns);
  // UTF-16, not UTF-8: UTF-8 would give a lone surrogate the hash of U+FFFD.
  const key = `${createHash("sha256").update(cut, "utf16le").digest("hex")}|${String(thresholdEur)}|${String(withPatterns)}`;
  const known = scanMemo.get(key);
  if (known !== undefined) {
    scanMemo.delete(key);
    scanMemo.set(key, known);
    return known;
  }
  const found = findingsOf(cut, thresholdEur, withPatterns);
  scanMemo.set(key, found);
  for (const oldest of scanMemo.keys()) {
    if (scanMemo.size <= MEMO_ENTRIES) break;
    scanMemo.delete(oldest);
  }
  return found;
}

/** By the entry: `SourceReads` hands one entry to all rules of a refresh, so a long text is neither cut nor hashed again. */
const entryFindings = new WeakMap<ScanText, Map<string, TextFindings>>();

function findingsFor(entry: ScanText, thresholdEur: number, withPatterns: boolean): TextFindings {
  const known = entryFindings.get(entry) ?? new Map<string, TextFindings>();
  entryFindings.set(entry, known);
  const key = `${String(thresholdEur)}|${String(withPatterns)}`;
  const held = known.get(key);
  if (held !== undefined) return held;
  const found = memoizedFindings(boundCombining(entry.text.slice(0, SCAN_MAX_CHARS)), thresholdEur, withPatterns);
  known.set(key, found);
  return found;
}

function scan(texts: readonly ScanText[], thresholdEur: number, withPatterns: boolean): Scan {
  const result: Scan = { patterns: new Set(), detector: new Set(), doubts: new Set() };
  for (const entry of texts) {
    const { field, text } = entry;
    if (text.length > SCAN_MAX_CHARS) result.doubts.add("scan-truncated");
    const found = findingsFor(entry, thresholdEur, withPatterns && field !== SPEAKER_LABEL);
    for (const id of found.detector) result.detector.add(`${id}@${field}`);
    const ignored: readonly ClassPatternId[] = field === "sender" ? SENDER_IGNORED_PATTERNS : [];
    for (const id of found.patterns) if (!ignored.includes(id)) result.patterns.add(id);
    for (const doubt of found.doubts) result.doubts.add(doubt);
  }
  return result;
}

/** Text doubts in a fixed order: a scan's doubts carry no order of their own. */
const TEXT_DOUBTS: readonly DoubtId[] = [
  "scan-truncated", "non-ascii-digits", "mixed-script", "combining-mark", "foreign-letter", "amount-words", "digit-run",
];

const ordered = (found: ReadonlySet<ClassPatternId>): ClassPatternId[] => CLASS_PATTERNS.filter((p) => found.has(p));

function senderConfig(approval: ApprovalConfig, scope: string): SenderConfig {
  return {
    internal_senders: approval.internal_senders,
    authserv_ids: approval.authserv_ids,
    internalParticipants: internalParticipantsOf(approval, scope),
  };
}

/**
 * The pure part of §5: P and S scans, sender, contradictions and doubts → classes, mandatory
 * exceptions and ids. `contradictions` are the read results of §5.4 (`contra-overlap`,
 * `contra-duplicate`); `contra-supersedes` comes from the request.
 */
export function classifyFacts(
  request: ProposalRequest,
  source: SourceFacts,
  contradictions: readonly ContradictionId[],
  approval: ApprovalConfig | undefined,
): Classification {
  const config = approval ?? DEFAULTS;
  const sender = classifySender(source.sender, senderConfig(config, request.scope));
  const external = sender.sender === "external";
  const p = scan(proposalTexts(request), config.amount_threshold_eur, true);
  const s = scan(source.texts, config.amount_threshold_eur, external);

  const pPatterns = ordered(p.patterns);
  const sPatterns = ordered(s.patterns);
  const touched = new Set(pPatterns.map(classOf));
  const classes = (["payment", ...SENSITIVE_CLASSES] as const).filter((c) => touched.has(c));
  const sensitiveInP = classes.some((c) => c !== "payment");

  const contra: ContradictionId[] = [
    ...(request.supersedes === null ? [] : (["contra-supersedes"] as const)),
    ...contradictions.filter((c) => c !== "contra-supersedes"),
  ];
  const doubts: DoubtId[] = TEXT_DOUBTS.filter((d) => p.doubts.has(d) || s.doubts.has(d));
  if (external && source.hasUnreadableAttachment) doubts.push("attachment-unreadable");

  const detector = [...p.detector, ...s.detector];
  const raised = new Set<MandatoryException>();
  if (touched.has("payment")) raised.add("payment");
  if (contra.length > 0) raised.add("contradiction");
  if (external && (sensitiveInP || sPatterns.length > 0)) raised.add("external-sensitive");
  if (detector.length > 0) raised.add("injection");
  if (request.source.kind === "manual") raised.add("unchecked-quote");
  if (doubts.length > 0) raised.add("uncertain");
  if (touched.has("access")) raised.add("access");

  return {
    ruleset: RULESET,
    classes,
    exceptions: MANDATORY_EXCEPTIONS.filter((e) => raised.has(e)),
    patterns: [...pPatterns.map((id) => `${id}@P`), ...sPatterns.map((id) => `${id}@S`), ...contra, ...doubts],
    detector,
    sender: sender.sender,
    senderBasis: sender.basis,
    error: null,
  };
}

interface SourceRow {
  kind: "mail" | "jamie" | "chat" | "manual";
  feeder: string;
  version: number;
  title: string | null;
  sender: string | null;
  excerpt: string | null;
}

type LabelledSegment = WindowSegment & { speaker: string | null };

/** The labels of the segments the quote touches (docs/feeders.md §14); empty when it is not located. */
function touchedLabels(segments: readonly LabelledSegment[], quote: string): (string | null)[] {
  const span = quoteSpan(segments, quote);
  if (span === null) return [];
  return segments.filter((s) => s.n >= span.first && s.n <= span.last).map((s) => s.speaker);
}

function storedAuth(db: Db, id: string): { from: string; authenticationResults: readonly string[] } | null {
  const auth = db
    .prepare("SELECT from_address, authentication_results FROM source_auth WHERE source_id = ?")
    .get(id) as { from_address: string; authentication_results: string } | undefined;
  if (auth === undefined) return null;
  return { from: auth.from_address, authenticationResults: z.array(z.string()).parse(JSON.parse(auth.authentication_results)) };
}

function senderFactsOf(db: Db, row: SourceRow, id: string, speakers: readonly (string | null)[]): SenderFacts {
  if (row.kind === "mail") return { kind: "mail", feeder: row.feeder, auth: storedAuth(db, id) };
  if (row.kind === "manual") return { kind: "manual", feeder: row.feeder };
  const participants = db
    .prepare("SELECT name, address FROM source_participant WHERE source_id = ? AND version = ? ORDER BY n")
    .all(id, row.version) as { name: string; address: string | null }[];
  return { kind: row.kind, feeder: row.feeder, speakers, participants };
}

/**
 * One stored source for all the rules that read it, each part read once: a mail of 2 MiB decoded per
 * rule is what a refresh of many rules would spend most of its time on. Lives as long as one refresh,
 * or one proposal: nothing writes the source in between.
 */
export class SourceReads {
  private held: { row: SourceRow; texts: ScanText[]; attachments: ScanText[]; unreadable: boolean } | undefined;
  private day: { segments: LabelledSegment[]; text: ScanText } | undefined;

  private spans: ReturnType<typeof spanSearch> | undefined;
  private readonly windowTexts = new WeakMap<JamieWindow<SpokenSegment>, ScanText>();

  /** `windows` finds the windows in segments the caller already holds. */
  constructor(
    private readonly db: Db,
    private readonly id: string,
    private readonly windows?: (timestampS: number) => JamieWindow<SpokenSegment> | null,
  ) {}

  stored(): NonNullable<SourceReads["held"]> {
    if (this.held !== undefined) return this.held;
    const row = this.db.prepare("SELECT kind, feeder, version, title, sender, excerpt FROM current_source WHERE id = ?").get(this.id) as SourceRow | undefined;
    if (row === undefined) throw new Error("source-missing");
    const texts: ScanText[] = [];
    if (row.title !== null) texts.push({ field: "title", text: row.title });
    if (row.sender !== null) texts.push({ field: "sender", text: row.sender });
    if (row.excerpt !== null) texts.push({ field: "excerpt", text: row.excerpt });
    const stored = this.db
      .prepare("SELECT n, text FROM current_source_attachment WHERE source_id = ? ORDER BY n")
      .all(this.id) as { n: number; text: string | null }[];
    const attachments = stored.flatMap((a) => (a.text === null ? [] : [{ field: `attachment:${String(a.n)}`, text: a.text }]));
    this.held = { row, texts, attachments, unreadable: stored.some((a) => a.text === null) };
    return this.held;
  }

  chatDay(): { segments: LabelledSegment[]; text: ScanText } {
    if (this.day !== undefined) return this.day;
    const segments = this.db.prepare("SELECT n, start_s, speaker, text FROM current_source_segment WHERE source_id = ? ORDER BY n").all(this.id) as LabelledSegment[];
    this.day = { segments, text: { field: "window", text: allSegments(segments) } };
    return this.day;
  }

  /** The quote located in the stored forms, so a right quote does not normalize the day. */
  chatSpan(quote: string): ReturnType<ReturnType<typeof spanSearch>> {
    if (this.spans === undefined) {
      ensureReadings(this.db, this.id);
      this.spans = spanSearch(this.db, this.id, this.stored().row.version);
    }
    return this.spans(quote);
  }

  jamieWindow(timestampS: number): { window: JamieWindow<SpokenSegment> | null; text: ScanText } {
    const window = (this.windows ?? jamieWindows(windowSegments(this.db, this.id, timestampS) ?? []))(timestampS);
    if (window === null) return { window, text: { field: "window", text: "" } };
    const text = this.windowTexts.get(window) ?? { field: "window", text: window.core.map((s) => s.text).join(" ") };
    this.windowTexts.set(window, text);
    return { window, text };
  }
}

/** §5.1 S and §4 facts of the source the proposal names; manual has neither. */
export function readSourceFacts(db: Db, request: ProposalRequest, given?: SourceReads): SourceFacts {
  const source = request.source;
  if (source.kind === "manual") return { sender: { kind: "manual", feeder: "" }, texts: [], hasUnreadableAttachment: false };
  const reads = given ?? new SourceReads(db, source.id);
  const { row, texts, attachments, unreadable } = reads.stored();
  const spoken: ScanText[] = [];
  let speakers: (string | null)[] = [];
  if (source.kind === "chat") {
    const day = reads.chatDay();
    spoken.push(day.text);
    const span = reads.chatSpan(source.quote);
    speakers = span === null ? [] : day.segments.filter((s) => s.n >= span.first && s.n <= span.last).map((s) => s.speaker);
  } else if (source.kind === "jamie") {
    const { window, text } = reads.jamieWindow(source.timestamp_s);
    spoken.push(text);
    // The window first: the same words can stand further away, and only a quote that runs out of it touches a neighbour.
    const inWindow = touchedLabels(window?.core ?? [], source.quote);
    speakers = inWindow.length > 0 ? inWindow : touchedLabels(window?.wide ?? [], source.quote);
  }
  for (const label of speakers) if (label !== null) spoken.push({ field: SPEAKER_LABEL, text: label });
  return {
    sender: senderFactsOf(db, row, source.id, speakers),
    texts: [...texts, ...spoken, ...attachments],
    hasUnreadableAttachment: unreadable,
  };
}

interface OpenRuleRow {
  rule_id: string;
  relations: string;
  keywords: string;
  valid_from: string;
  valid_until: string | null;
}

const sameRelation = (a: Relation, b: Relation): boolean =>
  (a.kind === b.kind && normalize(a.name) === normalize(b.name)) || (a.ref !== null && a.ref === b.ref);

/** What the contradiction reads of §5.4 compare: the proposal's statement, keywords and relations. */
export interface ContradictionQuery {
  statement: string;
  keywords: readonly string[];
  relations: readonly Relation[];
}

/** The rule ids behind `contra-overlap` and `contra-duplicate`, oldest match first. */
export interface ContradictionMatches {
  overlap: string[];
  duplicate: string[];
}

/**
 * §5.4 `contra-overlap` and `contra-duplicate` (D77) over the scope: the rules the proposal meets.
 * The approval channel reads the same matches to put them beside the proposal (§10).
 */
export function contradictingRules(
  db: Db,
  query: ContradictionQuery,
  context: Pick<ClassifyContext, "ruleId" | "now" | "search">,
): ContradictionMatches {
  const today = todayIn(context.search.zone, context.now);
  const keywords = new Set(query.keywords.map(normalize));
  const open = db
    .prepare(
      `SELECT c.rule_id, c.relations, c.keywords, c.valid_from, c.valid_until FROM current_version c JOIN rule r ON r.id = c.rule_id
        WHERE c.status = 'confirmed' AND c.rule_id <> ? ORDER BY r.seq`,
    )
    .all(context.ruleId) as OpenRuleRow[];
  const overlap = open
    .filter((rule) => {
      if (rule.valid_from > today || (rule.valid_until !== null && rule.valid_until <= today)) return false;
      const relations = z.array(Relation).parse(JSON.parse(rule.relations));
      const shareRelation = relations.some((r) => query.relations.some((q) => sameRelation(r, q)));
      return shareRelation && z.array(z.string()).parse(JSON.parse(rule.keywords)).some((k) => keywords.has(normalize(k)));
    })
    .map((rule) => rule.rule_id);
  const statement = normalize(query.statement);
  const duplicate = duplicateCandidates(db, query, [context.ruleId], context.search, context.now, MAX_POSSIBLE_DUPLICATES)
    .filter((d) => (d.coverage ?? 0) >= DUPLICATE_COVERAGE || normalize(d.row.statement) === statement)
    .map((d) => d.row.rule_id);
  return { overlap, duplicate };
}

/** §5.4 `contra-overlap` and `contra-duplicate` (D77) over the scope. */
export function readContradictions(db: Db, request: ProposalRequest, context: ClassifyContext): ContradictionId[] {
  const matches = contradictingRules(db, request, context);
  return [
    ...(matches.overlap.length > 0 ? (["contra-overlap"] as const) : []),
    ...(matches.duplicate.length > 0 ? (["contra-duplicate"] as const) : []),
  ];
}

const CLASSIFIER_ERROR: Classification = {
  ruleset: RULESET,
  classes: [],
  exceptions: ["uncertain"],
  patterns: ["classifier-error"],
  detector: [],
  sender: "external",
  senderBasis: "classifier-error",
  error: null,
};

/**
 * Any error is the doubt `classifier-error` (`uncertain`), so a broken classification never adopts;
 * the caller logs `classify-error` with `error`.
 */
function guarded(evaluate: () => Classification): Classification {
  try {
    return evaluate();
  } catch (error) {
    return { ...CLASSIFIER_ERROR, error: error instanceof Error ? error.name : "unknown" };
  }
}

/** §5 for a proposal already stored as `context.ruleId` (inside the intake transaction). */
export function classify(db: Db, request: ProposalRequest, context: ClassifyContext): Classification {
  return guarded(() => classifyFacts(request, readSourceFacts(db, request, context.reads), readContradictions(db, request, context), context.approval));
}

/**
 * §5 for a rule the policy adopted, after its source changed (docs/feeders.md §13.1 step 3a): no
 * contradiction reads, since the source changed and not the scope.
 */
export function classifyAfterSourceChange(db: Db, request: ProposalRequest, approval: ApprovalConfig | undefined, reads: SourceReads): Classification {
  return guarded(() => classifyFacts(request, readSourceFacts(db, request, reads), [], approval));
}

/** Only the sender of the stored source, for a classification row whose outcome is already fixed. */
export function storedSender(db: Db, request: ProposalRequest, approval: ApprovalConfig | undefined, reads: SourceReads): Pick<Classification, "sender" | "senderBasis"> {
  const { sender, senderBasis } = guarded(() => {
    const verdict = classifySender(readSourceFacts(db, request, reads).sender, senderConfig(approval ?? DEFAULTS, request.scope));
    return { ...CLASSIFIER_ERROR, sender: verdict.sender, senderBasis: verdict.basis };
  });
  return { sender, senderBasis };
}
