import { PASSAGE_REF, RULE_ID, RULE_REF, SCOPE_NAME } from "../domain/ids.js";
import { MANDATORY_EXCEPTIONS, STRUCTURE_EXCEPTIONS } from "../config/approval.js";
import { CHANNELS } from "../config/channels.js";
import { Coverage, SOURCE_KINDS as ENTRY_SOURCE_KINDS } from "../contracts/output.js";
import { REMEDY } from "../graph/errors.js";
import { SEALED_REF } from "../sealed/ref.js";
import { EXCEPTION_WARNING, TRUST_BASES, TRUST_LEVELS, TRUST_LIMIT, type TrustBasis } from "../trust/schemas.js";
import { ENTITY_ID, ENTITY_REF, LINK_ID, LINK_REF, REVIEW_ID } from "../graph/ids.js";
import { detectInjectionSignals, type Signal } from "./injection-signals.js";
import { newBoundary, renderForModel, splitSentences, UNTRUSTED_PREAMBLE, untrustedUnits, type TextUnit } from "./untrusted.js";

/**
 * Model-facing form of a result (bundles, rule versions, provenance, proposals) for the MCP
 * `text` content and the CLI (threat model PI-5, PI-6, F4, R9).
 *
 * It fails closed: a string counts as server text only if its field is listed in
 * {@link SERVER_FIELDS} and the value has that field's shape. Everything else (statements,
 * quotes, excerpts, subjects, speakers, attachment names, links, source ids, keywords, query
 * terms) is foreign and leaves only inside an untrusted block. A statement is `human-confirmed`
 * only while its record says `status: "confirmed"` and `adoption.kind: "person"`; a proposal's
 * and an auto-adopted statement are untrusted, the latter in a block marked `auto-adopted`.
 */

const INSTANT = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d{1,9})?)?(Z|[+-]\d{2}:\d{2}))?$/;
const ENUM = /^[a-z][a-z-]{0,39}$/;
const GRANT = /^[a-z]+:[A-Za-z0-9_-]{1,64}$/;

const inner = (re: RegExp): string => re.source.replace(/^\^|\$$/g, "");
const anyOf = (parts: readonly string[]): RegExp => new RegExp(`^(?:${parts.join("|")})$`);
const literal = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const ID = inner(ENTITY_ID);
const SCOPE = inner(SCOPE_NAME);
const COUNT = "\\d{1,6}";
/** Rule and entity ends; source and attachment ends carry feeder-chosen ids and stay foreign. */
const OWN_END = `rule\\/${inner(RULE_ID)}|entity\\/${ID}`;
const SLOT = "\u0000";

/** A server text template: literal text, each `SLOT` replaced by the shape of the value code puts there. */
function template(text: string, ...slots: string[]): string {
  const parts = text.split(SLOT);
  return parts.map((part, i) => literal(part) + (i < parts.length - 1 ? `(?:${slots[i] ?? "(?!)"})` : "")).join("");
}

/** `remedy` of a graph error (docs/graph.md §8): the fixed texts and the templates with ids, ends, scopes, limits. */
const GRAPH_REMEDY = anyOf([
  ...(Object.values(REMEDY) as readonly unknown[]).filter((r): r is string => typeof r === "string").map(literal),
  template(REMEDY.cycle(SLOT, SLOT), ID, ID, ID),
  template(REMEDY.scopeMismatch(SLOT), SCOPE, SCOPE),
  template(REMEDY.maxDepth(Number.NaN).replace("NaN", SLOT), COUNT),
  template(REMEDY.referenceUnknown(SLOT, SLOT), OWN_END, SCOPE),
  template(REMEDY.archived(SLOT, SLOT), OWN_END, SCOPE),
]);

/** `next[].why`: the fixed reasons of src/graph and the ones that name an id or a page. */
const GRAPH_WHY = anyOf([
  ...[
    "find the current entity",
    "find the parent",
    "find an active parent",
    "find a higher parent",
    "find the entity",
    "find the current id by name",
    "file the item there",
    "see the top level",
    "see what lies below",
    "see what else is filed there",
    "check the entity",
    "check the place",
    "ask again with depth 3 or less",
    "only if the person says none is meant",
    "create it under that parent",
    "merge them with same_as if the person says they are one",
  ].map(literal),
  template(`check ${SLOT}`, ID),
  template(`check the best candidate ${SLOT}`, ID),
  template(`see the children of ${SLOT}`, ID),
  template(`expand ${SLOT} (${SLOT} hidden)`, ID, COUNT),
  template(`next page ${SLOT} of ${SLOT}`, COUNT, COUNT),
  template(`next page ${SLOT}`, COUNT),
]);

/** `next[].tool`: the tools and prompts of docs/graph.md §9. */
const NEXT_TOOL = anyOf([
  "entity_(?:resolve|create|move|update|tree|path)",
  "link_(?:propose|list)",
  "search_rules|read_rule|provenance|propose_rule|open_proposals|scopes|rule_retract",
  "prepare_reply|create_level|file_incoming_mail|assign_document|restructure|where_does_this_belong",
]);

const STAGE_STATE = /^(?:on|off|loading|failed|budget)$/;

/**
 * `reasons` of a rule's classification (`Reason` in src/domain/proposals.ts) and of a structure proposal
 * (`StructureReason`). Written out, since the CLI renders with this module and must not reach the
 * writers; test/security/model-output.test.ts holds the list against both. `injection` and `secret`
 * never leave as a reason: they refuse.
 */
const RULE_REASONS = ["payment", "external-sensitive", "contradiction", "review", "unchecked-quote", "uncertain", "mode", "daily-limit", "volume", "quality-gate", "quote-support", "one-off"];
const STRUCTURE_REASONS = ["end-unconfirmed", "relation-pending", "relation-support"];
const REASONS = anyOf([...RULE_REASONS, ...STRUCTURE_EXCEPTIONS.filter((e) => e !== "injection" && e !== "secret" && e !== "sealed-subject"), ...STRUCTURE_REASONS].map(literal));

/** The one text `why_found` has without query terms or a quote (`buildWhy`); every other value names them and stays foreign. */
const WHY_BY_MEANING = anyOf([literal("found by meaning, not by a word of the query")]);
/** `LIVE_NOTE` of src/knowledge/live.ts, the same test holds them equal. */
const LIVE_NOTE = "This shows what was said. Fetch the current state from the system itself, with your own rights.";

const SERVER_FIELDS: Readonly<Record<string, RegExp>> = {
  id: anyOf([ID, inner(LINK_ID), inner(REVIEW_ID)]),
  parent_id: ENTITY_ID,
  from_ref: anyOf([OWN_END]),
  to_ref: anyOf([OWN_END]),
  type: /^[a-z][a-z0-9_]{1,29}$/,
  error: ENUM,
  match: ENUM,
  change: ENUM,
  channel: ENUM,
  tool: NEXT_TOOL,
  why: GRAPH_WHY,
  remedy: GRAPH_REMEDY,
  valid_to: INSTANT,
  // A sealed ref (16.15 5e, S3.5): scope, sid and version only, never a label.
  ref: new RegExp(`${RULE_REF.source}|${ENTITY_REF.source}|${LINK_REF.source}|${PASSAGE_REF.source}|${SEALED_REF.source}`),
  category: /^(?:erasure-request|confidential|capture-error|other)$/,
  refs: new RegExp(`${RULE_REF.source}|${ENTITY_REF.source}|${PASSAGE_REF.source}`),
  proposed_refs: new RegExp(`${RULE_REF.source}|${ENTITY_REF.source}`),
  auto_adopted_refs: new RegExp(`${RULE_REF.source}|${ENTITY_REF.source}`),
  matched_on: /^(?:same-quote|same-source|same-batch|similar-statement|shared-keywords|shared-relation)$/,
  rule_id: RULE_ID,
  supersedes: RULE_ID,
  superseded_by: RULE_ID,
  scope: SCOPE_NAME,
  scopes: SCOPE_NAME,
  kind: ENUM,
  status: ENUM,
  state: ENUM,
  text_origin: ENUM,
  origin: ENUM,
  stages: /^[abc]$/,
  date: INSTANT,
  said_at: INSTANT,
  created_at: INSTANT,
  changed_at: INSTANT,
  decided_at: INSTANT,
  occurred_at: INSTANT,
  fetched_at: INSTANT,
  last_reviewed_at: INSTANT,
  valid_from: INSTANT,
  valid_until: INSTANT,
  expires_on: INSTANT,
  a: STAGE_STATE,
  b: STAGE_STATE,
  c: STAGE_STATE,
  timestamp: /^\d{1,4}:\d{2}(:\d{2})?$/,
  search_id: /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
  approval_url: /^https?:\/\/[A-Za-z0-9.:/_-]{1,300}$/,
  recheck: /^still valid\?$/,
  adoption: /^(?:auto|review|discarded)$/,
  at: INSTANT,
  // The weekly list (architecture.md §17.7): its window and when an agent last asked.
  since: INSTANT,
  until: INSTANT,
  asked_at: INSTANT,
  mode: /^(?:autonomous|classified|manual)$/,
  outcome: /^(?:auto|review)$/,
  ruleset: /^r[1-9]\d{0,3}$/,
  classified_at: INSTANT,
  reasons: REASONS,
  auto_adopted_at: INSTANT,
  changed_by: GRANT,
  decided_by: GRANT,
  fulltext_sha256: /^[0-9a-f]{64}$/,
  quote_state: /^(?:found|lost)$/,
  // Search answers of the memory phase (docs/memory/output.md): their codes, counts and times.
  why_found: WHY_BY_MEANING,
  coverage: anyOf(Coverage.options.map(literal)),
  not_connected: anyOf(CHANNELS.map(literal)),
  channels: anyOf(ENTRY_SOURCE_KINDS.map(literal)),
  confirmed_by: /^(?:person|policy|none)$/,
  last_evidence_at: INSTANT,
  // Trust of a head (architecture.md §17.2): level, basis and the refs it conflicts with are read by the server.
  level: anyOf(TRUST_LEVELS.map(literal)),
  basis: anyOf(TRUST_BASES.map(literal)),
  conflicts: RULE_REF,
  exceptions: anyOf(MANDATORY_EXCEPTIONS.map(literal)),
  entity: ENTITY_REF,
  note: anyOf([literal(LIVE_NOTE)]),
  // The freshness of a passage head (D404, D408); its title, heading path and text stay foreign. `reason`:
  // the codes of `UncheckedReason` and `FailedReason` in src/search/schemas.ts, the same test holds them equal.
  edited_at: INSTANT,
  checked_at: INSTANT,
  reason: /^(?:off|beyond-limit|proactive|settling|timeout|budget|rate-limited|unreachable|auth-failed|token-missing|gone|untracked|no-connector|invalid|internal|http-[45]\d\d)$/,
  // The release answers of 16.15 5e and the frame of a `sealed-value` block; never the value.
  release_id: /^rel-[a-z0-9]{12}$/,
  sink: /^(?:display|caller|restore|endpoint:[a-z][a-z0-9-]{1,39})$/,
  expires_at: INSTANT,
  sealed_kind: /^[a-z][a-z0-9-]{1,39}$/,
  handling: /^do-not-store$/,
};

/** Objects whose keys are data (query terms), not field names. */
const DATA_MAPS: ReadonlySet<string> = new Set(["variants"]);
/** Objects with a strict contract schema (`Relation`); their foreign text marks the enclosing record. */
const UNMARKED: ReadonlySet<string> = new Set(["relations"]);
const FIELD_NAME = /^[a-z][a-z0-9_]{0,39}$/;
const SOURCE_KINDS: ReadonlySet<unknown> = new Set(["jamie", "mail", "chat", "notion", "manual"]);

type Json = Readonly<Record<string, unknown>>;

function isRecord(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isServerText(field: string, value: string): boolean {
  return SERVER_FIELDS[field]?.test(value) ?? false;
}

function isDataMap(field: string, value: Json): boolean {
  return DATA_MAPS.has(field) || Object.keys(value).some((k) => !FIELD_NAME.test(k));
}

/** Every foreign string below `value`, map keys included. */
function foreignTexts(value: unknown, field: string, out: string[]): string[] {
  if (typeof value === "string") {
    if (!isServerText(field, value)) out.push(value);
  } else if (Array.isArray(value)) {
    for (const item of value) foreignTexts(item, field, out);
  } else if (isRecord(value)) {
    const map = isDataMap(field, value);
    for (const [k, v] of Object.entries(value)) {
      if (k === "untrusted" || k === "signals") continue;
      if (map) out.push(k);
      foreignTexts(v, map ? "" : k, out);
    }
  }
  return out;
}

/** Injection signals over the foreign text of one record, one per signal id. */
export function signalsOf(value: unknown): Signal[] {
  const seen = new Map<string, Signal>();
  for (const text of foreignTexts(value, "", [])) {
    for (const signal of detectInjectionSignals(text)) if (!seen.has(signal.id)) seen.set(signal.id, signal);
  }
  return [...seen.values()];
}

function holdsForeignText(record: Json): boolean {
  return Object.entries(record).some(([k, v]) => {
    if (typeof v === "string") return !isServerText(k, v);
    if (UNMARKED.has(k)) return foreignTexts(v, k, []).length > 0;
    if (Array.isArray(v)) return v.some((item) => typeof item === "string" && !isServerText(k, item));
    return isRecord(v) && isDataMap(k, v);
  });
}

function annotate(value: unknown, field: string): unknown {
  if (Array.isArray(value)) return value.map((item) => annotate(item, field));
  if (!isRecord(value) || isDataMap(field, value) || UNMARKED.has(field)) return value;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) out[k] = annotate(v, k);
  if (holdsForeignText(value)) out.untrusted = true;
  if (typeof value.ref === "string") out.signals = signalsOf(value);
  return out;
}

/**
 * The structured result with `untrusted: true` on every object that holds foreign text and
 * `signals` on every record with a `ref` (bundle head, entry, version, proposal, provenance).
 * Values are unchanged.
 */
export function annotateForeign<T extends Json>(value: T): T & Json {
  return annotate(value, "") as T & Json;
}

function plain(text: string): TextUnit {
  return { text, provenance: { kind: "groundnote" } };
}

function originOf(record: Json, inherited: string): string {
  if (typeof record.ref === "string") return record.ref;
  if (typeof record.id === "string" && SOURCE_KINDS.has(record.kind)) return `source/${record.id}`;
  return inherited;
}

function isStatement(field: string, parent: Json): boolean {
  return field === "statement" || (field === "title" && (parent.kind === "rule" || parent.kind === "note"));
}

/** The adoption kind of a rule record; anything but a well-formed object counts as not adopted. */
function adoptionKind(record: Json): unknown {
  const adoption = record.adoption;
  return isRecord(adoption) ? adoption.kind : undefined;
}

/**
 * R9, D89: a statement is human-confirmed only while its record is confirmed and a person adopted
 * it. An auto-adopted statement stays inside an untrusted block marked `auto-adopted`; a record
 * without `adoption` (a version row) fails closed to untrusted.
 */
function statementUnits(text: string, parent: Json, origin: string): TextUnit[] {
  const ref = parent.ref;
  const kind = adoptionKind(parent);
  if (parent.status === "confirmed" && kind === "person" && typeof ref === "string" && RULE_REF.test(ref)) {
    return splitSentences(text).map((sentence) => ({ text: sentence, provenance: { kind: "human-confirmed", ref } }));
  }
  if (kind === "auto") return untrustedUnits(text, origin, { autoAdopted: true });
  return untrustedUnits(text, origin);
}

/** `auto-adopted on <day>, source <source id>`: the source id is feeder-chosen and stays foreign. */
const MARKING = /^(auto-adopted on \d{4}-\d{2}-\d{2}, source) (.+)$/s;

function markingUnits(path: string, marking: string, origin: string, out: TextUnit[]): void {
  const match = MARKING.exec(marking);
  if (match === null) {
    foreignUnits(path, untrustedUnits(marking, origin), out);
    return;
  }
  out.push(plain(`${path}: ${match[1] ?? ""}`), ...untrustedUnits(match[2] ?? "", origin));
}

function foreignUnits(path: string, units: TextUnit[], out: TextUnit[]): void {
  out.push(plain(units.length === 0 ? `${path}: (blank)` : `${path}:`), ...units);
}

/** `<Label> from <day>: <statement>…`: the statement inside follows the head's status. */
function lineUnits(path: string, line: string, head: Json, origin: string, out: TextUnit[]): void {
  const statement = head.title;
  const at = typeof statement === "string" ? line.indexOf(`: ${statement}`) : -1;
  if (typeof statement !== "string" || at < 0) {
    foreignUnits(path, untrustedUnits(line, origin), out);
    return;
  }
  const start = at + 2;
  out.push(plain(`${path}: ${line.slice(0, start)}`), ...statementUnits(statement, head, originOf(head, origin)));
  out.push(plain(`${path} (continued): ${line.slice(start + statement.length)}`));
}

/**
 * The server line before a bundle whose head is not confirmed by a person, or before such a statement outside a bundle
 * (§17.2 "Marking"); null for one a person confirmed and for a record without `trust` (a passage carries its own
 * `freshness`). Any level other than `confirmed` fails closed to a hint, and so does a confirmed basis other than a
 * person's, `null` included (#404).
 */
function trustLine(head: Json): string | null {
  const trust = head.trust;
  if (!isRecord(trust)) return null;
  if (trust.level === "confirmed") return confirmedLine(trust.basis);
  // Only server codes are named; a value of any other shape is left out, never echoed.
  const exceptions = Array.isArray(trust.exceptions) ? trust.exceptions.filter((e): e is string => typeof e === "string" && EXCEPTION_NAMES.has(e)) : [];
  const warning = exceptions.length === 0 ? "" : `; exceptions: ${exceptions.join(", ")} — ${EXCEPTION_WARNING}`;
  if (trust.level !== "conflict") return `trust: unconfirmed, hint only${warning}`;
  const refs = Array.isArray(trust.conflicts) ? trust.conflicts.filter((r): r is string => typeof r === "string" && RULE_REF.test(r)) : [];
  const held = typeof trust.held_conflicts === "number" && Number.isInteger(trust.held_conflicts) && trust.held_conflicts > 0 ? [`${String(trust.held_conflicts)} held for a person`] : [];
  const named = [...refs, ...held, ...(trust.more_conflicts === true ? ["more not read"] : [])];
  return `trust: conflict with ${named.length === 0 ? "(none named)" : named.join(", ")}, hint only${warning}`;
}

/** The bases of a person's confirmation; every other confirmed head, `basis: null` included, was confirmed without one (#404). */
const BY_PERSON: readonly string[] = ["person", "operator_on_use"] satisfies readonly TrustBasis[];
/** What the line names: a known basis without a person, else `none` (no decision led to the version, or a value of no known form). */
const WITHOUT_PERSON: readonly string[] = [...TRUST_BASES.filter((b) => !BY_PERSON.includes(b)), "none"];

function confirmedLine(basis: unknown): string | null {
  if (typeof basis === "string" && BY_PERSON.includes(basis)) return null;
  const named = typeof basis === "string" && WITHOUT_PERSON.includes(basis) ? basis : "none";
  return `trust: confirmed without a person (${named}) — ${EXCEPTION_WARNING}`;
}

const EXCEPTION_NAMES: ReadonlySet<string> = new Set(MANDATORY_EXCEPTIONS);
const TRUST_MARKER = new RegExp(
  `^trust: (?:(?:unconfirmed|conflict with .+), hint only(?:; exceptions: [a-z-]+(?:, [a-z-]+)* — ${literal(EXCEPTION_WARNING)})?` +
    `|confirmed without a person \\((?:${WITHOUT_PERSON.join("|")})\\) — ${literal(EXCEPTION_WARNING)})$`,
);

function isSignalList(value: readonly unknown[]): boolean {
  return value.every((s) => isRecord(s) && typeof s.id === "string" && ENUM.test(s.id));
}

function walk(value: unknown, path: string, field: string, parent: Json, origin: string, out: TextUnit[]): void {
  if (Array.isArray(value)) {
    if (field === "signals" && isSignalList(value)) {
      const ids = value.map((s) => (s as Json).id as string);
      out.push(plain(`${path}: ${ids.length === 0 ? "none" : ids.join(", ")}`));
      return;
    }
    if (value.length === 0) out.push(plain(`${path}: []`));
    value.forEach((item, i) => {
      walk(item, `${path}[${String(i)}]`, field, parent, origin, out);
    });
    return;
  }
  if (isRecord(value)) {
    const own = field === "query" ? "query" : originOf(value, origin);
    // A bundle is marked before its head; a statement without a bundle (an `EntryLine`, an open proposal) before itself.
    const hint = isRecord(value.head) ? trustLine(value.head) : field === "head" ? null : trustLine(value);
    if (hint !== null) out.push(plain(hint));
    if (isDataMap(field, value)) {
      Object.entries(value).forEach(([k, v], i) => {
        foreignUnits(`${path}[${String(i)}].key`, untrustedUnits(k, own), out);
        walk(v, `${path}[${String(i)}].value`, "", value, own, out);
      });
      return;
    }
    for (const [k, v] of Object.entries(value)) {
      if (k === "untrusted") continue;
      const p = path === "" ? k : `${path}.${k}`;
      if (k === "line" && typeof v === "string" && isRecord(value.head)) lineUnits(p, v, value.head, own, out);
      else walk(v, p, k, value, own, out);
    }
    return;
  }
  if (typeof value === "string") {
    if (field === "marking") markingUnits(path, value, origin, out);
    else if (isServerText(field, value)) out.push(plain(`${path}: ${value}`));
    else foreignUnits(path, isStatement(field, parent) ? statementUnits(value, parent, origin) : untrustedUnits(value, origin), out);
    return;
  }
  out.push(plain(`${path}: ${typeof value === "number" || typeof value === "boolean" ? String(value) : "null"}`));
}

/** The text units of a result in field order, each with its provenance. */
export function resultUnits(value: Json): TextUnit[] {
  const out: TextUnit[] = [];
  walk(value, "", "", value, "response", out);
  return out;
}

export interface ModelText {
  readonly text: string;
  readonly boundary: string;
}

/**
 * Renders a result for a model with one boundary for the whole response: the preamble, then one
 * line per server value and one block per foreign sentence.
 */
export function renderResultForModel(value: Json, boundary: string = newBoundary()): ModelText {
  const units = resultUnits(value);
  // `TRUST_LIMIT` once at the top of an answer with a hint (§17.2 "Marking").
  const hinted = units.some((unit) => unit.provenance.kind === "groundnote" && TRUST_MARKER.test(unit.text));
  const body = renderForModel(hinted ? [plain(TRUST_LIMIT), ...units] : units, boundary);
  return { text: `${UNTRUSTED_PREAMBLE} In this response <id> is ${boundary}.\n${body}`, boundary };
}
