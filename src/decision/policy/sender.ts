import type { ApprovalConfig } from "../../config/approval.js";
import { isMediated } from "../../domain/source-origin.js";

/**
 * Internal or external sender of a source (docs/approval-modes.md §4). A mail is internal only when
 * a service grant or a feeder stored it with an `auth` block, its From is listed, and the topmost
 * `Authentication-Results` value from a trusted authserv-id says `dmarc=pass` for the From domain.
 * A meeting is internal only when a feeder stored it and every segment the quote touches has a
 * listed speaker (docs/feeders.md §14), read from the source and never from the agent's `speaker`.
 * A mediated source (`source_store`, a person's `POST /v1/sources`, D494) is external whatever it claims.
 * Everything else is external or `none` (manual), with the first failing basis id.
 */

export type Sender = "internal" | "external" | "none";

export type SenderBasis =
  | "sender-internal"
  | "sender-jamie"
  | "sender-jamie-no-participants"
  | "sender-jamie-quote-unlocated"
  | "sender-jamie-speaker-missing"
  | "sender-jamie-speaker-unmatched"
  | "sender-jamie-speaker-ambiguous"
  | "sender-jamie-speaker-no-address"
  | "sender-jamie-speaker-not-listed"
  | "sender-jamie-internal"
  | "sender-chat"
  | "sender-notion"
  | "sender-manual"
  | "sender-mediated"
  | "sender-feeder-not-service"
  | "sender-no-auth"
  | "sender-not-listed"
  | "sender-authserv-untrusted"
  | "sender-dmarc-fail"
  | "sender-dmarc-none"
  | "sender-dmarc-temperror"
  | "sender-dmarc-permerror"
  | "sender-dmarc-missing"
  | "sender-header-from-mismatch"
  | "sender-unparsable";

export interface SenderVerdict {
  sender: Sender;
  basis: SenderBasis;
}

/**
 * What §4 reads of a stored source. `speakers` are the labels of all segments the quote touches,
 * empty when the quote is not located; `participants` those of the current source version.
 */
export type SenderFacts =
  | { kind: "mail"; feeder: string; auth: { from: string; authenticationResults: readonly string[] } | null }
  | {
      kind: "jamie" | "chat";
      feeder: string;
      speakers: readonly (string | null)[];
      participants: readonly { name: string; address: string | null }[];
    }
  | { kind: "manual"; feeder: string }
  /** A Notion page: guests can edit it, so no author makes it internal (docs/memory.md §8). */
  | { kind: "notion"; feeder: string };

export type SenderConfig = Pick<ApprovalConfig, "internal_senders" | "authserv_ids"> & {
  /** `approval.scopes.<s>.internal_participants` of the source's scope. */
  internalParticipants: readonly string[];
};

const DMARC_RESULTS = new Set(["pass", "fail", "none", "temperror", "permerror"]);

const external = (basis: SenderBasis): SenderVerdict => ({ sender: "external", basis });

/**
 * Header values, addresses and config entries are compared as ASCII only: `toLowerCase()` folds
 * some non-ASCII characters into ASCII (KELVIN SIGN U+212A → `k`), so a forged authserv-id or
 * domain could match a trusted one (parser differential, threat model R6).
 */
const NON_ASCII = /[^\t\n\r -~]/;
const PRINTABLE_ASCII = /^[ -~]+$/;

function asciiLower(text: string): string {
  return text.replace(/[A-Z]/g, (ch) => ch.toLowerCase());
}

/** Removes RFC 5322 comments outside quoted strings (each becomes a space); null when unbalanced. */
function stripComments(value: string): string | null {
  let out = "";
  let depth = 0;
  let quoted = false;
  for (let i = 0; i < value.length; i += 1) {
    const ch = value.charAt(i);
    if (ch === "\\") {
      if (depth === 0) out += value.slice(i, i + 2);
      i += 1;
      continue;
    }
    if (depth === 0 && quoted) {
      out += ch;
      if (ch === '"') quoted = false;
      continue;
    }
    if (ch === "(") {
      if (depth === 0) out += " ";
      depth += 1;
      continue;
    }
    if (ch === ")") {
      if (depth === 0) return null;
      depth -= 1;
      continue;
    }
    if (depth > 0) continue;
    if (ch === '"') quoted = true;
    out += ch;
  }
  return depth === 0 && !quoted ? out : null;
}

/** Splits at `;` outside quoted strings; every part trimmed. */
function splitSemicolons(text: string): string[] {
  const parts: string[] = [];
  let current = "";
  let quoted = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text.charAt(i);
    if (quoted && ch === "\\") {
      current += text.slice(i, i + 2);
      i += 1;
      continue;
    }
    if (ch === '"') quoted = !quoted;
    if (ch === ";" && !quoted) {
      parts.push(current.trim());
      current = "";
      continue;
    }
    current += ch;
  }
  parts.push(current.trim());
  return parts;
}

function unquote(value: string): string {
  return value.startsWith('"') ? value.slice(1, -1).replace(/\\(.)/g, "$1") : value;
}

const AUTHSERV = /^("(?:[^"\\]|\\.)*"|[^\s"]+)(?:\s+\d+)?$/;
const RESINFO = /^([a-z0-9][a-z0-9_.-]*)(?:\s*\/\s*\d+)?\s*=\s*([a-z0-9][a-z0-9_-]*)(?=\s|$)/i;
const PROPERTY = /\s+([a-z0-9][a-z0-9_-]*)(?:\.([a-z0-9][a-z0-9_.-]*))?\s*=\s*("(?:[^"\\]|\\.)*"|[^\s"]+)/iy;

interface ResInfo {
  method: string;
  result: string;
  properties: Map<string, string>;
}

interface ParsedHeader {
  authservId: string;
  results: ResInfo[];
}

function parseResInfo(text: string): ResInfo | null {
  const head = RESINFO.exec(text);
  if (head === null) return null;
  const properties = new Map<string, string>();
  PROPERTY.lastIndex = head[0].length;
  while (PROPERTY.lastIndex < text.length) {
    const property = PROPERTY.exec(text);
    if (property === null) return null;
    const [, ptype = "", name, value = ""] = property;
    properties.set(asciiLower(name === undefined ? ptype : `${ptype}.${name}`), unquote(value));
  }
  return { method: asciiLower(head[1] ?? ""), result: asciiLower(head[2] ?? ""), properties };
}

/** The authserv-id of one header value (RFC 8601 §2.2, version ignored); null when it does not parse. */
function authservIdOf(value: string): { id: string; rest: string[] } | null {
  if (NON_ASCII.test(value)) return null;
  const stripped = stripComments(value);
  if (stripped === null) return null;
  const [first = "", ...rest] = splitSemicolons(stripped);
  const match = AUTHSERV.exec(first);
  if (match === null) return null;
  return { id: asciiLower(unquote(match[1] ?? "")), rest };
}

/** A complete header value: authserv-id, then `none` or one or more resinfo; null when it does not parse. */
function parseHeader(id: string, rest: readonly string[]): ParsedHeader | null {
  if (rest.length === 0) return null;
  if (rest.length === 1 && asciiLower(rest[0] ?? "") === "none") return { authservId: id, results: [] };
  const results: ResInfo[] = [];
  for (const part of rest) {
    const info = parseResInfo(part);
    if (info === null) return null;
    results.push(info);
  }
  return { authservId: id, results };
}

function domainOf(address: string): string {
  return address.slice(address.lastIndexOf("@") + 1);
}

function isListed(from: string, internalSenders: readonly string[]): boolean {
  const domain = domainOf(from);
  return internalSenders.some((entry) => (entry.includes("@") ? entry === from : entry === domain));
}

/** Conditions 5 and 6 of §4 over the header values, top first. */
function dmarcVerdict(from: string, values: readonly string[], trusted: ReadonlySet<string>): SenderVerdict {
  for (const value of values) {
    const authserv = authservIdOf(value);
    if (authserv === null) return external("sender-unparsable");
    if (!trusted.has(authserv.id)) continue;
    const header = parseHeader(authserv.id, authserv.rest);
    if (header === null) return external("sender-unparsable");
    const dmarc = header.results.filter((r) => r.method === "dmarc");
    if (dmarc.some((r) => !DMARC_RESULTS.has(r.result))) return external("sender-unparsable");
    const domain = domainOf(from);
    const passes = dmarc.filter((r) => r.result === "pass");
    if (passes.some((r) => asciiLower(r.properties.get("header.from") ?? "") === domain)) {
      return { sender: "internal", basis: "sender-internal" };
    }
    if (passes.length > 0) return external("sender-header-from-mismatch");
    const first = dmarc[0];
    if (first === undefined) return external("sender-dmarc-missing");
    return external(`sender-dmarc-${first.result}` as SenderBasis);
  }
  return external("sender-authserv-untrusted");
}

/**
 * docs/feeders.md §14, conditions in table order over all touched labels, so the basis id is the
 * first failing condition. Names compare byte for byte: normalizing would let a look-alike match.
 */
function meetingVerdict(facts: Extract<SenderFacts, { kind: "jamie" | "chat" }>, listed: readonly string[]): SenderVerdict {
  if (!facts.feeder.startsWith("feeder:")) return external("sender-jamie");
  if (facts.participants.length === 0) return external("sender-jamie-no-participants");
  if (facts.speakers.length === 0) return external("sender-jamie-quote-unlocated");
  const labels: string[] = [];
  for (const label of facts.speakers) {
    if (label === null || label === "") return external("sender-jamie-speaker-missing");
    labels.push(label);
  }
  const matches = labels.map((label) => facts.participants.filter((p) => p.name === label));
  if (matches.some((m) => m.length === 0)) return external("sender-jamie-speaker-unmatched");
  if (matches.some((m) => m.length > 1)) return external("sender-jamie-speaker-ambiguous");
  const addresses = matches.map((m) => m[0]?.address ?? null);
  if (addresses.some((a) => a === null)) return external("sender-jamie-speaker-no-address");
  if (addresses.some((a) => a !== null && !PRINTABLE_ASCII.test(a))) return external("sender-unparsable");
  if (addresses.some((a) => a !== null && !listed.includes(a))) return external("sender-jamie-speaker-not-listed");
  return { sender: "internal", basis: "sender-jamie-internal" };
}

/**
 * The From address of a stored mail whose topmost `Authentication-Results` of a trusted authserv-id says `dmarc=pass` for
 * its domain, lower case; null otherwise. §4 conditions 3, 5 and 6 without the list of internal senders: an author known,
 * internal or not (architecture.md §17.4 condition 4).
 */
export function dmarcAuthor(facts: Extract<SenderFacts, { kind: "mail" }>, config: SenderConfig | undefined): string | null {
  if (!facts.feeder.startsWith("service:") && !facts.feeder.startsWith("feeder:")) return null;
  if (facts.auth === null) return null;
  const authservIds = config?.authserv_ids ?? [];
  if ([facts.auth.from, ...authservIds].some((text) => NON_ASCII.test(text))) return null;
  const from = asciiLower(facts.auth.from);
  return dmarcVerdict(from, facts.auth.authenticationResults, new Set(authservIds.map(asciiLower))).sender === "internal" ? from : null;
}

/** §4: the sender of a source and the basis id stored as `classification.sender_basis`. */
export function classifySender(facts: SenderFacts, config: SenderConfig | undefined): SenderVerdict {
  if (facts.kind === "manual") return { sender: "none", basis: "sender-manual" };
  // Before every kind's own rule: what a caller wrote names its sender, date and speakers itself (threat model FE22).
  if (isMediated(facts)) return external("sender-mediated");
  if (facts.kind === "chat") return external("sender-chat");
  if (facts.kind === "notion") return external("sender-notion");
  if (facts.kind !== "mail") return meetingVerdict(facts, config?.internalParticipants ?? []);
  if (!facts.feeder.startsWith("service:") && !facts.feeder.startsWith("feeder:")) return external("sender-feeder-not-service");
  if (facts.auth === null) return external("sender-no-auth");
  const internalSenders = config?.internal_senders ?? [];
  const authservIds = config?.authserv_ids ?? [];
  if ([facts.auth.from, ...internalSenders, ...authservIds].some((text) => NON_ASCII.test(text))) {
    return external("sender-unparsable");
  }
  const from = asciiLower(facts.auth.from);
  if (!isListed(from, internalSenders.map(asciiLower))) return external("sender-not-listed");
  return dmarcVerdict(from, facts.auth.authenticationResults, new Set(authservIds.map(asciiLower)));
}
