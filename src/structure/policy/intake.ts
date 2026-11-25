import { DEFAULT_SUBTREE_MAX_NODES, effectivePolicy, type ApprovalConfig } from "../../config/approval.js";
import { answerError } from "../../db/connection.js";
import type { GraphWriteDeps } from "../../graph/deps.js";
import {
  createEntity,
  moveEntity,
  planMove,
  updateEntity,
  type CreateInput,
  type CreateResult,
  type MoveInput,
  type MoveResult,
  type UpdateInput,
  type UpdateResult,
} from "../../graph/entities.js";
import { entityRef, linkRef } from "../../graph/ids.js";
import { proposeLink, type LinkIntake, type ProposeLinkInput, type ProposeLinkResult } from "../../graph/links.js";
import { aliasesOf, loadEntity, pathOf, toEntityOut, type EntityRow } from "../../graph/read.js";
import type { Logger } from "../../log.js";
import { holdForVerdict, settle, type PolicyContext, type StructureOutcome } from "./adopt.js";
import { classifyCreate, classifyLink, classifyMove, classifyUpdate, type StructureClassification } from "./classify.js";
import { holdLink, isRelationJudged } from "./relation.js";
import { holdMove, type MoveRequestOut } from "./requests.js";

/*
 * The structure intake (docs/structure-adoption.md §2): every structure write of an agent or feeder
 * passes here. MCP stays an intake: no tool input reaches the decision, only what was written does.
 */

export interface IntakeDeps {
  approval: ApprovalConfig | undefined;
  log: Logger;
}

function contextOf(deps: GraphWriteDeps, intake: IntakeDeps): PolicyContext {
  return { approval: intake.approval, scope: deps.scope, now: deps.now, zone: deps.zone, log: intake.log };
}

/** A failed classification adopts nothing (§3); the write itself stands, as it does in every mode, unless it lost its transaction (D482). */
function classified(deps: GraphWriteDeps, intake: IntakeDeps, run: () => StructureClassification): StructureClassification {
  return answerError<StructureClassification>(deps.db, run, (error) => {
    intake.log.error("structure-classify-error", { name: error instanceof Error ? error.name : "unknown" });
    return { exceptions: ["uncertain"], detector: [] };
  });
}

function current(deps: GraphWriteDeps, id: string): EntityRow {
  const row = loadEntity(deps.db, id);
  if (row === undefined) throw new Error(`entity ${id} vanished`);
  return row;
}

export type CreateAnswer = CreateResult & StructureOutcome;

export function intakeCreate(deps: GraphWriteDeps, input: CreateInput, intake: IntakeDeps, options: { twins?: boolean } = {}): CreateAnswer {
  return deps.db.transaction((): CreateAnswer => {
    const created = createEntity(deps, input, options);
    const row = current(deps, created.entity.id);
    const classification = classified(deps, intake, () =>
      classifyCreate(deps.db, {
        id: row.id,
        type: row.type,
        name: row.name,
        aliases: aliasesOf(row),
        parentId: row.parent_id,
        reason: input.reason ?? null,
        evidence: input.evidence ?? null,
        overridden: created.overridden.length > 0,
      }),
    );
    const outcome = settle(deps.db, entityRef(row.id, row.version), classification, contextOf(deps, intake));
    return { ...created, entity: toEntityOut(deps, current(deps, row.id)), ...outcome };
  })();
}

export type MoveAnswer = (MoveResult & { adoption?: StructureOutcome["adoption"]; reasons?: StructureOutcome["reasons"]; marking?: string | null }) & {
  approval_required?: boolean;
  request?: MoveRequestOut;
};

function held(deps: GraphWriteDeps, input: MoveInput, plan: ReturnType<typeof planMove>): MoveAnswer {
  const request = holdMove(deps, plan, input);
  return {
    path: plan.previousPath,
    next: request.status === "open" ? [] : [{ tool: "entity_path", why: "see where the entity is now" }],
    moved: false,
    approval_required: request.status === "open",
    request,
    adoption: "review",
    reasons: ["large-subtree"],
    marking: null,
    entity: toEntityOut(deps, plan.row),
    previous_path: plan.previousPath,
    subtree_size: plan.subtreeSize,
  };
}

/** A move of more than `subtree_max_nodes` entities is held for a person (§5), in every mode. */
export function intakeMove(deps: GraphWriteDeps, input: MoveInput, intake: IntakeDeps): MoveAnswer {
  return deps.db.transaction((): MoveAnswer => {
    const plan = planMove(deps, input);
    if (plan.noop) return moveEntity(deps, input);
    if (plan.subtreeSize > (intake.approval?.subtree_max_nodes ?? DEFAULT_SUBTREE_MAX_NODES)) return held(deps, input, plan);
    const moved = moveEntity(deps, input);
    const row = current(deps, input.id);
    const classification = classified(deps, intake, () =>
      classifyMove(deps.db, { row, version: row.version, fromParent: plan.row.parent_id, toParent: input.parent_id, reason: input.reason }),
    );
    const outcome = settle(deps.db, entityRef(row.id, row.version), classification, contextOf(deps, intake));
    return { ...moved, path: pathOf(deps.db, row.id), entity: toEntityOut(deps, current(deps, row.id)), ...outcome };
  })();
}

export type UpdateAnswer = UpdateResult & Partial<StructureOutcome>;

export function intakeUpdate(deps: GraphWriteDeps, input: UpdateInput, intake: IntakeDeps): UpdateAnswer {
  return deps.db.transaction((): UpdateAnswer => {
    const before = aliasesOf(current(deps, input.id));
    const updated = updateEntity(deps, input);
    if (!updated.updated) return updated;
    const row = current(deps, input.id);
    const { size } = deps.db.prepare("SELECT count(*) AS size FROM entity_closure WHERE ancestor_id = ?").get(row.id) as { size: number };
    const previous = deps.db.prepare("SELECT name FROM entity_version WHERE id = ? AND version = ?").get(row.id, row.version - 1) as { name: string };
    const classification = classified(deps, intake, () =>
      classifyUpdate(deps.db, {
        row,
        version: row.version,
        renamed: previous.name !== row.name,
        name: row.name,
        added: aliasesOf(row).filter((alias) => !before.includes(alias)),
        removed: before.filter((alias) => !aliasesOf(row).includes(alias)),
        reason: input.reason,
        overridden: updated.overridden.length > 0,
        subtreeSize: size,
        subtreeMaxNodes: intake.approval?.subtree_max_nodes ?? DEFAULT_SUBTREE_MAX_NODES,
      }),
    );
    const outcome = settle(deps.db, entityRef(row.id, row.version), classification, contextOf(deps, intake));
    return { ...updated, entity: toEntityOut(deps, current(deps, row.id)), ...outcome };
  })();
}

export type LinkAnswer = ProposeLinkResult & Partial<StructureOutcome>;

export function intakeLink(deps: GraphWriteDeps, input: ProposeLinkInput, intake: IntakeDeps): LinkAnswer {
  return fileLink(deps, input, intake);
}

/**
 * A link the proposal of an entry names (D416): it has no confidence, so null is set here and is no parameter of any
 * surface. Only the memory runtime imports it (AT2g).
 */
export function intakeProposalLink(deps: GraphWriteDeps, input: Omit<ProposeLinkInput, "confidence">, intake: IntakeDeps): LinkAnswer {
  return fileLink(deps, { ...input, confidence: null }, intake);
}

function fileLink(deps: GraphWriteDeps, input: LinkIntake, intake: IntakeDeps): LinkAnswer {
  return deps.db.transaction((): LinkAnswer => {
    const proposed = proposeLink(deps, input);
    if (!proposed.created || proposed.link.id === null) return proposed;
    const classification = classified(deps, intake, () =>
      classifyLink(deps.db, { from: input.from_ref, to: input.to_ref, type: input.type, confidence: input.confidence, reason: input.reason, evidence: input.evidence ?? null }),
    );
    const context = contextOf(deps, intake);
    // A judged link that passes every check waits for its verdict; everything else is decided as before.
    if (isRelationJudged(input.type) && classification.exceptions.length === 0 && effectivePolicy({ approval: intake.approval }, deps.scope).mode !== "manual") {
      holdLink(deps.db, proposed.link.id, deps.now);
      return { ...proposed, ...holdForVerdict(deps.db, linkRef(proposed.link.id), classification, context) };
    }
    const outcome = settle(deps.db, linkRef(proposed.link.id), classification, context);
    if (outcome.adoption !== "auto") return { ...proposed, ...outcome };
    const link = { ...proposed.link, status: "confirmed" as const, auto_adopted_at: deps.now.toISOString() };
    return { path: proposed.path, next: proposed.next, created: true, link, counts_in_bundles: true, ...outcome };
  })();
}
