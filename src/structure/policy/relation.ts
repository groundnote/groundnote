import type { ApprovalConfig } from "../../config/approval.js";
import { effectivePolicy } from "../../config/approval.js";
import { linkRelationEffect, type RelationVerdict } from "../../contracts/extraction.js";
import { RELATION_EXCEPTION } from "../../contracts/kinds.js";
import type { LinkSettlePort, LinkSettleResult, QualityGatePort, RelationJudgePort, RelationRequest } from "../../contracts/ports.js";
import type { Db } from "../../db/connection.js";
import { targetsSendable, tombstoneOf } from "../../domain/redacted.js";
import { linkRef, parseEndpoint, scopeOfLinkId } from "../../graph/ids.js";
import type { Logger } from "../../log.js";
import { holdLink, isRelationJudged, referToPerson, settle as settleStructure, type PolicyContext, type StructureReason } from "./adopt.js";
import { reclassify, type StructureClassification } from "./classify.js";
import { DEFAULT_SUBTREE_MAX_NODES } from "../../config/approval.js";

/*
 * Links whose relation a judge reads (docs/memory.md, "Edges"; `LinkSettlePort`). Intake writes such a link
 * as `proposed`, holds it and adopts nothing, because intake is synchronous; after the commit `askHeld` asks
 * the judge and `settle` decides anew: ends, every deterministic check, mode, gates, then the verdict, which
 * may only let the mode do what it would do anyway. Everything else goes to a person.
 */

export { holdLink, isRelationJudged };


export interface RelationDeps {
  open(scope: string): Db;
  approval: ApprovalConfig | undefined;
  zone: string;
  now(): Date;
  log: Logger;
  /** `ProposalPort.isWaiting` of package 1: an end still waiting for its own verdict. */
  isWaiting(ref: string): boolean;
  gate: QualityGatePort;
}

interface Held {
  link_id: string;
  held_at: string;
  clock_from: string;
  from_ref: string;
  to_ref: string;
  type: string;
}

const HOUR_MS = 3_600_000;

/** A hold still open on an open link nobody reviewed and the policy did not adopt (`h` the hold, `l` the link). */
const STILL_HELD = `h.settled_at IS NULL AND l.valid_to IS NULL
  AND NOT EXISTS (SELECT 1 FROM review r WHERE r.target = 'link/' || l.id)
  AND NOT EXISTS (SELECT 1 FROM structure_adoption a WHERE a.target = 'link/' || l.id)`;

function heldLink(db: Db, linkId: string): Held | undefined {
  return db
    .prepare(`SELECT h.link_id, h.held_at, h.clock_from, l.from_ref, l.to_ref, l.type FROM relation_hold h JOIN link l ON l.id = h.link_id WHERE h.link_id = ? AND ${STILL_HELD}`)
    .get(linkId) as Held | undefined;
}

/** An end still waiting for its own verdict (`ProposalPort.isWaiting`). */
function endWaits(deps: Pick<RelationDeps, "isWaiting">, held: Pick<Held, "from_ref" | "to_ref">): boolean {
  return [held.from_ref, held.to_ref].some((ref) => parseEndpoint(ref)?.kind === "rule" && deps.isWaiting(ref));
}

/** The real `LinkSettlePort`. */
export class RelationSettler implements LinkSettlePort {
  constructor(private readonly deps: RelationDeps) {}

  private context(scope: string): PolicyContext {
    return { approval: this.deps.approval, scope, now: this.deps.now(), zone: this.deps.zone, log: this.deps.log };
  }

  private finish(db: Db, linkId: string, outcome: "adopted" | "person"): void {
    db.prepare("UPDATE relation_hold SET settled_at = ?, outcome = ? WHERE link_id = ?").run(this.deps.now().toISOString(), outcome, linkId);
  }

  private person(db: Db, held: Held, classification: StructureClassification, reason: StructureReason, scope: string): LinkSettleResult {
    referToPerson(db, linkRef(held.link_id), classification, reason, this.context(scope));
    this.finish(db, held.link_id, "person");
    return { outcome: "person", exception: reason };
  }

  settle(scope: string, linkId: string, verdict: RelationVerdict, waitedHours: number): Promise<LinkSettleResult> {
    if (scopeOfLinkId(linkId) !== scope) return Promise.resolve({ outcome: "refused", code: "not-waiting" });
    const db = this.deps.open(scope);
    return Promise.resolve(
      db.transaction((): LinkSettleResult => {
        const held = heldLink(db, linkId);
        if (held === undefined) return { outcome: "refused", code: "not-waiting" };
        // An end still waiting starts the clock anew: only its own `settle` lets the link's wait begin.
        if (endWaits(this.deps, held)) {
          db.prepare("UPDATE relation_hold SET clock_from = ? WHERE link_id = ?").run(this.deps.now().toISOString(), linkId);
          return { outcome: "waiting" };
        }
        const now = reclassify(db, linkRef(linkId), this.deps.approval?.subtree_max_nodes ?? DEFAULT_SUBTREE_MAX_NODES);
        const redacted = [held.from_ref, held.to_ref].some((ref) => tombstoneOf(db, ref) !== undefined);
        // Ends no longer confirmed or a check that fails now: a person, whatever the verdict says.
        if (now === null || redacted || now.exceptions.length > 0) return this.person(db, held, now ?? { exceptions: [], detector: [] }, RELATION_EXCEPTION, scope);
        if (effectivePolicy({ approval: this.deps.approval }, scope).mode === "manual") return this.person(db, held, now, "mode", scope);
        if (this.deps.gate.adoptionPaused(scope)) return this.person(db, held, now, "quality-gate", scope);
        const effect = linkRelationEffect(verdict, waitedHours);
        if (effect === "wait") return { outcome: "waiting" };
        if (effect === "person") return this.person(db, held, now, RELATION_EXCEPTION, scope);
        const outcome = settleStructure(db, linkRef(linkId), now, this.context(scope));
        if (outcome.adoption === "auto") {
          this.finish(db, linkId, "adopted");
          return { outcome: "adopted" };
        }
        // The day's limit queued it: the policy adopts it later on its own, as any queued item.
        this.finish(db, linkId, "person");
        return { outcome: "person", exception: outcome.reasons[0] ?? "review" };
      })(),
    );
  }
}

export interface Asked {
  link: string;
  result: LinkSettleResult;
}

function statementOf(db: Db, ref: string): string | null {
  const end = parseEndpoint(ref);
  if (end?.kind === "rule") {
    const row = db.prepare("SELECT statement FROM current_version WHERE rule_id = ?").get(end.id) as { statement: string } | undefined;
    return row?.statement ?? null;
  }
  if (end?.kind === "source") {
    const row = db.prepare("SELECT title FROM current_source WHERE id = ?").get(end.sourceId) as { title: string | null } | undefined;
    return row?.title ?? null;
  }
  return null;
}

/**
 * After the commit: every held link of the scope is judged and settled once, oldest first. A redacted end
 * or one without text is not sent anywhere: the link settles without a verdict and a person gets it.
 */
export async function askHeld(scope: string, deps: RelationDeps, judge: RelationJudgePort, settler: LinkSettlePort, limit = 50): Promise<Asked[]> {
  const db = deps.open(scope);
  closeOrphans(db, deps.now());
  const held = db
    .prepare(
      `SELECT h.link_id, h.held_at, h.clock_from, l.from_ref, l.to_ref, l.type FROM relation_hold h JOIN link l ON l.id = h.link_id
        WHERE ${STILL_HELD} ORDER BY h.held_at, h.link_id LIMIT ?`,
    )
    .all(limit) as Held[];
  const asked: Asked[] = [];
  for (const link of held) {
    // An end that waits for its own verdict: the link waits too, without asking the judge (docs/memory.md, "Edges").
    if (!isRelationJudged(link.type) || endWaits(deps, link)) {
      asked.push({ link: link.link_id, result: await settler.settle(scope, link.link_id, { relation: "not-judged", reason: "off" }, 0) });
      continue;
    }
    const waited = (deps.now().getTime() - Date.parse(link.clock_from)) / HOUR_MS;
    const from = tombstoneOf(db, link.from_ref) === undefined ? statementOf(db, link.from_ref) : null;
    const to = tombstoneOf(db, link.to_ref) === undefined ? statementOf(db, link.to_ref) : null;
    // Both texts are read now and sent after the port's waits for a place and a retry: an erasure of either end committed
    // meanwhile stops them there (D472). A rule end sends its statement, a source end its title; each is its own target.
    const stillSendable = (): boolean => targetsSendable(db, [link.from_ref, link.to_ref]);
    const request: RelationRequest | null =
      from === null || to === null
        ? null
        : { scope, link_type: link.type, from: { ref: link.from_ref, statement: from }, to: { ref: link.to_ref, statement: to }, stillSendable };
    const verdict: RelationVerdict = request === null ? { relation: "not-judged", reason: "off" } : await judge.judge(request);
    asked.push({ link: link.link_id, result: await settler.settle(scope, link.link_id, verdict, waited) });
  }
  return asked;
}

/** A hold whose link a person decided, the policy adopted or someone ended meanwhile: nothing is left to judge. */
function closeOrphans(db: Db, now: Date): void {
  db.prepare(
    `UPDATE relation_hold SET settled_at = ?, outcome = 'person'
      WHERE link_id IN (SELECT h.link_id FROM relation_hold h JOIN link l ON l.id = h.link_id WHERE h.settled_at IS NULL AND NOT (${STILL_HELD}))`,
  ).run(now.toISOString());
}
