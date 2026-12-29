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
import { answerError, type Db } from "../../db/connection.js";
import type { ProposalRequest } from "../../domain/proposal-schemas.js";
import { MAX_POSSIBLE_DUPLICATES } from "../../domain/duplicates.js";
import { quoteSupportLifted } from "../../domain/quote-rejudge.js";
import {
  allSegments,
  ensureReadings,
  jamieWindows,
  linePieces,
  MAX_PROBE_CHARS,
  quoteSpan,
  segmentPieces,
  spanSearch,
  storedPlaces,
  textPlaces,
  windowPlaces,
  windowSegments,
  type JamieWindow,
  type QuotePlaces,
  type Span,
  type SpokenSegment,
  type WindowSegment,
  type WorkBudget,
} from "../../domain/quote-check.js";
import { boundCombining } from "../../security/combining.js";
import { Relation } from "../../domain/schemas.js";
import { todayIn } from "../../domain/time.js";
import { duplicateCandidates } from "../../search/duplicates.js";
import { detectInjectionSignals, onlyPreheaderHidden } from "../../security/injection-signals.js";
import { namesCredential } from "../../security/secret-patterns.js";
import { keyedOpposites } from "../../domain/keyed-opposites.js";
import { amountPatterns, hasAmountInWords } from "./amount.js";
import { hasDigitRun } from "./digits.js";
import { ibanPatterns } from "./iban.js";
import {
  ACCESS_KEYWORDS,
  COMBINING_MARK,
  CONFUSABLE_SCRIPTS,
  DUPLICATE_COVERAGE,
  foldLatin,
  FOREIGN_LATIN_DOUBT,
  FOREIGN_LATIN_LETTER,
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
  PD_PHONE_DATE,
  PD_PHONE_MIN_DIGITS,
  PD_PHONE_WORD,
  PD_PHONE_WORD_WINDOW,
  NEAR_DOUBTS,
  SOURCE_LINK_SKIPPED_DOUBTS,
  EXTERNAL_NEAR_HEAD_KINDS,
  EXTERNAL_NEAR_MAIL_LINES,
  EXTERNAL_NEAR_SEGMENTS,
  PRICE_KEYWORDS,
  RULESET,
  SCAN_MAX_CHARS,
  SCRIPT_WORD,
  SENDER_IGNORED_PATTERNS,
  SENSITIVE_IGNORED_PATTERNS,
  keywordIn,
  keywordText,
  matchesOf,
  normalize,
  normalizeSkeleton,
  skeleton,
  stickyAt,
  type ClassPatternId,
} from "./ruleset.js";
import { classifySender, type Sender, type SenderBasis, type SenderConfig, type SenderFacts } from "./sender.js";
import { MAX_ENTRIES_PER_SOURCE } from "../../contracts/extraction.js";
import type { QualityGatePort } from "../../contracts/ports.js";
import { proposalTexts, type ScanText } from "../../domain/kinds/proposal-texts.js";
import { oneOffAnchor } from "./one-off.js";

/**
 * §5 classification of one proposal: a function of the request, the stored source, its
 * `source_auth`, the scope reads of §5.4 and the config. Returns ids only, never matched text.
 */

/**
 * The pattern id of a `commitment` whose `details.due` is a date, not `"none"` (#404): `resolve()` holds it for a person
 * (row 4a), the exceptions page shows it. No mandatory exception, so a trust ground may still adopt it.
 */
export const DUE_PATTERN = "due@P";

function hasDueDate(request: ProposalRequest): boolean {
  if (request.kind !== "commitment") return false;
  const due = (request.details as { due?: unknown } | null | undefined)?.due;
  return typeof due === "string" && due !== "none";
}

/** Classes stored in `classification.classes`: the mandatory `payment` and the sensitive classes. */
export type TouchedClass = "payment" | SensitiveClass;

/** `contra-key`: a confirmed fact or trait, or an open proposal of one, on the same subject and key says another value (docs/memory.md §6). */
export type ContradictionId = "contra-supersedes" | "contra-overlap" | "contra-duplicate" | "contra-key";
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

/** What a scan finds: a doubt, or `foreign-letter` raised by a Latin letter, which S counts only in N (r17). */
type ScanDoubt = DoubtId | typeof FOREIGN_LATIN_DOUBT;

/** The doubt a scan's finding is stored as. */
const doubtOf = (found: ScanDoubt): DoubtId => (found === FOREIGN_LATIN_DOUBT ? "foreign-letter" : found);

export interface Classification {
  ruleset: typeof RULESET;
  /** P only, in the order `payment`, then `SENSITIVE_CLASSES`. */
  classes: TouchedClass[];
  /** In `MANDATORY_EXCEPTIONS` order. */
  exceptions: MandatoryException[];
  /**
   * Text pattern ids as `<id>@P` / `<id>@S`, then as `<id>@N` those of the window around the quote that decide
   * `external-sensitive` (r12; none where the source counted whole), then the bare contradiction and doubt ids, then
   * `one-off:<anchor>@P` and `DUE_PATTERN`.
   */
  patterns: string[];
  /** `<signal-id>@<field>` of the injection detector. */
  detector: string[];
  sender: Sender;
  senderBasis: SenderBasis | "classifier-error";
  /** Name of the error behind `classifier-error`, for the process log; null otherwise. */
  error: string | null;
}


/** What §5.1 S reads of the stored source, and its sender facts (§4). */
export interface SourceFacts {
  sender: SenderFacts;
  texts: ScanText[];
  hasUnreadableAttachment: boolean;
  /**
   * The source around every place of the quote (r12, `EXTERNAL_NEAR_*`), which alone decides `external-sensitive`
   * and, since r16, the `NEAR_DOUBTS` of S; the injection scan and the other doubts still read `texts`. Absent where
   * the quote was located nowhere, or the search did not complete: then all of `texts` counts.
   */
  near?: ScanText[];
  /** The stored link of the source (r16): a P `link` equal to it raises no `SOURCE_LINK_SKIPPED_DOUBTS`. */
  link?: string | null;
}

export interface ClassifyContext {
  /** The proposal's own rule, excluded from the contradiction reads. */
  ruleId: string;
  /** The proposal this one takes the key over from (D393, D410), excluded too: it is about to be replaced. */
  replaces?: readonly string[];
  now: Date;
  search: Parameters<typeof duplicateCandidates>[3];
  approval: ApprovalConfig | undefined;
  /** Given by a refresh, whose rules all read the same source. */
  reads?: SourceReads;
  /** The nightly gate of package quality; without one nothing is red. */
  gate?: QualityGatePort;
}

/** What the memory phase adds to a classification beside the text: counts and gates, never text. */
export interface MemoryFacts {
  /** More than `MAX_ENTRIES_PER_SOURCE` entries rest on the proposal's source. */
  volume: boolean;
  /** `QualityGatePort.isBlocked` for the kind or `adoptionPaused` for the scope. */
  gated: boolean;
}

const NO_MEMORY_FACTS: MemoryFacts = { volume: false, gated: false };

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


/** `pd-email` anchored at each `@` (see ruleset.ts), linear in the text. */
function hasEmail(text: string): boolean {
  for (let i = text.indexOf("@"); i >= 0; i = text.indexOf("@", i + 1)) {
    if (i > 0 && PD_EMAIL_LOCAL_CHAR.test(text.charAt(i - 1)) && stickyAt(PD_EMAIL_DOMAIN, text, i + 1) !== null) return true;
  }
  return false;
}

/** `pd-phone` (r10): a run of enough digits that is no date, with a phone word before it or a prefix in it. */
function hasPhone(shaped: string): boolean {
  const inDate = new Uint8Array(shaped.length);
  for (const date of matchesOf(PD_PHONE_DATE, shaped)) inDate.fill(1, date.index, date.index + date[0].length);
  return matchesOf(PD_PHONE, shaped).some((m) => isPhoneRun(shaped, m, inDate));
}

const isDigit = (c: string): boolean => c >= "0" && c <= "9";

function isPhoneRun(text: string, m: RegExpExecArray, inDate: Uint8Array): boolean {
  const run = m[0];
  let digits = 0;
  let outsideDates = 0;
  for (let i = 0; i < run.length; i += 1) {
    if (!isDigit(run.charAt(i))) continue;
    digits += 1;
    if (inDate[m.index + i] === 0) outsideDates += 1;
  }
  if (digits < PD_PHONE_MIN_DIGITS || outsideDates === 0) return false;
  if (PD_PHONE_WORD.test(text.slice(Math.max(0, m.index - PD_PHONE_WORD_WINDOW), m.index))) return true;
  // From the end, so each prefix knows the digits after it: `+`, or a `0` after no digit (`12.10.2026 0171 …`).
  let after = 0;
  for (let i = run.length - 1; i >= 0; i -= 1) {
    const c = run.charAt(i);
    if (isDigit(c)) after += 1;
    const prefix = c === "+" || (c === "0" && !isDigit(run.charAt(i - 1)));
    if (prefix && after >= PD_PHONE_MIN_DIGITS) return true;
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
  const found = new Set<ClassPatternId>(moneyPatterns(shaped, thresholdEur));
  if (hasEmail(shaped)) found.add("pd-email");
  if (hasPhone(shaped)) found.add("pd-phone");
  for (const id of keywordsIn(shaped)) found.add(id);
  return found;
}

/** The keyword families of a skeleton; r17: also with the Latin letters without a base folded (`Bankverbındung`). */
function keywordsIn(shaped: string): ClassPatternId[] {
  const folded = foldLatin(shaped);
  return [...keywordPatterns(shaped), ...(folded === shaped ? [] : keywordPatterns(folded))];
}

/** The accounts and amounts of §5.3 in one skeleton. */
function moneyPatterns(shaped: string, thresholdEur: number): ("pay-iban" | "pay-iban-shape" | "pay-amount" | "price-amount" | "pay-bic" | "pay-account")[] {
  return [
    ...ibanPatterns(shaped),
    ...amountPatterns(shaped, thresholdEur),
    ...(PAY_BIC.test(shaped) ? (["pay-bic"] as const) : []),
    ...(PAY_ACCOUNT.test(shaped) ? (["pay-account"] as const) : []),
  ];
}

/** The keyword families of §5.3 in one skeleton. */
function keywordPatterns(shaped: string): ClassPatternId[] {
  const normalized = normalizeSkeleton(shaped);
  const keywords = keywordText(normalized);
  const wordStarts = ` ${normalized}`;
  const pay = anyKeyword(keywords, PAY_KEYWORDS) || PAY_WORD_STARTS.some((stem) => wordStarts.includes(` ${stem}`)) || PAY_NET.test(normalized);
  return [
    ...(pay ? (["pay-kw"] as const) : []),
    ...(anyKeyword(keywords, PD_KEYWORDS) ? (["pd-kw"] as const) : []),
    ...(anyKeyword(keywords, LEGAL_KEYWORDS) ? (["legal-kw"] as const) : []),
    ...(anyKeyword(keywords, PRICE_KEYWORDS) ? (["price-kw"] as const) : []),
    ...(anyKeyword(keywords, ACCESS_KEYWORDS) || namesCredential(shaped) ? (["access-kw"] as const) : []),
  ];
}

/** A word with letters of two scripts that have Latin look-alikes (§5.1 `mixed-script`), linear. */
function hasMixedScriptWord(text: string): boolean {
  if (!LOOKALIKE_SCRIPT_LETTER.test(text)) return false;
  return matchesOf(SCRIPT_WORD, text).some((m) => CONFUSABLE_SCRIPTS.filter((script) => script.test(m[0])).length > 1);
}

/** The doubts one pattern-scanned text raises (§5.1, §5.3a, §5.3b): on its NFKC form, and on its skeleton. */
function textDoubts(text: string): ScanDoubt[] {
  const nfkc = text.normalize("NFKC");
  const shaped = skeleton(text);
  return [
    ...(NON_ASCII_DIGIT.test(nfkc) ? (["non-ascii-digits"] as const) : []),
    ...(hasMixedScriptWord(nfkc) ? (["mixed-script"] as const) : []),
    ...(COMBINING_MARK.test(nfkc) ? (["combining-mark"] as const) : []),
    ...foreignLetters(shaped),
    ...(hasAmountInWords(shaped) ? (["amount-words"] as const) : []),
    ...(hasDigitRun(shaped) ? (["digit-run"] as const) : []),
  ];
}

const FOREIGN_LETTERS = new RegExp(FOREIGN_LETTER.source, "gu");

/** `foreign-letter` for a letter of another script than Latin, `FOREIGN_LATIN_DOUBT` for one of the Latin script (r17). */
function foreignLetters(shaped: string): ScanDoubt[] {
  let latin = false;
  let other = false;
  for (const m of shaped.matchAll(FOREIGN_LETTERS)) {
    if (FOREIGN_LATIN_LETTER.test(m[0])) latin = true;
    else other = true;
    if (latin && other) break;
  }
  return [...(other ? (["foreign-letter"] as const) : []), ...(latin ? ([FOREIGN_LATIN_DOUBT] as const) : [])];
}

/** A touched segment's label: S for the injection detector only (docs/feeders.md §14), a name is no finding. */
export const SPEAKER_LABEL = "speaker-label";

interface Scan {
  patterns: Set<ClassPatternId>;
  detector: Set<string>;
  doubts: Set<ScanDoubt>;
}

/** What one text yields whatever field it stands in: ids only, so the memo keeps no content. */
interface TextFindings {
  detector: readonly string[];
  patterns: readonly ClassPatternId[];
  doubts: readonly ScanDoubt[];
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

/** Without `hidden-characters` where a mail body hides nothing but its preheader filler (D488). */
function withoutPreheader(found: TextFindings, cut: string): TextFindings {
  if (!found.detector.includes("hidden-characters") || !onlyPreheaderHidden(cut)) return found;
  return { ...found, detector: found.detector.filter((id) => id !== "hidden-characters") };
}

function findingsFor(entry: ScanText, thresholdEur: number, withPatterns: boolean, mailBody: boolean): TextFindings {
  const known = entryFindings.get(entry) ?? new Map<string, TextFindings>();
  entryFindings.set(entry, known);
  const key = `${String(thresholdEur)}|${String(withPatterns)}|${String(mailBody)}`;
  const held = known.get(key);
  if (held !== undefined) return held;
  const cut = boundCombining(entry.text.slice(0, SCAN_MAX_CHARS));
  const scanned = memoizedFindings(cut, thresholdEur, withPatterns);
  const found = mailBody ? withoutPreheader(scanned, cut) : scanned;
  known.set(key, found);
  return found;
}

interface ScanOptions {
  skippedDoubts?: (field: string) => readonly string[];
  /** Whether a field is the body of a mail, whose preheader filler is no `hidden-characters` (D488). */
  mailBody?: (field: string) => boolean;
}

function scan(texts: readonly ScanText[], thresholdEur: number, withPatterns: boolean, options: ScanOptions = {}): Scan {
  const result: Scan = { patterns: new Set(), detector: new Set(), doubts: new Set() };
  for (const entry of texts) {
    const { field, text } = entry;
    if (text.length > SCAN_MAX_CHARS) result.doubts.add("scan-truncated");
    const found = findingsFor(entry, thresholdEur, withPatterns && field !== SPEAKER_LABEL, options.mailBody?.(field) ?? false);
    for (const id of found.detector) result.detector.add(`${id}@${field}`);
    const ignored: readonly ClassPatternId[] = field === "sender" ? SENDER_IGNORED_PATTERNS : [];
    for (const id of found.patterns) if (!ignored.includes(id)) result.patterns.add(id);
    const skipped = options.skippedDoubts?.(field) ?? [];
    for (const doubt of found.doubts) if (!skipped.includes(doubt)) result.doubts.add(doubt);
  }
  return result;
}

/**
 * The doubts of S (r16, issue #410): `NEAR_DOUBTS` from the window N where there is one, every other doubt from all of S;
 * since r17 a Latin `foreign-letter` is one of them.
 */
function sourceDoubts(whole: Scan, window: Scan | null): ReadonlySet<DoubtId> {
  const found = window === null ? [...whole.doubts] : [...[...whole.doubts].filter((d) => !NEAR_DOUBTS.includes(d)), ...[...window.doubts].filter((d) => NEAR_DOUBTS.includes(d))];
  return new Set(found.map(doubtOf));
}

/** Text doubts in a fixed order: a scan's doubts carry no order of their own. */
const TEXT_DOUBTS: readonly DoubtId[] = [
  "scan-truncated", "non-ascii-digits", "mixed-script", "combining-mark", "foreign-letter", "amount-words", "digit-run",
];

/*
 * Where money may go, beside a word about it. Not part of the ruleset: they classify nothing, they only keep a front end
 * from answering what it does not show. Each quantifier is bounded, so they stay linear.
 */
const TARGET_DIGITS = 6;
/** Digits with up to three characters between two of them that are neither letter nor digit, as in `PAY_ACCOUNT`. */
const DIGIT_GROUP = /\d(?:[^\p{L}\p{N}\n]{0,3}\d)*/gu;
/** `https://…`, `www.…`, or a domain with a path (`pay.example/north`). */
const LINK_TARGET = /\p{L}[\p{L}\p{N}+.-]{1,20}:\/\/\S|(?<![\p{L}\p{N}])www\.\S|[\p{L}\p{N}]\.\p{L}[\p{L}\p{N}-]{1,23}(?::\d{1,5})?\/[^\s/]/iu;

function namesTarget(shaped: string): boolean {
  if (hasEmail(shaped) || LINK_TARGET.test(shaped)) return true;
  // A day or a time is no number to pay to; the digits around it still are one.
  const undated = shaped.replace(PD_PHONE_DATE, " ");
  return matchesOf(DIGIT_GROUP, undated).some((m) => m[0].replace(/\D/gu, "").length >= TARGET_DIGITS);
}

/**
 * Whether these texts hold payment data (§5.3), read as the classification reads them: an account, an amount from the
 * threshold of the class on, or a word about money (`pay-kw`) in the same text as a place it may go to. The word alone
 * tells nobody where to pay or how much.
 */
export function namesPayment(texts: readonly ScanText[], approval: ApprovalConfig | undefined): boolean {
  const threshold = (approval ?? DEFAULTS).amount_threshold_eur;
  return texts.some(({ text }) => {
    const shaped = skeleton(boundCombining(text.slice(0, SCAN_MAX_CHARS)));
    return moneyPatterns(shaped, threshold).some((id) => id !== "price-amount") || (namesTarget(shaped) && keywordsIn(shaped).includes("pay-kw"));
  });
}

const ordered = (found: ReadonlySet<ClassPatternId>): ClassPatternId[] => CLASS_PATTERNS.filter((p) => found.has(p));

export function senderConfig(approval: ApprovalConfig, scope: string): SenderConfig {
  return {
    internal_senders: approval.internal_senders,
    authserv_ids: approval.authserv_ids,
    internalParticipants: internalParticipantsOf(approval, scope),
  };
}

/** For a mail, which of its texts of S is its body, whose preheader filler is no `hidden-characters` (D488). */
const mailBodyOf = (sender: SenderFacts): ((field: string) => boolean) => (field) => sender.kind === "mail" && field === "excerpt";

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
  memory: MemoryFacts = NO_MEMORY_FACTS,
): Classification {
  const config = approval ?? DEFAULTS;
  const sender = classifySender(source.sender, senderConfig(config, request.scope));
  const external = sender.sender === "external";
  const storedLink = request.source.link !== null && request.source.link === source.link;
  const p = scan(proposalTexts(request), config.amount_threshold_eur, true, { skippedDoubts: (field) => (storedLink && field === "link" ? SOURCE_LINK_SKIPPED_DOUBTS : []) });
  const s = scan(source.texts, config.amount_threshold_eur, external, { mailBody: mailBodyOf(source.sender) });

  const pPatterns = ordered(p.patterns);
  const sPatterns = ordered(s.patterns);
  const nearScan = source.near === undefined ? null : scan(source.near, config.amount_threshold_eur, external);
  const windowPatterns = nearScan === null ? [] : ordered(nearScan.patterns);
  const nearPatterns = source.near === undefined ? sPatterns : windowPatterns;
  const touched = new Set(pPatterns.map(classOf));
  const classes = (["payment", ...SENSITIVE_CLASSES] as const).filter((c) => touched.has(c));
  const sensitiveInP = pPatterns.some((id) => classOf(id) !== "payment" && !SENSITIVE_IGNORED_PATTERNS.includes(id));

  const contra: ContradictionId[] = [
    ...(request.supersedes === null ? [] : (["contra-supersedes"] as const)),
    ...contradictions.filter((c) => c !== "contra-supersedes"),
  ];
  const sDoubts = sourceDoubts(s, nearScan);
  const pDoubts = new Set([...p.doubts].map(doubtOf));
  const doubts: DoubtId[] = TEXT_DOUBTS.filter((d) => pDoubts.has(d) || sDoubts.has(d));
  if (external && source.hasUnreadableAttachment) doubts.push("attachment-unreadable");

  const detector = [...p.detector, ...s.detector];
  const raised = new Set<MandatoryException>();
  if (touched.has("payment")) raised.add("payment");
  if (contra.length > 0) raised.add("contradiction");
  const sensitiveNear = nearPatterns.some((id) => !SENSITIVE_IGNORED_PATTERNS.includes(id));
  if (external && (sensitiveInP || sensitiveNear)) raised.add("external-sensitive");
  if (detector.length > 0) raised.add("injection");
  if (request.source.kind === "manual") raised.add("unchecked-quote");
  if (doubts.length > 0) raised.add("uncertain");
  if (touched.has("access")) raised.add("access");
  if (memory.volume) raised.add("volume");
  if (memory.gated) raised.add("quality-gate");
  const oneOff = oneOffAnchor(request.kind, request.statement);
  if (oneOff !== null) raised.add("one-off");

  return {
    ruleset: RULESET,
    classes,
    exceptions: MANDATORY_EXCEPTIONS.filter((e) => raised.has(e)),
    patterns: [
      ...pPatterns.map((id) => `${id}@P`),
      ...sPatterns.map((id) => `${id}@S`),
      ...windowPatterns.map((id) => `${id}@N`),
      ...contra,
      ...doubts,
      ...(oneOff === null ? [] : [`one-off:${oneOff}@P`]),
      ...(hasDueDate(request) ? [DUE_PATTERN] : []),
    ],
    detector,
    sender: sender.sender,
    senderBasis: sender.basis,
    error: null,
  };
}

interface SourceRow {
  kind: "mail" | "jamie" | "chat" | "notion" | "manual";
  feeder: string;
  version: number;
  title: string | null;
  sender: string | null;
  excerpt: string | null;
  link: string | null;
}

type LabelledSegment = WindowSegment & { speaker: string | null };

/** The labels of the segments the quote touches (docs/feeders.md §14); empty when it is not located. */
function touchedLabels(segments: readonly LabelledSegment[], quote: string): (string | null)[] {
  const span = quoteSpan(segments, quote);
  if (span === null) return [];
  return segments.filter((s) => s.n >= span.first && s.n <= span.last).map((s) => s.speaker);
}

export function storedAuth(db: Db, id: string): { from: string; authenticationResults: readonly string[] } | null {
  const auth = db
    .prepare("SELECT from_address, authentication_results FROM source_auth WHERE source_id = ?")
    .get(id) as { from_address: string; authentication_results: string } | undefined;
  if (auth === undefined) return null;
  return { from: auth.from_address, authenticationResults: z.array(z.string()).parse(JSON.parse(auth.authentication_results)) };
}

function senderFactsOf(db: Db, row: SourceRow, id: string, speakers: readonly (string | null)[]): SenderFacts {
  if (row.kind === "mail") return { kind: "mail", feeder: row.feeder, auth: storedAuth(db, id) };
  if (row.kind === "manual") return { kind: "manual", feeder: row.feeder };
  if (row.kind === "notion") return { kind: "notion", feeder: row.feeder };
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
  private attachmentSets: { lines: WindowSegment[]; places: ReturnType<typeof textPlaces> }[] | undefined;

  private spans: ReturnType<typeof spanSearch> | undefined;
  private located: ReturnType<typeof storedPlaces> | undefined;
  private readonly windowTexts = new WeakMap<JamieWindow<SpokenSegment>, ScanText>();

  /** `windows` finds the windows in segments the caller already holds. */
  constructor(
    private readonly db: Db,
    private readonly id: string,
    private readonly windows?: (timestampS: number) => JamieWindow<SpokenSegment> | null,
  ) {}

  stored(): NonNullable<SourceReads["held"]> {
    if (this.held !== undefined) return this.held;
    const row = this.db.prepare("SELECT kind, feeder, version, title, sender, excerpt, link FROM current_source WHERE id = ?").get(this.id) as SourceRow | undefined;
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

  /** The first place of the quote in the stored `lines` forms, so a right quote does not normalize the day. */
  chatSpan(quote: string): Span | null {
    if (this.spans === undefined) {
      ensureReadings(this.db, this.id);
      this.spans = spanSearch(this.db, this.id, this.stored().row.version);
    }
    return this.spans(quote);
  }

  /** Every place of the quote in the text of a mail, a chat day or a page as `checkQuote` reads it (r12). */
  places(quote: string, budget: WorkBudget): QuotePlaces {
    if (this.located === undefined) {
      ensureReadings(this.db, this.id);
      const { row } = this.stored();
      this.located = storedPlaces(this.db, this.id, row.version, () => (row.kind === "mail" ? linePieces(row.excerpt ?? "") : segmentPieces(this.chatDay().segments)));
    }
    return this.located(quote, budget);
  }

  /** The readable attachments as lines and as a search for the places of a quote, each made once for all the rules. */
  attachmentTexts(): { lines: WindowSegment[]; places: ReturnType<typeof textPlaces> }[] {
    this.attachmentSets ??= this.stored().attachments.map((a) => ({ lines: linesOf(a.text), places: textPlaces(a.text) }));
    return this.attachmentSets;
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
  let near: ScanText[] | undefined;
  if (source.kind === "notion" || source.kind === "chat") {
    const day = reads.chatDay();
    spoken.push(day.text);
    near = nearOf(day.segments, reads.places(source.quote, { left: MAX_PROBE_CHARS }), EXTERNAL_NEAR_SEGMENTS);
    const span = reads.chatSpan(source.quote);
    // A page's blocks carry no speaker, and no author makes a page internal (docs/memory.md §8).
    if (source.kind === "chat" && span !== null) speakers = day.segments.filter((s) => s.n >= span.first && s.n <= span.last).map((s) => s.speaker);
  } else if (source.kind === "mail") {
    near = mailNear(row.excerpt, source.quote, reads);
  } else {
    const { window, text } = reads.jamieWindow(source.timestamp_s);
    spoken.push(text);
    // Measured in segments as a chat (r12), in core and wide window as the check reads them: a quote that runs out of the core still has its place.
    if (window !== null) near = nearOf(window.wide, windowPlaces(window, source.quote), EXTERNAL_NEAR_SEGMENTS);
    // The window first: the same words can stand further away, and only a quote that runs out of it touches a neighbour.
    const inWindow = touchedLabels(window?.core ?? [], source.quote);
    speakers = inWindow.length > 0 ? inWindow : touchedLabels(window?.wide ?? [], source.quote);
  }
  for (const label of speakers) if (label !== null) spoken.push({ field: SPEAKER_LABEL, text: label });
  return {
    sender: senderFactsOf(db, row, source.id, speakers),
    texts: [...texts, ...spoken, ...attachments],
    hasUnreadableAttachment: unreadable,
    link: row.link,
    ...(near === undefined ? {} : { near: [...nearHead(row.kind, texts), ...near] }),
  };
}

/** Title and sender of a mail, which head its quote: a sensitive subject is the usual mark of a forged mail (r12). */
function nearHead(kind: SourceRow["kind"], texts: readonly ScanText[]): ScanText[] {
  return EXTERNAL_NEAR_HEAD_KINDS.includes(kind) ? texts.filter((t) => t.field === "title" || t.field === "sender") : [];
}

const linesOf = (text: string): WindowSegment[] => text.split(/\r?\n/u).map((line, i) => ({ n: i + 1, start_s: 0, text: line }));

/**
 * The segments every place touches plus `around` on each side, as one text; `segments` in `n` order. Places
 * come in order of their first segment and may overlap; one that ends before a segment ends before every later
 * one too, so one pass over both suffices however often the quote stands.
 */
function nearText(segments: readonly WindowSegment[], places: readonly Span[], around: number): ScanText {
  const shown: WindowSegment[] = [];
  let at = 0;
  for (const segment of segments) {
    while (at < places.length && (places[at]?.last ?? 0) + around < segment.n) at++;
    const place = places[at];
    if (place !== undefined && place.first - around <= segment.n) shown.push(segment);
  }
  return { field: "near", text: allSegments(shown) };
}

/** The window around the places, or undefined where the quote stands nowhere or the search ran out of budget. */
function nearOf(segments: readonly WindowSegment[], found: QuotePlaces, around: number): ScanText[] | undefined {
  return found.complete && found.places.length > 0 ? [nearText(segments, found.places, around)] : undefined;
}

/**
 * A mail's lines around every place of the quote, in its text as `checkQuote` reads it and in every readable
 * attachment, on one budget: the window never sees less than the check accepts. Undefined where the quote stands
 * nowhere, or a search did not complete.
 */
function mailNear(excerpt: string | null, quote: string, reads: SourceReads): ScanText[] | undefined {
  const budget: WorkBudget = { left: MAX_PROBE_CHARS };
  const near: ScanText[] = [];
  if (excerpt !== null) {
    const found = reads.places(quote, budget);
    if (!found.complete) return undefined;
    near.push(...(nearOf(linesOf(excerpt), found, EXTERNAL_NEAR_MAIL_LINES) ?? []));
  }
  for (const attachment of reads.attachmentTexts()) {
    const found = attachment.places(quote, budget);
    if (!found.complete) return undefined;
    near.push(...(nearOf(attachment.lines, found, EXTERNAL_NEAR_MAIL_LINES) ?? []));
  }
  return near.length > 0 ? near : undefined;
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
  context: Pick<ClassifyContext, "ruleId" | "replaces" | "now" | "search">,
): ContradictionMatches {
  const today = todayIn(context.search.zone, context.now);
  const keywords = new Set(query.keywords.map(normalize));
  const exclude = excludedFrom(db, context);
  const open = db
    .prepare(
      `SELECT c.rule_id, c.relations, c.keywords, c.valid_from, c.valid_until FROM current_version c JOIN rule r ON r.id = c.rule_id
        WHERE c.status = 'confirmed' AND c.rule_id NOT IN (SELECT value FROM json_each(?)) ORDER BY r.seq`,
    )
    .all(JSON.stringify(exclude)) as OpenRuleRow[];
  const overlap = open
    .filter((rule) => {
      if (rule.valid_from > today || (rule.valid_until !== null && rule.valid_until <= today)) return false;
      const relations = z.array(Relation).parse(JSON.parse(rule.relations));
      const shareRelation = relations.some((r) => query.relations.some((q) => sameRelation(r, q)));
      return shareRelation && z.array(z.string()).parse(JSON.parse(rule.keywords)).some((k) => keywords.has(normalize(k)));
    })
    .map((rule) => rule.rule_id);
  const statement = normalize(query.statement);
  const duplicate = duplicateCandidates(db, query, exclude, context.search, context.now, MAX_POSSIBLE_DUPLICATES)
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
    ...(keyedContradictions(db, request, excludedFrom(db, context)).length > 0 ? (["contra-key"] as const) : []),
  ];
}

/**
 * docs/memory.md §6: a fact or trait with `key` against the confirmed ones and the open proposals of the same kind on
 * the same subject and key with another value (architecture.md §17.2 c2, V2), so two proposals that disagree both wait
 * for a person. Without a key the check does not run (§3).
 */
export function keyedContradictions(db: Db, request: Pick<ProposalRequest, "kind" | "details">, exclude: readonly string[]): string[] {
  return keyedOpposites(db, request.kind, request.details ?? null, exclude).map((x) => x.rule_id);
}

/**
 * The proposal itself and the proposals it replaces (D393, D410): a successor never contradicts its own predecessor.
 * Intake files the successor before it writes `proposal_replaced`, so the context names it; a later `settle` reads it.
 */
function excludedFrom(db: Db, context: Pick<ClassifyContext, "ruleId" | "replaces">): string[] {
  const replaced = db.prepare("SELECT rule_id FROM proposal_replaced WHERE by_rule_id = ?").pluck().all(context.ruleId) as string[];
  return [context.ruleId, ...(context.replaces ?? []), ...replaced];
}

/** Entries resting on the source, this proposal included; a manual source counts nothing. */
export function readMemoryFacts(db: Db, request: ProposalRequest, context: ClassifyContext): MemoryFacts {
  const source = request.source;
  const volume =
    source.kind !== "manual" &&
    (db.prepare("SELECT count(*) FROM rule_version WHERE version = 1 AND source_id = ?").pluck().get(source.id) as number) > MAX_ENTRIES_PER_SOURCE;
  return { volume, gated: isGated(request, context.gate) };
}

/** `QualityGatePort.isBlocked` for the kind or `adoptionPaused` for the scope; without a gate nothing is red. */
function isGated(request: Pick<ProposalRequest, "scope" | "kind">, gate: QualityGatePort | undefined): boolean {
  return gate !== undefined && (gate.isBlocked(request.scope, request.kind) || gate.adoptionPaused(request.scope));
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
 * the caller logs `classify-error` with `error`. An error that cost the caller its transaction is thrown on (D482).
 */
function guarded(db: Db, evaluate: () => Classification): Classification {
  return answerError(db, evaluate, (error) => ({ ...CLASSIFIER_ERROR, error: error instanceof Error ? error.name : "unknown" }));
}

/** §5 for a proposal already stored as `context.ruleId` (inside the intake transaction). */
export function classify(db: Db, request: ProposalRequest, context: ClassifyContext): Classification {
  return classifyRead(db, request, context).classification;
}

/** A classification with the request and the source facts it read; `facts` null where reading them threw. */
export interface ClassifiedRead {
  classification: Classification;
  request: ProposalRequest;
  facts: SourceFacts | null;
}

/** `classify`, handing out what it read: the approval rerun counts the sites of the doubts on it (D466) without reading the source again. */
export function classifyRead(db: Db, request: ProposalRequest, context: ClassifyContext): ClassifiedRead {
  const read: { facts: SourceFacts | null } = { facts: null };
  const classification = guarded(db, () => {
    read.facts = readSourceFacts(db, request, context.reads);
    return classifyFacts(request, read.facts, readContradictions(db, request, context), context.approval, readMemoryFacts(db, request, context));
  });
  return { classification, request, facts: read.facts };
}

/**
 * Mandatory exceptions a later classification cannot compute again (approval-modes.md §5.4): the quote judge's verdict,
 * raised once when the proposal was settled (`quote-support`), and a red quality gate at that time (`quality-gate`).
 * A proposal held for either stays with a person (#404 part a), whatever a re-classification finds; `quote-support` only
 * until the judge, asked again by `approval rejudge`, answers `supported` for the rule's and its source's current version
 * (D470).
 */
const KEPT_EXCEPTIONS: readonly MandatoryException[] = ["quality-gate", "quote-support"];

/**
 * `classification` with the kept exceptions of every earlier classification of the rule added, in the order of
 * `MANDATORY_EXCEPTIONS`. Every re-classification of an open proposal reads through it: the trust follow-up, the approval
 * rerun (D455) and step 3b of the source refresh. A newer answer of the rejudge lifts `quote-support` (D470); it carries
 * no trust ground, which reads only `quote_supported`.
 */
export function withKeptExceptions(db: Db, ruleId: string, classification: Classification): Classification {
  const stored = db.prepare("SELECT exceptions FROM classification WHERE rule_id = ?").pluck().all(ruleId) as string[];
  const kept = new Set(stored.flatMap((row) => (JSON.parse(row) as string[]).filter((e): e is MandatoryException => (KEPT_EXCEPTIONS as readonly string[]).includes(e))));
  if (kept.has("quote-support") && quoteSupportLifted(db, ruleId)) kept.delete("quote-support");
  if (kept.size === 0) return classification;
  const raised = new Set<MandatoryException>([...classification.exceptions, ...kept]);
  return { ...classification, exceptions: MANDATORY_EXCEPTIONS.filter((e) => raised.has(e)) };
}

/**
 * §5 for a rule the policy adopted, after its source changed (docs/feeders.md §13.1 step 3a): no
 * contradiction reads, since the source changed and not the scope. `gate` only for the cheap read of an open proposal
 * (step 3b), which must hold where the full classification would raise `quality-gate`; step 3a does not take an adopted
 * rule back for a red gate, as not for a full limit.
 */
export function classifyAfterSourceChange(db: Db, request: ProposalRequest, approval: ApprovalConfig | undefined, reads: SourceReads, gate?: QualityGatePort): Classification {
  return guarded(db, () => classifyFacts(request, readSourceFacts(db, request, reads), [], approval, { volume: false, gated: isGated(request, gate) }));
}

/** Only the sender of the stored source, for a classification row whose outcome is already fixed. */
export function storedSender(db: Db, request: ProposalRequest, approval: ApprovalConfig | undefined, reads: SourceReads): Pick<Classification, "sender" | "senderBasis"> {
  const { sender, senderBasis } = guarded(db, () => {
    const verdict = classifySender(readSourceFacts(db, request, reads).sender, senderConfig(approval ?? DEFAULTS, request.scope));
    return { ...CLASSIFIER_ERROR, sender: verdict.sender, senderBasis: verdict.basis };
  });
  return { sender, senderBasis };
}
