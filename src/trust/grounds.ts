import { sentReaders, trustGroundsOf, type ApprovalConfig, type MandatoryException } from "../config/approval.js";
import type { FeederConfig } from "../config/feeders.js";
import type { Db } from "../db/connection.js";
import type { KeyedReader } from "../domain/keyed-opposites.js";
import { MAX_PROBE_CHARS, textPlaces } from "../domain/quote-check.js";
import { conflictsOf } from "./level.js";
import { ownText } from "./own-text.js";

/** The first failing condition of `operator-self` (architecture.md §17.3), or the mandatory exception that stops it. */
export type OperatorSelfBasis =
  | "self-off"
  | "ask-dismissed"
  | "self-not-mail"
  | "self-no-sighting"
  | "self-from-mismatch"
  | "self-from-unparsable"
  | "self-text-not-plain"
  | "self-quote-outside-own-text"
  | "self-not-supported"
  | "self-conflict"
  | MandatoryException;

export type GroundVerdict = { holds: true; ground: "operator-self" } | { holds: false; basis: OperatorSelfBasis };

/** What the grounds read of the instance: the scope's switch and the mailboxes, and who reads them now. */
export interface TrustSettings {
  approval: ApprovalConfig | undefined;
  feeders: readonly FeederConfig[];
}

/** The statement a ground is asked about: its stored rule, its source and quote, and what the classification raised. */
export interface GroundQuestion {
  scope: string;
  ruleId: string;
  /** Null for a manual source, which is never mail. */
  source: { id: string; quote: string } | null;
  exceptions: readonly MandatoryException[];
  /**
   * The quote-support judge found the statement supported by the quote (docs/memory.md, "Quote support"): the ground
   * vouches for a statement only as far as the judge bound it to the operator's words (coordinator 2026-11-19, option A).
   */
  supported: boolean;
}

interface MailRow {
  kind: string;
  version: number;
  sender: string | null;
  excerpt: string | null;
}

const BARE_ADDRESS = /^[^\s<>"@,;]+@[^\s<>"@,;]+$/;
const NAMED_ADDRESS = /^(?:"[^"]*"\s*|[^<>",;]*)<([^<>\s"@,;]+@[^<>\s"@,;]+)>$/;

/** The one address of a stored `From`, lower case; null for none, a group or a list. */
export function fromAddress(sender: string): string | null {
  const text = sender.trim();
  const named = NAMED_ADDRESS.exec(text);
  const address = named === null ? (BARE_ADDRESS.test(text) ? text : null) : (named[1] ?? null);
  return address === null ? null : address.toLowerCase();
}

/**
 * The operator mailboxes with a proven sent sighting of the source's current version by a feeder that reads them now
 * (condition 3), each with whether one of those sightings read the text with its lines (`plain`, `graph-text`).
 */
export function sightedMailboxes(db: Db, sourceId: string, version: number, settings: TrustSettings): Map<string, boolean> {
  const declared = new Set((settings.approval?.operator_mailboxes ?? []).map((mailbox) => mailbox.address));
  const readers = sentReaders(settings.feeders);
  const rows = db
    .prepare("SELECT mailbox, feeder, text_form FROM source_sighting WHERE source_id = ? AND source_version = ? AND folder = 'sent' AND proof IS NOT NULL")
    .all(sourceId, version) as { mailbox: string; feeder: string; text_form: string | null }[];
  const sighted = new Map<string, boolean>();
  for (const row of rows.filter((r) => declared.has(r.mailbox) && readers.get(r.mailbox)?.has(r.feeder) === true)) {
    sighted.set(row.mailbox, sighted.get(row.mailbox) === true || row.text_form === "plain" || row.text_form === "graph-text");
  }
  return sighted;
}

/** Condition 5: the quote stands in the own text of the mail, as `checkQuote` normalises it; a search out of budget fails. */
export function inOwnText(excerpt: string, quote: string): boolean {
  const found = textPlaces(ownText(excerpt))(quote, { left: MAX_PROBE_CHARS });
  return found.complete && found.places.length > 0;
}

/**
 * A person dismissed an ask of the rule's current version (§17.6): a person's no, which no ground overrules for that
 * version until a source version is fetched after it (coordinator 2026-11-19). A person's decision ends the proposal anyway.
 */
export function dismissedByPerson(db: Db, ruleId: string): boolean {
  return (
    db
      .prepare(
        `SELECT 1 FROM trust_ask a
           JOIN current_version c ON c.rule_id = a.rule_id AND c.version = a.version
          WHERE a.rule_id = ? AND a.outcome = 'dismissed'
            AND NOT EXISTS (SELECT 1 FROM source_version v WHERE v.source_id = c.source_id AND v.fetched_at > a.closed_at)`,
      )
      .get(ruleId) !== undefined
  );
}

/**
 * A person dismissed an ask of any version of the rule, whenever: what holds an adoption by mode in the approval rerun
 * (D455). Unlike `dismissedByPerson` a newer source version does not lift it, since whoever can edit a chat or a page
 * could otherwise undo the person's no (security review of #404 PR 2).
 */
export function everDismissedByPerson(db: Db, ruleId: string): boolean {
  return db.prepare("SELECT 1 FROM trust_ask WHERE rule_id = ? AND outcome = 'dismissed'").get(ruleId) !== undefined;
}

/**
 * Whether a head has an open conflict (§17.2 c1–c3) in view `all`, `more` included (fail closed): what stops the ground
 * `operator-self` (§17.3) and holds an adoption by mode or class (row 2b of `resolve()`, #404).
 */
export function hasOpenConflict(db: Db, ruleId: string, keyed?: KeyedReader): boolean {
  const conflicts = keyed === undefined ? conflictsOf(db, ruleId, "all") : conflictsOf(db, ruleId, "all", keyed);
  return conflicts.refs.length > 0 || conflicts.held > 0 || conflicts.more;
}

/**
 * The ground `operator-self` (architecture.md §17.3): all conditions in order, the first that fails named. Reads only;
 * the sighting is the signal, the `From` a cross-check against send-as delegates. `keyed`: the keyed statements a page
 * read once for all its heads (V2 S1); a single question reads its own.
 */
export function operatorSelf(db: Db, question: GroundQuestion, settings: TrustSettings, keyed?: KeyedReader): GroundVerdict {
  if (!trustGroundsOf(settings.approval, question.scope).includes("operator-self")) return { holds: false, basis: "self-off" };
  const { source } = question;
  const row = source === null ? undefined : (db.prepare("SELECT kind, version, sender, excerpt FROM current_source WHERE id = ?").get(source.id) as MailRow | undefined);
  if (source === null || row?.kind !== "mail") return { holds: false, basis: "self-not-mail" };
  const sighted = sightedMailboxes(db, source.id, row.version, settings);
  if (sighted.size === 0) return { holds: false, basis: "self-no-sighting" };
  const from = row.sender === null ? null : fromAddress(row.sender);
  if (from === null) return { holds: false, basis: "self-from-unparsable" };
  const lined = sighted.get(from);
  if (lined === undefined) return { holds: false, basis: "self-from-mismatch" };
  // Flattened HTML keeps no line, so no marker can cut the quoted part off (V7b security review, blocker 2).
  if (!lined) return { holds: false, basis: "self-text-not-plain" };
  if (row.excerpt === null || !inOwnText(row.excerpt, source.quote)) return { holds: false, basis: "self-quote-outside-own-text" };
  if (!question.supported) return { holds: false, basis: "self-not-supported" };
  const exception = question.exceptions[0];
  if (exception !== undefined) return { holds: false, basis: exception };
  if (hasOpenConflict(db, question.ruleId, keyed)) return { holds: false, basis: "self-conflict" };
  return { holds: true, ground: "operator-self" };
}
