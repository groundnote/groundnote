import type { MandatoryException } from "../../config/approval.js";
import type { Db } from "../../db/connection.js";
import type { StoredRow } from "../../domain/kinds/stored-request.js";
import type { KeyedReader } from "../../domain/keyed-opposites.js";
import { attachmentHolding, ensureReadings, MAX_PROBE_CHARS, quoteSearch, type WorkBudget } from "../../domain/quote-check.js";
import { readSourceVersion } from "../../domain/source-read.js";
import { fromAddress, sightedMailboxes, type TrustSettings } from "../../trust/grounds.js";
import { conflictsOf } from "../../trust/level.js";
import { senderConfig, storedAuth, type Classification } from "./classify.js";
import { classifySender, dmarcAuthor } from "./sender.js";

/*
 * Independence of two open proposals of two sources that say the same statement (architecture.md §17.4, E-008 V9,
 * decision A of the coordinator 2026-11-19): conditions 1–8 in order, the first that fails named, every doubt failing
 * closed. Lives beside the sender rules of approval-modes.md §4, which `src/trust/**` may not import (§17.9 S1). The
 * single writer of `corroboration_check`.
 */

export type IndependenceBasis =
  | "indep-ok"
  | "indep-same-source"
  | "indep-same-thread"
  | "indep-copy"
  | "indep-author-unknown"
  | "indep-same-author"
  | "indep-external-only"
  | "indep-injection"
  | `indep-exception-${MandatoryException}`
  | "indep-conflict";

export interface IndependenceVerdict {
  verdict: "independent" | "dependent";
  basis: IndependenceBasis;
}

/** One side of the pair: the stored proposal and its source as stored now; its classification read with the other excluded. */
export interface PairSide {
  row: StoredRow;
  classification: Classification;
}

interface SourceFacts {
  id: string;
  kind: string;
  version: number;
  thread: string | null;
  sender: string | null;
  feeder: string;
}

interface Author {
  address: string;
  /** The operator (a proven Sent sighting) or an internal sender (§4). */
  inside: boolean;
}

function sourceOf(db: Db, sourceId: string): SourceFacts | undefined {
  return db.prepare("SELECT id, kind, version, thread, sender, feeder FROM current_source WHERE id = ?").get(sourceId) as SourceFacts | undefined;
}

/**
 * Condition 3 for one direction: `quote` stands in the source's text or, for a mail, in an attachment with wording. The
 * search does not tell a spent budget from a miss, so a form over the budget or a spent budget counts as found.
 */
function standsIn(db: Db, source: SourceFacts, quote: string): boolean {
  ensureReadings(db, source.id);
  const sizes = db
    .prepare("SELECT octet_length(value) FROM source_reading WHERE source_id = ? AND version = ? AND form IN ('plain', 'joined')")
    .pluck()
    .all(source.id, source.version) as number[];
  if (sizes.some((bytes) => bytes > MAX_PROBE_CHARS)) return true;
  const budget: WorkBudget = { left: MAX_PROBE_CHARS };
  if (quoteSearch(db, source.id, source.version)(quote, budget) || budget.left <= 0) return true;
  if (source.kind !== "mail") return false;
  const attachments = readSourceVersion(db, source.id, source.version)?.attachments ?? [];
  if (attachments.some((a) => (a.text?.length ?? 0) > MAX_PROBE_CHARS)) return true;
  const fresh: WorkBudget = { left: MAX_PROBE_CHARS };
  return attachmentHolding(attachments, quote, fresh) !== null || fresh.left <= 0;
}

/**
 * Condition 4: the author of a mail, known when the operator sent it (a proven Sent sighting of its current version by a
 * declared mailbox whose address is the `From`) or when a trusted `Authentication-Results` says `dmarc=pass` for its
 * domain; inside when sent by the operator or internal by §4. Meetings, chats, Notion and manual sources stay unknown.
 */
function authorOf(db: Db, source: SourceFacts, scope: string, settings: TrustSettings): Author | null {
  if (source.kind !== "mail") return null;
  const from = source.sender === null ? null : fromAddress(source.sender);
  if (from !== null && sightedMailboxes(db, source.id, source.version, settings).has(from)) return { address: from, inside: true };
  if (settings.approval === undefined) return null;
  const facts = { kind: "mail" as const, feeder: source.feeder, auth: storedAuth(db, source.id) };
  const config = senderConfig(settings.approval, scope);
  const verified = dmarcAuthor(facts, config);
  if (verified === null) return null;
  return { address: verified, inside: classifySender(facts, config).sender === "internal" };
}

const domainOf = (address: string): string => address.slice(address.lastIndexOf("@") + 1);

const dependent = (basis: IndependenceBasis): IndependenceVerdict => ({ verdict: "dependent", basis });

/**
 * Whether the source of `other` corroborates `head` independently: conditions 1–8 of §17.4 in order, on both proposals
 * as they stand now. `keyed`: the keyed statements a caller read once for many heads.
 */
export function independence(db: Db, scope: string, head: PairSide, other: PairSide, settings: TrustSettings, keyed?: KeyedReader): IndependenceVerdict {
  const a = sourceOf(db, head.row.source_id);
  const b = sourceOf(db, other.row.source_id);
  if (a === undefined || b === undefined || a.id === b.id) return dependent("indep-same-source");
  if (a.thread !== null && a.thread === b.thread) return dependent("indep-same-thread");
  if (standsIn(db, b, head.row.quote) || standsIn(db, a, other.row.quote)) return dependent("indep-copy");
  const authorA = authorOf(db, a, scope, settings);
  const authorB = authorOf(db, b, scope, settings);
  if (authorA === null || authorB === null) return dependent("indep-author-unknown");
  const bothOutside = !authorA.inside && !authorB.inside;
  if (authorA.address === authorB.address || (bothOutside && domainOf(authorA.address) === domainOf(authorB.address))) return dependent("indep-same-author");
  if (bothOutside) return dependent("indep-external-only");
  if (head.classification.detector.length > 0 || other.classification.detector.length > 0) return dependent("indep-injection");
  // Both are proposals (decision A), so an exception of the corroborating one stops the pair as well as the head's.
  const exception = [...head.classification.exceptions, ...other.classification.exceptions][0];
  if (exception !== undefined) return dependent(`indep-exception-${exception}`);
  const conflicts = keyed === undefined ? conflictsOf(db, head.row.rule_id, "all") : conflictsOf(db, head.row.rule_id, "all", keyed);
  if (conflicts.refs.length > 0 || conflicts.held > 0 || conflicts.more) return dependent("indep-conflict");
  return { verdict: "independent", basis: "indep-ok" };
}

/**
 * Keeps the verdict that carries an adoption, on the version the ground confirms. A failing verdict is read again at
 * every run and on the asks page, never stored: a stored `dependent` would outlive the conflict that caused it.
 */
export function recordIndependence(db: Db, ruleId: string, version: number, otherSourceId: string, verdict: IndependenceVerdict, now: Date): void {
  db.prepare("INSERT INTO corroboration_check (rule_id, version, source_id, verdict, basis, checked_at) VALUES (?, ?, ?, ?, ?, ?)").run(
    ruleId,
    version,
    otherSourceId,
    verdict.verdict,
    verdict.basis,
    now.toISOString(),
  );
}
