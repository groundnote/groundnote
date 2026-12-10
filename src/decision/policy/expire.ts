import type { ApprovalConfig } from "../../config/approval.js";
import type { Db } from "../../db/connection.js";
import { RULE_NOT_REDACTED } from "../../domain/redacted.js";
import { endLinksFrom } from "../../graph/links.js";
import { quoteKey } from "../../domain/quote-check.js";
import { isContradiction } from "../../domain/value-order.js";

/*
 * Expiry of untouched proposals (docs/approval-modes.md §7.2, D393), the only writer of `proposal_expiry` and
 * `proposal_restore`. The expiry runs from the tick in src/main.ts alone, never from MCP or an agent surface; the
 * restore from the approval page of a person. Expiring takes nothing over and writes no decision (invariant 12): a
 * person can still confirm or reject an expired proposal, and restoring puts it back into the queues.
 */

const DAY_MS = 86_400_000;

/**
 * The open proposals the clock has run out for: current version proposed, not redacted, older than `cutoff`
 * counted from the version or from its latest restore. Never a commitment with a due date, a contradiction
 * (`isContradiction`, the same definition the order by value ranks), one without a classification of its version,
 * one that waits for the judge (`proposal_wait`), or one others were rejected behind (`discard_original`, D480).
 */
const DUE = `SELECT o.rule_id, o.version FROM rule r JOIN open_proposal o ON o.rule_id = r.id
  WHERE ${RULE_NOT_REDACTED}
    AND NOT (o.kind = 'commitment' AND coalesce(json_extract(o.details, '$.due'), 'none') <> 'none')
    AND NOT ${isContradiction("o")}
    AND NOT EXISTS (SELECT 1 FROM proposal_wait w WHERE w.rule_id = o.rule_id)
    AND o.rule_id NOT IN (SELECT rule_id FROM discard_original)
    AND EXISTS (SELECT 1 FROM classification k WHERE k.rule_id = o.rule_id AND k.version = o.version)
    AND max(o.changed_at, coalesce((SELECT max(p.restored_at) FROM proposal_expiry e JOIN proposal_restore p ON p.expiry_seq = e.seq
                                    WHERE e.rule_id = o.rule_id AND e.version = o.version), '')) <= ?
  ORDER BY r.seq`;

/** Without an `approval` block nothing expires (M3); `proposal_ttl_days: null` switches it off. */
export function proposalTtlDays(approval: ApprovalConfig | undefined): number | null {
  return approval === undefined ? null : approval.proposal_ttl_days;
}

function dueRows(db: Db, ttlDays: number, now: Date): { rule_id: string; version: number }[] {
  const cutoff = new Date(now.getTime() - ttlDays * DAY_MS).toISOString();
  return db.prepare(DUE).all(cutoff) as { rule_id: string; version: number }[];
}

/** How many proposals the next tick would expire, for `doctor`; `null` when nothing expires in this instance. */
export function dueToExpire(db: Db, approval: ApprovalConfig | undefined, now: Date): number | null {
  const ttl = proposalTtlDays(approval);
  return ttl === null ? null : dueRows(db, ttl, now).length;
}

/** One tick for one scope, in one transaction: expires what is due and returns how many. */
export function expireProposals(db: Db, approval: ApprovalConfig | undefined, now: Date): number {
  const ttl = proposalTtlDays(approval);
  if (ttl === null) return 0;
  return db.transaction(() => {
    const insert = db.prepare("INSERT INTO proposal_expiry (rule_id, version, expired_at, ttl_days) VALUES (?, ?, ?, ?)");
    const rows = dueRows(db, ttl, now);
    for (const row of rows) {
      insert.run(row.rule_id, row.version, now.toISOString(), ttl);
      // The links that followed the proposal go with it; a restore brings them not back (D416).
      endLinksFrom(db, `rule/${row.rule_id}`, now);
    }
    return rows.length;
  })();
}

export interface Restorer {
  grantId: string;
  identity: string;
}

export type RestoreResult = { ok: true } | { ok: false; code: "not-expired" } | { ok: false; code: "source-version-replaced" } | { ok: false; code: "proposed-again"; current: { id: string; version: number } };

/** The rule a new proposal of the same quote, source and kind filed after the expiry, which took the key over. */
function proposedAgain(db: Db, ruleId: string, version: number): { id: string; version: number } | null {
  const row = db.prepare("SELECT source_id, quote, kind FROM rule_version WHERE rule_id = ? AND version = ?").get(ruleId, version) as { source_id: string; quote: string; kind: string };
  const holder = db.prepare("SELECT rule_id FROM proposal_key WHERE source_id = ? AND quote_sha256 = ? AND kind = ?").pluck().get(row.source_id, quoteKey(row.quote), row.kind) as string | undefined;
  if (holder === undefined || holder === ruleId) return null;
  return { id: holder, version: db.prepare("SELECT max(version) FROM rule_version WHERE rule_id = ?").pluck().get(holder) as number };
}

/**
 * A person brings an expired proposal back into the queues; the clock starts again now. Refused when its quote was
 * proposed again after the expiry and the key names the new proposal. Runs in the caller's transaction.
 */
export function restoreProposal(db: Db, ruleId: string, version: number, by: Restorer, now: Date): RestoreResult {
  const expiry = db.prepare(`SELECT x.seq FROM rule r JOIN expired_proposal x ON x.rule_id = r.id WHERE x.rule_id = ? AND x.version = ? AND ${RULE_NOT_REDACTED}`).pluck().get(ruleId, version) as
    | number
    | undefined;
  if (expiry === undefined) return { ok: false, code: "not-expired" };
  // A newer source version retired it without a successor (D410): nothing would be left to decide in the queue.
  if (db.prepare("SELECT 1 FROM proposal_replaced WHERE rule_id = ? AND by_rule_id IS NULL").get(ruleId) !== undefined) return { ok: false, code: "source-version-replaced" };
  // Two open proposals of one quote would answer each other as duplicates and pass the source limit twice.
  const again = proposedAgain(db, ruleId, version);
  if (again !== null) return { ok: false, code: "proposed-again", current: again };
  db.prepare("INSERT INTO proposal_restore (expiry_seq, restored_by, restored_by_identity, restored_at) VALUES (?, ?, ?, ?)").run(expiry, by.grantId, by.identity, now.toISOString());
  return { ok: true };
}
