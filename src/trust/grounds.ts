import { sentReaders, trustGroundsOf, type ApprovalConfig, type MandatoryException } from "../config/approval.js";
import type { FeederConfig } from "../config/feeders.js";
import type { Db } from "../db/connection.js";
import { MAX_PROBE_CHARS, textPlaces } from "../domain/quote-check.js";
import { conflictsOf } from "./level.js";
import { ownText } from "./own-text.js";

/** The first failing condition of `operator-self` (architecture.md §17.3), or the mandatory exception that stops it. */
export type OperatorSelfBasis =
  | "self-off"
  | "self-not-mail"
  | "self-no-sighting"
  | "self-from-mismatch"
  | "self-from-unparsable"
  | "self-quote-outside-own-text"
  | "self-conflict"
  | MandatoryException;

export type GroundVerdict = { holds: true } | { holds: false; basis: OperatorSelfBasis };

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

/** The operator mailboxes with a proven sent sighting of the source's current version by a feeder that reads them now (condition 3). */
function sightedMailboxes(db: Db, sourceId: string, version: number, settings: TrustSettings): Set<string> {
  const declared = new Set((settings.approval?.operator_mailboxes ?? []).map((mailbox) => mailbox.address));
  const readers = sentReaders(settings.feeders);
  const rows = db
    .prepare("SELECT mailbox, feeder FROM source_sighting WHERE source_id = ? AND source_version = ? AND folder = 'sent' AND proof IS NOT NULL")
    .all(sourceId, version) as { mailbox: string; feeder: string }[];
  return new Set(rows.filter((row) => declared.has(row.mailbox) && readers.get(row.mailbox)?.has(row.feeder) === true).map((row) => row.mailbox));
}

/** Condition 5: the quote stands in the own text of the mail, as `checkQuote` normalises it; a search out of budget fails. */
function inOwnText(excerpt: string, quote: string): boolean {
  const found = textPlaces(ownText(excerpt))(quote, { left: MAX_PROBE_CHARS });
  return found.complete && found.places.length > 0;
}

/**
 * The ground `operator-self` (architecture.md §17.3): all six conditions in order, the first that fails named. Reads only;
 * the sighting is the signal, the `From` a cross-check against send-as delegates.
 */
export function operatorSelf(db: Db, question: GroundQuestion, settings: TrustSettings): GroundVerdict {
  if (!trustGroundsOf(settings.approval, question.scope).includes("operator-self")) return { holds: false, basis: "self-off" };
  const { source } = question;
  const row = source === null ? undefined : (db.prepare("SELECT kind, version, sender, excerpt FROM current_source WHERE id = ?").get(source.id) as MailRow | undefined);
  if (source === null || row?.kind !== "mail") return { holds: false, basis: "self-not-mail" };
  const sighted = sightedMailboxes(db, source.id, row.version, settings);
  if (sighted.size === 0) return { holds: false, basis: "self-no-sighting" };
  const from = row.sender === null ? null : fromAddress(row.sender);
  if (from === null) return { holds: false, basis: "self-from-unparsable" };
  if (!sighted.has(from)) return { holds: false, basis: "self-from-mismatch" };
  if (row.excerpt === null || !inOwnText(row.excerpt, source.quote)) return { holds: false, basis: "self-quote-outside-own-text" };
  const exception = question.exceptions[0];
  if (exception !== undefined) return { holds: false, basis: exception };
  const conflicts = conflictsOf(db, question.ruleId, "all");
  if (conflicts.refs.length > 0 || conflicts.held > 0 || conflicts.more) return { holds: false, basis: "self-conflict" };
  return { holds: true };
}
