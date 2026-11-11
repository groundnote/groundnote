import { z } from "zod";
import { ENTITY_ID, LINK_ID, parseEntityRef, scopeOfEntityId } from "../graph/ids.js";

/** Errors of the structure review path (docs/graph.md §8 and §12); `current` names what is current now. */
export type StructureErrorCode =
  | "validation-failed"
  | "reason-missing"
  | "not-found"
  | "version-outdated"
  | "already-decided"
  | "parent-unconfirmed"
  | "end-unconfirmed"
  | "has-children"
  | "cycle"
  | "depth-limit"
  | "parent-archived"
  | "duplicate-candidate"
  | "redacted"
  | "entity-pending"
  | "name-unconfirmed";

export interface StructureError {
  status: 400 | 404 | 409 | 422;
  code: StructureErrorCode;
  remedy: string;
  current?: string;
  message?: string;
  issues?: readonly unknown[];
}

const STATUS: Readonly<Record<StructureErrorCode, StructureError["status"]>> = {
  "validation-failed": 400,
  "reason-missing": 400,
  "depth-limit": 400,
  "not-found": 404,
  "version-outdated": 409,
  "already-decided": 409,
  "parent-unconfirmed": 409,
  "end-unconfirmed": 409,
  "has-children": 409,
  cycle: 409,
  "parent-archived": 422,
  "duplicate-candidate": 409,
  redacted: 409,
  "entity-pending": 409,
  "name-unconfirmed": 409,
};

export const STRUCTURE_REMEDY = {
  "validation-failed": "Correct the input as described in message and send it again.",
  "reason-missing": "Give a reason in one sentence: why this is undone.",
  "not-found": "Reload the structure page; the entity or link is not in this scope.",
  "version-outdated": "The entity changed while the form was open. Reload the page and decide on the current version.",
  "already-decided": "This change was already decided. Nothing was changed now.",
  "parent-unconfirmed": "Confirm the parent first.",
  "end-unconfirmed": "Decide the entity or rule at the end of the link first (see current): confirming it releases the link, rejecting it drops the link.",
  "has-children": "Move or archive the children first, or archive with cascade.",
  cycle: "The old parent now lies inside the subtree of this entity. Move it out first, then revert.",
  "depth-limit": "Restoring the old place would make the tree too deep. Move part of the subtree higher first.",
  "parent-archived": "Pick an active parent; archived entities take no new children.",
  "duplicate-candidate":
    "An entity of the same type and name now lives at the old place (see current). Rename, move or archive one of them first, then revert.",
  redacted: "This entity was deleted for good; nothing can change it any more.",
  "entity-pending": "This entity has changes waiting for your decision. Decide them first, then apply the move.",
  "name-unconfirmed": "Confirm the entity on its own first.",
} as const satisfies Readonly<Record<StructureErrorCode, string>>;

export function structureError(code: StructureErrorCode, extra: Pick<StructureError, "current" | "message" | "issues"> = {}): StructureError {
  return { status: STATUS[code], code, remedy: STRUCTURE_REMEDY[code], ...extra };
}

const Reason = z.string().min(1).max(1000);
const EntityTarget = z.string().refine((ref) => {
  const version = parseEntityRef(ref)?.version;
  return version !== null && version !== undefined;
}, "entity ref with @<version>");
const LinkTarget = z.string().regex(/^link\/[a-z][a-z0-9-]{1,39}-l\d{4,}$/);

/** `ReviewRequest` (§10). */
export const ReviewRequest = z
  .object({
    target: z.union([EntityTarget, LinkTarget]),
    verdict: z.enum(["confirm", "reject", "revert"]),
    reason: Reason.optional(),
  })
  .strict();
export type ReviewRequest = z.infer<typeof ReviewRequest>;

/** Body of `POST /v1/entities/:id/archive` (§10, D61). */
export const ArchiveRequest = z
  .object({
    version: z.number().int().positive(),
    reason: Reason,
    cascade: z.boolean().default(false),
  })
  .strict();
export type ArchiveRequest = z.infer<typeof ArchiveRequest>;

export type Parsed<T> = { ok: true; request: T } | { ok: false; error: StructureError };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function blank(value: unknown): boolean {
  return typeof value !== "string" || value.trim().length === 0;
}

/** `reason-missing` before the schema, as for rule decisions; then the verdict must fit the target. */
export function parseReview(body: unknown): Parsed<ReviewRequest> {
  if (isRecord(body) && (body.verdict === "reject" || body.verdict === "revert") && blank(body.reason)) {
    return { ok: false, error: structureError("reason-missing") };
  }
  const parsed = ReviewRequest.safeParse(body);
  if (!parsed.success) return { ok: false, error: structureError("validation-failed", { issues: parsed.error.issues }) };
  const onLink = parsed.data.target.startsWith("link/");
  if (onLink && parsed.data.verdict === "revert") {
    return { ok: false, error: structureError("validation-failed", { message: "a link is confirmed or rejected, not reverted" }) };
  }
  if (!onLink && parsed.data.verdict === "reject") {
    return { ok: false, error: structureError("validation-failed", { message: "an entity change is confirmed or reverted, not rejected" }) };
  }
  return { ok: true, request: parsed.data };
}

export function parseArchive(body: unknown): Parsed<ArchiveRequest> {
  if (isRecord(body) && blank(body.reason)) return { ok: false, error: structureError("reason-missing") };
  const parsed = ArchiveRequest.safeParse(body);
  if (!parsed.success) return { ok: false, error: structureError("validation-failed", { issues: parsed.error.issues }) };
  return { ok: true, request: parsed.data };
}

/** The entity or link id a review target names. */
export type Target = { kind: "entity"; scope: string; id: string; version: number } | { kind: "link"; scope: string; id: string };

/** The entity or link a review target names, with its scope. */
export function targetOf(target: string): Target | null {
  if (target.startsWith("link/")) {
    const id = target.slice("link/".length);
    const scope = /^(.+)-l\d{4,}$/.exec(id)?.[1];
    return LINK_ID.test(id) && scope !== undefined ? { kind: "link", scope, id } : null;
  }
  const ref = parseEntityRef(target);
  if (ref === null) return null;
  const scope = scopeOfEntityId(ref.id);
  if (ref.version === null || scope === null || !ENTITY_ID.test(ref.id)) return null;
  return { kind: "entity", scope, id: ref.id, version: ref.version };
}
