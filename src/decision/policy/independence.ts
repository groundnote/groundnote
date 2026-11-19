import type { MandatoryException } from "../../config/approval.js";
import type { Db } from "../../db/connection.js";
import type { StoredRow } from "../../domain/kinds/stored-request.js";
import type { KeyedReader } from "../../domain/keyed-opposites.js";
import { attachmentHolding, ensureReadings, MAX_PROBE_CHARS, quoteSearch, type WorkBudget } from "../../domain/quote-check.js";
import { readSourceVersion } from "../../domain/source-read.js";
import { fromAddress, inOwnText, sightedMailboxes, type TrustSettings } from "../../trust/grounds.js";
import { conflictsOf } from "../../trust/level.js";
import { senderConfig, storedAuth, type Classification } from "./classify.js";
import { dmarcAuthor } from "./sender.js";

/*
 * Independence of two open proposals of two sources that say the same statement (architecture.md §17.4, E-008 V9,
 * decision A of the coordinator 2026-11-19): conditions 1–8, the first that fails named, every doubt failing closed.
 * Lives beside the sender rules of approval-modes.md §4, which `src/trust/**` may not import (§17.9 S1). The single
 * writer of `corroboration_check`.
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

/** `confirm`: the side whose statement the ground confirms, the operator's (security review V9, blocker 2). */
export type IndependenceVerdict = { verdict: "independent"; basis: "indep-ok"; confirm: "a" | "b" } | { verdict: "dependent"; basis: Exclude<IndependenceBasis, "indep-ok"> };

interface SourceFacts {
  id: string;
  kind: string;
  version: number;
  thread: string | null;
  sender: string | null;
  excerpt: string | null;
  feeder: string;
}

interface Author {
  address: string;
  /** The operator, who sent the mail and said the quote in its own text, read with its lines (§17.3 conditions 3–5). */
  inside: boolean;
}

function sourceOf(db: Db, sourceId: string): SourceFacts | undefined {
  return db.prepare("SELECT id, kind, version, thread, sender, excerpt, feeder FROM current_source WHERE id = ?").get(sourceId) as SourceFacts | undefined;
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
 * Condition 4: who said the quote. Only a mail, and only a quote in its own text: a quote from the part it quotes was
 * said by someone else (security review V9, blocker 1). The operator is inside when a declared mailbox sighted the
 * mail in Sent, read with its lines, its `From` that mailbox (§17.3 conditions 3–5). Any other mail is known by a
 * trusted `dmarc=pass` for its From domain and stays outside: the text form of a received mail is not stored, so a
 * flattened HTML reply of a colleague could carry a customer's words in its own text (residual R19).
 */
function authorOf(db: Db, source: SourceFacts, quote: string, scope: string, settings: TrustSettings): Author | null {
  if (source.kind !== "mail" || source.excerpt === null || !inOwnText(source.excerpt, quote)) return null;
  const from = source.sender === null ? null : fromAddress(source.sender);
  if (from !== null && sightedMailboxes(db, source.id, source.version, settings).get(from) === true) return { address: from, inside: true };
  if (settings.approval === undefined) return null;
  const verified = dmarcAuthor({ kind: "mail", feeder: source.feeder, auth: storedAuth(db, source.id) }, senderConfig(settings.approval, scope));
  return verified === null ? null : { address: verified, inside: false };
}

const domainOf = (address: string): string => address.slice(address.lastIndexOf("@") + 1);

const dependent = (basis: Exclude<IndependenceBasis, "indep-ok">): IndependenceVerdict => ({ verdict: "dependent", basis });

/**
 * Whether two proposals of two sources say the same statement independently (§17.4). The cheap conditions come first
 * (1, 2, then the authors of 4–6), the quote search of 3 after them and the classifications of 7 and 8 last, read only
 * then (security review V9, S3); all eight must hold, so the order changes only which id a pair failing several names.
 * `classified` gives each side's classification with the other excluded; `keyed` the keyed statements a caller read once.
 */
export function independence(
  db: Db,
  scope: string,
  a: StoredRow,
  b: StoredRow,
  classified: () => [Classification, Classification],
  settings: TrustSettings,
  keyed?: KeyedReader,
): IndependenceVerdict {
  const sourceA = sourceOf(db, a.source_id);
  const sourceB = sourceOf(db, b.source_id);
  if (sourceA === undefined || sourceB === undefined || sourceA.id === sourceB.id) return dependent("indep-same-source");
  if (sourceA.thread !== null && sourceA.thread === sourceB.thread) return dependent("indep-same-thread");
  const authorA = authorOf(db, sourceA, a.quote, scope, settings);
  const authorB = authorOf(db, sourceB, b.quote, scope, settings);
  if (authorA === null || authorB === null) return dependent("indep-author-unknown");
  const bothOutside = !authorA.inside && !authorB.inside;
  // Every declared mailbox is the operator's, so two of them are one author (security review V9 round 2, S2).
  const bothInside = authorA.inside && authorB.inside;
  if (bothInside || authorA.address === authorB.address || (bothOutside && domainOf(authorA.address) === domainOf(authorB.address))) return dependent("indep-same-author");
  if (bothOutside) return dependent("indep-external-only");
  if (standsIn(db, sourceB, a.quote) || standsIn(db, sourceA, b.quote)) return dependent("indep-copy");
  const [classA, classB] = classified();
  if (classA.detector.length > 0 || classB.detector.length > 0) return dependent("indep-injection");
  // Both are proposals (decision A), so an exception of either stops the pair.
  const exception = [...classA.exceptions, ...classB.exceptions][0];
  if (exception !== undefined) return dependent(`indep-exception-${exception}`);
  const confirmed = authorA.inside ? a : b;
  const conflicts = keyed === undefined ? conflictsOf(db, confirmed.rule_id, "all") : conflictsOf(db, confirmed.rule_id, "all", keyed);
  if (conflicts.refs.length > 0 || conflicts.held > 0 || conflicts.more) return dependent("indep-conflict");
  return { verdict: "independent", basis: "indep-ok", confirm: authorA.inside ? "a" : "b" };
}

/**
 * Keeps the verdict that carries an adoption, on the version the ground confirms. A failing verdict is read again at
 * every run and on the asks page, never stored: a stored `dependent` would outlive the conflict that caused it.
 */
export function recordIndependence(db: Db, ruleId: string, version: number, otherSourceId: string, now: Date): void {
  db.prepare("INSERT INTO corroboration_check (rule_id, version, source_id, verdict, basis, checked_at) VALUES (?, ?, ?, 'independent', 'indep-ok', ?)").run(
    ruleId,
    version,
    otherSourceId,
    now.toISOString(),
  );
}
