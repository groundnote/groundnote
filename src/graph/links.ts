import type { Db } from "../db/connection.js";
import { holdsNul } from "../domain/nul.js";
import { dayInZone } from "../domain/time.js";
import { markOf, nextSeq } from "../domain/redacted.js";
import type { RedactedMark } from "../domain/schemas.js";
import { EXCERPT_CHARS } from "../search/excerpt.js";
import { hasUnusualCharacter } from "../text/skeleton.js";
import { assertInScope, validationError, type GraphDeps, type GraphWriteDeps } from "./deps.js";
import { GraphError, REMEDY, type Next, type PathStep } from "./errors.js";
import { linkId, linkRef, parseEndpoint, type Endpoint } from "./ids.js";
import { MEMORY_LINK_ENDS, type MemoryLinkType } from "../contracts/kinds.js";
import { PROPOSABLE_TYPES, type COMPUTED_TYPES, type LinkType, type ProposableType } from "./link-types.js";
import { mergedInto } from "./merge.js";
import { normalize } from "./normalize.js";
import { aliasesOf, loadEntity, pathNames, pathOf, refuseRedacted, requireEntity, type Guidance } from "./read.js";
import { findCandidates } from "./resolve.js";

export const LINK_PAGE = 50;

export interface LinkOut {
  id: string | null;
  from_ref: string;
  to_ref: string;
  type: LinkType;
  origin: "deterministic" | "proposed" | "human";
  confidence: number | null;
  status: "confirmed" | "proposed" | "rejected";
  reason: string | null;
  evidence: string | null;
  valid_from: string;
  valid_to: string | null;
  created_at: string | null;
  /** The policy adopted it and no person reviewed it (docs/structure-adoption.md §7). */
  auto_adopted_at: string | null;
}

/** A redacted link keeps type and ends; reason and evidence are omitted (docs/redaction.md 5.6). */
export interface RedactedLinkOut extends Omit<LinkOut, "reason" | "evidence"> {
  reason?: undefined;
  evidence?: undefined;
  redacted: RedactedMark;
}

function shownLink(deps: GraphDeps, link: LinkOut): LinkOut | RedactedLinkOut {
  const redacted = link.id === null ? undefined : markOf(deps.db, linkRef(link.id));
  if (redacted === undefined) return link;
  return {
    id: link.id,
    from_ref: link.from_ref,
    to_ref: link.to_ref,
    type: link.type,
    origin: link.origin,
    confidence: link.confidence,
    status: link.status,
    valid_from: link.valid_from,
    valid_to: link.valid_to,
    created_at: link.created_at,
    auto_adopted_at: link.auto_adopted_at,
    redacted,
  };
}

interface LinkRow {
  id: string;
  from_ref: string;
  to_ref: string;
  type: LinkType;
  origin: LinkOut["origin"];
  confidence: number | null;
  reason: string | null;
  evidence: string | null;
  valid_from: string;
  valid_to: string | null;
  created_at: string;
  verdict: "confirm" | "reject" | null;
  adopted_at: string | null;
}

const LINK_SELECT = `SELECT l.id, l.from_ref, l.to_ref, l.type, l.origin, l.confidence, l.reason, l.evidence,
  l.valid_from, l.valid_to, l.created_at,
  (SELECT r.verdict FROM review r WHERE r.target = 'link/' || l.id) AS verdict,
  (SELECT s.decided_at FROM structure_adoption s WHERE s.target = 'link/' || l.id) AS adopted_at FROM link l`;

function toLinkOut(row: LinkRow): LinkOut {
  const status =
    row.origin !== "proposed" || row.verdict === "confirm" ? "confirmed" : row.verdict === "reject" ? "rejected" : row.adopted_at !== null ? "confirmed" : "proposed";
  return {
    id: row.id,
    from_ref: row.from_ref,
    to_ref: row.to_ref,
    type: row.type,
    origin: row.origin,
    confidence: row.confidence,
    status,
    reason: row.reason,
    evidence: row.evidence,
    valid_from: row.valid_from,
    valid_to: row.valid_to,
    created_at: row.created_at,
    auto_adopted_at: row.verdict === null ? row.adopted_at : null,
  };
}

/** G5: computed, deterministic and human links always; proposed only when confirmed or above the minimum. */
export function countsInBundles(link: LinkOut, minConfidence: number | null): boolean {
  if (link.status === "rejected") return false;
  if (link.status === "confirmed") return true;
  return minConfidence !== null && link.confidence !== null && link.confidence >= minConfidence;
}

function unknown(deps: GraphDeps, ref: string): GraphError {
  return new GraphError({
    error: "reference-unknown",
    remedy: REMEDY.referenceUnknown(ref, deps.scope),
    next: [{ tool: "entity_resolve", why: "find the entity" }],
  });
}

function ruleStatus(deps: GraphDeps, id: string): string | undefined {
  const row = deps.db.prepare("SELECT status FROM current_version WHERE rule_id = ?").get(id) as
    | { status: string }
    | undefined;
  return row?.status;
}

/**
 * The endpoint exists in this scope: unknown → `reference-unknown`, a rejected rule → `not-found`
 * (invariant 8), an archived entity → `reference-unknown` naming it archived, another scope → §8.
 */
export function endpointExists(deps: GraphDeps, endpoint: Endpoint): void {
  const db = deps.db;
  switch (endpoint.kind) {
    case "rule": {
      assertInScope(deps, endpoint.scope);
      const status = ruleStatus(deps, endpoint.id);
      if (status === undefined) throw unknown(deps, endpoint.ref);
      if (status === "rejected") throw new GraphError({ error: "not-found", remedy: REMEDY.notFound, next: [] });
      return;
    }
    case "entity": {
      assertInScope(deps, endpoint.scope);
      const row = loadEntity(db, endpoint.id);
      if (row === undefined) throw unknown(deps, endpoint.ref);
      if (row.status === "archived") {
        throw new GraphError({ error: "reference-unknown", remedy: REMEDY.archived(endpoint.ref, deps.scope), next: [] });
      }
      return;
    }
    case "source": {
      if (db.prepare("SELECT 1 AS hit FROM source WHERE id = ?").get(endpoint.sourceId) === undefined) {
        throw unknown(deps, endpoint.ref);
      }
      return;
    }
    case "attachment": {
      const hit = db
        .prepare("SELECT 1 AS hit FROM source_attachment WHERE source_id = ? AND n = ?")
        .get(endpoint.sourceId, endpoint.n);
      if (hit === undefined) throw unknown(deps, endpoint.ref);
      return;
    }
  }
}

function parse(ref: string): Endpoint {
  const endpoint = parseEndpoint(ref);
  if (endpoint === null) throw validationError(`${ref} is no rule, source, attachment or entity ref`);
  return endpoint;
}

function entityPathOf(deps: GraphDeps, ...endpoints: Endpoint[]): PathStep[] {
  const entity = endpoints.find((e) => e.kind === "entity");
  return entity === undefined ? [] : pathOf(deps.db, entity.id);
}

export interface ProposeLinkInput {
  from_ref: string;
  to_ref: string;
  type: ProposableType;
  confidence: number;
  reason: string;
  evidence?: string | undefined;
}

/** What the structure intake files: a link that follows a proposal has no confidence of its own (D416), never a surface's input. */
export type LinkIntake = Omit<ProposeLinkInput, "confidence"> & { confidence: number | null };

/** Whether the link counts in bundles; when it does not, the threshold in force says what would make it count. */
export type BundleStanding = { counts_in_bundles: true } | { counts_in_bundles: false; proposed_min_confidence: number | null };

export type ProposeLinkResult = Guidance & { created: boolean; link: LinkOut } & BundleStanding;

function bundleStanding(link: LinkOut, minimum: number | null): BundleStanding {
  return countsInBundles(link, minimum) ? { counts_in_bundles: true } : { counts_in_bundles: false, proposed_min_confidence: minimum };
}

function openLink(deps: GraphDeps, from: string, type: string, to: string): LinkOut | undefined {
  const row = deps.db
    .prepare(`${LINK_SELECT} WHERE l.from_ref = ? AND l.type = ? AND l.to_ref = ? AND l.valid_to IS NULL`)
    .get(from, type, to) as LinkRow | undefined;
  return row === undefined ? undefined : toLinkOut(row);
}

/** Two entities can be one only if they are of one type (§15.4a); other ends keep their rules. */
function checkSameAs(deps: GraphDeps, type: ProposableType, from: Endpoint, to: Endpoint): void {
  if (type !== "same_as" || (from.kind !== "entity" && to.kind !== "entity")) return;
  if (from.kind !== "entity" || to.kind !== "entity") throw validationError("same_as joins two entities or two attachments, not one of each");
  if (loadEntity(deps.db, from.id)?.type !== loadEntity(deps.db, to.id)?.type) throw validationError("same_as joins two entities of one type");
  // One of the two stays; both directions at once would leave no survivor.
  const opposite = openLink(deps, to.ref, "same_as", from.ref);
  if (opposite !== undefined && opposite.status !== "rejected") throw validationError("the opposite same_as is already proposed");
}

/**
 * The kinds each memory link joins (docs/memory.md, "Edges"): `MEMORY_LINK_ENDS` names the ref kinds, the
 * addendum the entry kinds. A kind the store does not have yet simply never matches, so such a link waits
 * for the kinds of package 1 instead of joining two rules it was not meant for.
 */
const ENTRY_KIND_ENDS: Readonly<Partial<Record<MemoryLinkType, { from?: readonly string[]; to?: readonly string[] }>>> = {
  answers: { to: ["question"] },
  motivated_by: { from: ["resolution"], to: ["fact", "event", "question"] },
  fulfils: { from: ["event"], to: ["commitment"] },
};

function entryKind(deps: GraphDeps, end: Endpoint): string | null {
  if (end.kind !== "rule") return null;
  const row = deps.db.prepare("SELECT kind FROM current_version WHERE rule_id = ?").get(end.id) as { kind: string } | undefined;
  return row?.kind ?? null;
}

/** Refuses a memory link between ends its type does not join; other types keep their rules. */
function checkMemoryEnds(deps: GraphDeps, type: string, from: Endpoint, to: Endpoint): void {
  if (!Object.hasOwn(MEMORY_LINK_ENDS, type)) return;
  const linkType = type as MemoryLinkType;
  const ends: { from: readonly string[]; to: readonly string[] } = MEMORY_LINK_ENDS[linkType];
  if (!ends.from.includes(from.kind) || !ends.to.includes(to.kind)) {
    throw validationError(`${type} joins ${ends.from.join(" or ")} to ${ends.to.join(" or ")}`);
  }
  const kinds = ENTRY_KIND_ENDS[linkType];
  const fromKind = entryKind(deps, from);
  const toKind = entryKind(deps, to);
  if (linkType === "corroborates" && fromKind !== toKind) throw validationError("corroborates joins two entries of one kind");
  if (kinds?.from !== undefined && fromKind !== null && !kinds.from.includes(fromKind)) throw validationError(`${type} starts at ${kinds.from.join(" or ")}`);
  if (kinds?.to !== undefined && (toKind === null || !kinds.to.includes(toKind))) throw validationError(`${type} ends at ${kinds.to.join(" or ")}`);
}

/** `link_propose` (§4): both ends in this scope, idempotent per open (from, type, to). */
export function proposeLink(deps: GraphWriteDeps, input: LinkIntake): ProposeLinkResult {
  if (holdsNul(input)) throw validationError("text must not contain a NUL character");
  if (!(PROPOSABLE_TYPES as readonly string[]).includes(input.type)) {
    throw validationError(`type must be one of ${PROPOSABLE_TYPES.join(", ")}`);
  }
  if (input.from_ref === input.to_ref) throw validationError("from_ref and to_ref must differ");
  if (input.reason.trim() === "") throw new GraphError({ error: "reason-missing", remedy: REMEDY.reasonMissing, next: [] });
  const from = parse(input.from_ref);
  const to = parse(input.to_ref);
  endpointExists(deps, from);
  endpointExists(deps, to);
  for (const end of [from, to]) refuseRedacted(deps, end.kind === "attachment" ? `source/${end.sourceId}` : end.ref);
  checkSameAs(deps, input.type, from, to);
  checkMemoryEnds(deps, input.type, from, to);
  // Without `read`, an answer names nothing that was already there (D133).
  const path = deps.actor.canRead ? entityPathOf(deps, to, from) : [];
  const minimum = deps.graph.proposed_min_confidence;
  const next: Next[] = [{ tool: "link_list", why: "see what else is filed there" }];
  const existing = openLink(deps, input.from_ref, input.type, input.to_ref);
  if (existing !== undefined) {
    if (existing.id !== null) refuseRedacted(deps, `link/${existing.id}`);
    const link = deps.actor.canRead ? existing : { ...existing, reason: "", evidence: null };
    return { path, next, created: false, link, ...bundleStanding(existing, minimum) };
  }
  const db = deps.db;
  const id = db.transaction(() => {
    const seq = nextSeq(db, "link");
    const newId = linkId(deps.scope, seq);
    const at = deps.now.toISOString();
    db.prepare(
      `INSERT INTO link (seq, id, from_ref, to_ref, type, origin, confidence, reason, evidence, valid_from,
         valid_to, created_at, created_by, follows_proposal)
       VALUES (@seq, @id, @from, @to, @type, 'proposed', @confidence, @reason, @evidence, @at, NULL, @at, @by, @follows)`,
    ).run({
      seq,
      id: newId,
      from: input.from_ref,
      to: input.to_ref,
      type: input.type,
      confidence: input.confidence,
      // Only `intakeProposalLink` sets null; the CHECK of migration 0038 holds null and the marker together.
      follows: input.confidence === null ? 1 : 0,
      reason: input.reason.trim(),
      evidence: input.evidence ?? null,
      at,
      by: deps.actor.grantId,
    });
    return newId;
  })();
  const link = openLink(deps, input.from_ref, input.type, input.to_ref);
  if (link?.id !== id) throw new Error(`link ${id} vanished after its insert`);
  return { path, next, created: true, link, ...bundleStanding(link, minimum) };
}

/**
 * Code-written `same_as` (§4): a new attachment whose `external` (`paperless:<n>`) equals an earlier
 * attachment's in the scope links to the earliest one. Returns the link id, or null when none applies.
 * Runs inside the caller's transaction that stored the attachment.
 */
export function linkSameExternal(deps: Pick<GraphDeps, "db" | "scope" | "now">, sourceId: string, n: number): string | null {
  const db = deps.db;
  const own = db.prepare("SELECT external FROM source_attachment WHERE source_id = ? AND n = ?").get(sourceId, n) as
    | { external: string | null }
    | undefined;
  const external = own?.external ?? null;
  if (external?.startsWith("paperless:") !== true) return null;
  const earliest = db
    .prepare(
      `SELECT a.source_id, a.n FROM source_attachment a JOIN source s ON s.id = a.source_id
        WHERE a.external = ? AND NOT (a.source_id = ? AND a.n = ?)
        ORDER BY s.fetched_at, a.source_id, a.n LIMIT 1`,
    )
    .get(external, sourceId, n) as { source_id: string; n: number } | undefined;
  if (earliest === undefined) return null;
  const from = `attachment/${sourceId}#${String(n)}`;
  const to = `attachment/${earliest.source_id}#${String(earliest.n)}`;
  const open = db
    .prepare("SELECT id FROM link WHERE from_ref = ? AND type = 'same_as' AND to_ref = ? AND valid_to IS NULL")
    .get(from, to) as { id: string } | undefined;
  if (open !== undefined) return open.id;
  const seq = nextSeq(db, "link");
  const id = linkId(deps.scope, seq);
  const at = deps.now.toISOString();
  db.prepare(
    `INSERT INTO link (seq, id, from_ref, to_ref, type, origin, confidence, reason, evidence, valid_from,
       valid_to, created_at, created_by, follows_proposal)
     VALUES (?, ?, ?, ?, 'same_as', 'deterministic', NULL, NULL, ?, ?, NULL, ?, 'code', 0)`,
  ).run(seq, id, from, to, external, at, at);
  return id;
}

/**
 * Code-written `corroborates` (architecture.md §17.4, V8): a later source repeats the statement of `ruleId` with the same
 * `statementKey`, so the source corroborates it. Origin `deterministic`, because the key is exact and a person would only
 * repeat it. No evidence text: the quote stays in its source (the column holds less than a quote may). Idempotent per
 * open (source, rule). Runs inside the caller's transaction that matched the statement.
 */
export function linkCorroboration(deps: Pick<GraphDeps, "db" | "scope" | "now">, sourceId: string, ruleId: string): string {
  const db = deps.db;
  const from = `source/${sourceId}`;
  const to = `rule/${ruleId}`;
  const open = db.prepare("SELECT id FROM link WHERE from_ref = ? AND type = 'corroborates' AND to_ref = ? AND valid_to IS NULL").get(from, to) as { id: string } | undefined;
  if (open !== undefined) return open.id;
  const seq = nextSeq(db, "link");
  const id = linkId(deps.scope, seq);
  const at = deps.now.toISOString();
  db.prepare(
    `INSERT INTO link (seq, id, from_ref, to_ref, type, origin, confidence, reason, evidence, valid_from,
       valid_to, created_at, created_by, follows_proposal)
     VALUES (?, ?, ?, ?, 'corroborates', 'deterministic', NULL, NULL, NULL, ?, NULL, ?, 'code', 0)`,
  ).run(seq, id, from, to, at, at);
  return id;
}

export interface RelinkedLink {
  entity: string;
  action: "closed" | "opened" | "unresolved";
}

const ENTITY_PREFIX = "entity/";

function namesPerson(db: GraphDeps["db"], entityId: string, name: string): boolean {
  const entity = loadEntity(db, entityId);
  if (entity?.type !== "person") return false;
  return [entity.name, ...aliasesOf(entity)].some((n) => normalize(n) === name);
}

interface SpeakerLink {
  id: string;
  to_ref: string;
  type: string;
  origin: LinkOut["origin"];
  confidence: number | null;
  follows_proposal: 0 | 1;
  verdict: "confirm" | "reject" | null;
}

/** What the new link inherits: a person's standing never improves on the way (invariant 10). */
type Standing =
  | { origin: "deterministic"; confidence: null; follows: 0; createdBy: "code" }
  | { origin: "proposed"; confidence: number; follows: 0; createdBy: string }
  | { origin: "proposed"; confidence: null; follows: 1; createdBy: string };

/**
 * A look-alike match carries no standing of its own: below any bundle minimum and the policy's
 * adoption threshold, so it waits for a person whatever the closed link had.
 */
export const LOOKALIKE_CONFIDENCE = 0.3;

function standingAfter(link: SpeakerLink, actor: string, lookalike: boolean): Standing {
  // A link that follows a proposal keeps its marker and no number, look-alike or not: its judge or a person decides (D416).
  if (link.follows_proposal === 1 && link.verdict === null) return { origin: "proposed", confidence: null, follows: 1, createdBy: actor };
  if (lookalike) return { origin: "proposed", confidence: Math.min(link.confidence ?? LOOKALIKE_CONFIDENCE, LOOKALIKE_CONFIDENCE), follows: 0, createdBy: actor };
  if (link.origin === "proposed" && link.verdict === null && link.confidence !== null) return { origin: "proposed", confidence: link.confidence, follows: 0, createdBy: actor };
  return { origin: "deterministic", confidence: null, follows: 0, createdBy: "code" };
}

function insertSpeakerLink(deps: Pick<GraphDeps, "db" | "scope" | "now">, link: { from: string; type: string; to: string; evidence: string }, standing: Standing): void {
  const { seq } = deps.db.prepare("SELECT coalesce(max(seq), 0) + 1 AS seq FROM link").get() as { seq: number };
  const at = deps.now.toISOString();
  deps.db
    .prepare(
      `INSERT INTO link (seq, id, from_ref, to_ref, type, origin, confidence, reason, evidence, valid_from,
         valid_to, created_at, created_by, follows_proposal)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'source-refresh:speaker', ?, ?, NULL, ?, ?, ?)`,
    )
    .run(seq, linkId(deps.scope, seq), link.from, link.to, link.type, standing.origin, standing.confidence, link.evidence, at, at, standing.createdBy, standing.follows);
}

/**
 * A rule's person links follow a corrected speaker (docs/feeders.md §13.5): open links to the person
 * named `from` end, and each gets a new link of its type when `to` names exactly one person by name
 * or alias. A link a person rejected stays as it is, and a link no person judged yet stays proposed,
 * so only a person raises a link's standing. The skeleton folds look-alikes (`Асmе` is `Acme`), so a
 * match where either name holds a character not known to read as Latin stays proposed below every
 * threshold: a person looks. No entity is created and nothing is fuzzy; `unresolved`
 * entries name the closed link's entity, and the caller records them. `actor` is who asks for a
 * replacement that stays proposed.
 */
export function relinkSpeaker(
  deps: Pick<GraphDeps, "db" | "scope" | "now">,
  input: { ruleId: string; from: string | null; to: string | null; evidence: string; actor: string },
): RelinkedLink[] {
  if (input.from === null) return [];
  const { db } = deps;
  const ruleEnd = `rule/${input.ruleId}`;
  const named = normalize(input.from);
  const closing = (
    db
      .prepare(
        `SELECT l.id, l.to_ref, l.type, l.origin, l.confidence, l.follows_proposal, (SELECT r.verdict FROM review r WHERE r.target = 'link/' || l.id) AS verdict
           FROM link l WHERE l.from_ref = ? AND l.valid_to IS NULL
           AND l.type IN ('concerns', 'belongs_to', 'mentions') AND l.to_ref GLOB 'entity/*' ORDER BY l.seq`,
      )
      .all(ruleEnd) as SpeakerLink[]
  ).filter((link) => link.verdict !== "reject" && namesPerson(db, link.to_ref.slice(ENTITY_PREFIX.length), named));

  const close = db.prepare("UPDATE link SET valid_to = ? WHERE id = ?");
  const relinked: RelinkedLink[] = [];
  for (const link of closing) {
    close.run(deps.now.toISOString(), link.id);
    relinked.push({ entity: link.to_ref.slice(ENTITY_PREFIX.length), action: "closed" });
  }
  if (input.to === null) return relinked;
  const hits = findCandidates(db, normalize(input.to), { type: "person" }).filter((c) => c.match === "exact" || c.match === "alias");
  const open = db.prepare("SELECT 1 AS hit FROM link WHERE from_ref = ? AND type = ? AND to_ref = ? AND valid_to IS NULL");
  for (const link of closing) {
    const [hit] = hits;
    if (hit === undefined || hits.length > 1) {
      relinked.push({ entity: link.to_ref.slice(ENTITY_PREFIX.length), action: "unresolved" });
      continue;
    }
    const to = `${ENTITY_PREFIX}${hit.id}`;
    if (open.get(ruleEnd, link.type, to) !== undefined) continue;
    const lookalike = [input.to, hit.name, ...hit.aliases].some((name) => hasUnusualCharacter(name));
    insertSpeakerLink(deps, { from: ruleEnd, type: link.type, to, evidence: input.evidence }, standingAfter(link, input.actor, lookalike));
    relinked.push({ entity: hit.id, action: "opened" });
  }
  return relinked;
}

function computed(
  from: string,
  to: string,
  type: (typeof COMPUTED_TYPES)[number],
  validFrom: string,
): LinkOut {
  return {
    id: null,
    from_ref: from,
    to_ref: to,
    type,
    origin: "deterministic",
    confidence: null,
    status: "confirmed",
    reason: null,
    evidence: null,
    valid_from: validFrom,
    valid_to: null,
    created_at: null,
    auto_adopted_at: null,
  };
}

interface SourceRow {
  id: string;
  kind: "jamie" | "mail" | "chat" | "manual" | "notion";
  title: string | null;
  occurred_at: string | null;
  fetched_at: string;
  thread: string | null;
  link: string | null;
  excerpt: string | null;
}

/** Links derived from columns (K2, §6): never stored, `id: null`, origin `deterministic`. */
export function computedLinks(deps: GraphDeps, endpoint: Endpoint): LinkOut[] {
  const db = deps.db;
  const out: LinkOut[] = [];
  const sourceDate = (s: Pick<SourceRow, "occurred_at" | "fetched_at">): string => s.occurred_at ?? s.fetched_at;
  if (endpoint.kind === "source") {
    const source = db.prepare("SELECT * FROM current_source WHERE id = ?").get(endpoint.sourceId) as SourceRow | undefined;
    if (source === undefined) return out;
    if (source.thread !== null && source.thread !== source.id) {
      const root = db.prepare("SELECT id FROM source WHERE id = ?").get(source.thread);
      if (root !== undefined) out.push(computed(endpoint.ref, `source/${source.thread}`, "replies_to", sourceDate(source)));
    }
    const replies = db
      .prepare("SELECT * FROM current_source WHERE thread = ? AND id <> thread ORDER BY occurred_at, id")
      .all(source.id) as SourceRow[];
    for (const reply of replies) out.push(computed(`source/${reply.id}`, endpoint.ref, "replies_to", sourceDate(reply)));
    const attachments = db.prepare("SELECT n FROM current_source_attachment WHERE source_id = ? ORDER BY n").all(source.id) as {
      n: number;
    }[];
    for (const a of attachments) {
      out.push(computed(`attachment/${source.id}#${String(a.n)}`, endpoint.ref, "attachment_of", sourceDate(source)));
    }
    const rules = db
      .prepare(
        `SELECT c.rule_id, f.changed_at FROM current_version c JOIN rule_version f ON f.rule_id = c.rule_id AND f.version = 1
          WHERE c.source_id = ? AND c.status <> 'rejected' ORDER BY f.changed_at, c.rule_id`,
      )
      .all(source.id) as { rule_id: string; changed_at: string }[];
    for (const r of rules) out.push(computed(`rule/${r.rule_id}`, endpoint.ref, "sourced_from", r.changed_at));
  } else if (endpoint.kind === "attachment") {
    const source = db.prepare("SELECT * FROM current_source WHERE id = ?").get(endpoint.sourceId) as SourceRow | undefined;
    if (source !== undefined) out.push(computed(endpoint.ref, `source/${source.id}`, "attachment_of", sourceDate(source)));
  } else if (endpoint.kind === "rule") {
    const rule = db
      .prepare(
        `SELECT c.source_id, c.supersedes, c.superseded_by, c.status, f.changed_at FROM current_version c
           JOIN rule_version f ON f.rule_id = c.rule_id AND f.version = 1 WHERE c.rule_id = ?`,
      )
      .get(endpoint.id) as
      | { source_id: string; supersedes: string | null; superseded_by: string | null; status: string; changed_at: string }
      | undefined;
    if (rule === undefined || rule.status === "rejected") return out;
    out.push(computed(endpoint.ref, `source/${rule.source_id}`, "sourced_from", rule.changed_at));
    if (rule.supersedes !== null && ruleStatus(deps, rule.supersedes) !== "rejected") {
      out.push(computed(endpoint.ref, `rule/${rule.supersedes}`, "supersedes", rule.changed_at));
    }
    const successors = db
      .prepare(
        `SELECT c.rule_id, f.changed_at FROM current_version c JOIN rule_version f ON f.rule_id = c.rule_id AND f.version = 1
          WHERE c.supersedes = ? AND c.status <> 'rejected' ORDER BY f.changed_at, c.rule_id`,
      )
      .all(endpoint.id) as { rule_id: string; changed_at: string }[];
    for (const s of successors) out.push(computed(`rule/${s.rule_id}`, endpoint.ref, "supersedes", s.changed_at));
  }
  return out;
}

/** Rule ends that are rejected never show (invariant 8). */
function visible(deps: GraphDeps, link: LinkOut): boolean {
  for (const ref of [link.from_ref, link.to_ref]) {
    const endpoint = parseEndpoint(ref);
    if (endpoint?.kind === "rule" && ruleStatus(deps, endpoint.id) === "rejected") return false;
  }
  return true;
}

/**
 * Open on the target day in the instance zone (docs/graph.md §4 "Validity"): written by the end of
 * `day`, and not ended or ended on a later day. Lists and bundles both use this one rule.
 */
export function openOn(link: Pick<LinkOut, "valid_from" | "valid_to">, day: string, zone: string): boolean {
  if (dayInZone(new Date(link.valid_from), zone) > day) return false;
  return link.valid_to === null || dayInZone(new Date(link.valid_to), zone) > day;
}

function storedLinks(deps: GraphDeps, refs: readonly string[]): LinkOut[] {
  const select = deps.db.prepare(`${LINK_SELECT} WHERE l.from_ref = @ref OR l.to_ref = @ref`);
  const seen = new Map<string, LinkOut>();
  for (const ref of refs) {
    for (const row of select.all({ ref }) as LinkRow[]) seen.set(row.id, toLinkOut(row));
  }
  return [...seen.values()];
}

const newestFirst = (a: LinkOut, b: LinkOut): number =>
  a.valid_from < b.valid_from ? 1 : a.valid_from > b.valid_from ? -1 : (a.id ?? "") < (b.id ?? "") ? 1 : -1;

export interface ListLinksInput {
  ref: string;
  type?: LinkType | undefined;
  grouped?: boolean | undefined;
  page?: number | undefined;
}

export type GraphEntryKind = "rule" | "note" | "meeting" | "mail" | "chat" | "notion" | "attachment" | "entity";

export interface GraphEntry {
  ref: string;
  kind: GraphEntryKind;
  date: string;
  title: string;
  excerpt: string | null;
  link: string | null;
  origin: LinkOut["origin"];
  proposed: boolean;
  type: LinkType;
  /** The entity of the subtree the link hangs on. */
  via: string;
}

/** A redacted item counts in its group, without title, excerpt or link (docs/redaction.md 5.6). */
export type RedactedGraphEntry = Omit<GraphEntry, "title" | "excerpt" | "link"> & { title?: undefined; excerpt?: undefined; link?: undefined; redacted: RedactedMark };
type ShownEntry = GraphEntry | RedactedGraphEntry;

export interface GraphGroup {
  kind: GraphEntryKind;
  count: number;
  entries: ShownEntry[];
}

export interface ListLinksResult extends Guidance {
  links?: (LinkOut | RedactedLinkOut)[];
  groups?: GraphGroup[];
  page: number;
  pages: number;
}

const GROUP_ORDER: readonly GraphEntryKind[] = ["rule", "note", "meeting", "mail", "chat", "notion", "attachment", "entity"];

function excerpt(text: string | null): string | null {
  if (text === null) return null;
  const chars = Array.from(text);
  return chars.length <= EXCERPT_CHARS ? text : `${chars.slice(0, EXCERPT_CHARS - 1).join("").trimEnd()}…`;
}

type EntryFrame = Pick<GraphEntry, "ref" | "kind">;
type EntryBody = (EntryFrame & Pick<GraphEntry, "title" | "excerpt" | "link">) | (EntryFrame & { redacted: RedactedMark });

function entryFor(deps: GraphDeps, ref: string): EntryBody | null {
  const endpoint = parseEndpoint(ref);
  const db = deps.db;
  if (endpoint === null) return null;
  switch (endpoint.kind) {
    case "rule": {
      const rule = db.prepare("SELECT kind, statement, source_link, status, expires_on FROM current_version WHERE rule_id = ?").get(endpoint.id) as
        | { kind: "rule" | "note"; statement: string; source_link: string | null; status: string; expires_on: string | null }
        | undefined;
      if (rule === undefined || rule.status === "rejected") return null;
      const redacted = markOf(db, ref);
      if (redacted !== undefined) return { ref, kind: rule.kind, redacted };
      if (rule.expires_on !== null && rule.expires_on < dayInZone(deps.now, deps.zone)) return null;
      return { ref, kind: rule.kind, title: rule.statement, excerpt: null, link: rule.source_link };
    }
    case "source": {
      const s = db.prepare("SELECT * FROM current_source WHERE id = ?").get(endpoint.sourceId) as SourceRow | undefined;
      if (s === undefined) return null;
      const kind = s.kind === "jamie" ? "meeting" : s.kind === "chat" || s.kind === "notion" ? s.kind : "mail";
      const redacted = markOf(db, ref);
      if (redacted !== undefined) return { ref, kind, redacted };
      return { ref, kind, title: s.title ?? s.id, excerpt: excerpt(s.excerpt), link: s.link };
    }
    case "attachment": {
      const a = db.prepare("SELECT filename, text FROM current_source_attachment WHERE source_id = ? AND n = ?").get(endpoint.sourceId, endpoint.n) as
        | { filename: string; text: string | null }
        | undefined;
      if (a === undefined) return null;
      const redacted = markOf(db, `source/${endpoint.sourceId}`);
      if (redacted !== undefined) return { ref, kind: "attachment", redacted };
      return { ref, kind: "attachment", title: a.filename, excerpt: excerpt(a.text), link: null };
    }
    case "entity": {
      const e = loadEntity(db, endpoint.id);
      if (e === undefined || e.status === "archived") return null;
      const redacted = markOf(db, ref);
      if (redacted !== undefined) return { ref, kind: "entity", redacted };
      return { ref, kind: "entity", title: pathNames(db, e.id).join(" › "), excerpt: null, link: null };
    }
  }
}

/** `link_list`: stored and computed links of one item; grouped on an entity: everything about its subtree. */
export function listLinks(deps: GraphDeps, input: ListLinksInput): ListLinksResult {
  const endpoint = parse(input.ref);
  const page = input.page ?? 1;
  if (endpoint.kind === "entity") {
    assertInScope(deps, endpoint.scope);
    requireEntity(deps, endpoint.id);
  } else {
    endpointExists(deps, endpoint);
  }
  const path = entityPathOf(deps, endpoint);
  if (input.grouped === true) {
    if (endpoint.kind !== "entity") throw validationError("grouped needs an entity ref");
    return groupedLinks(deps, endpoint.id, input.type, page, path);
  }
  const today = dayInZone(deps.now, deps.zone);
  const all = [...storedLinks(deps, [input.ref]), ...computedLinks(deps, endpoint)]
    .filter((l) => (input.type === undefined || l.type === input.type) && openOn(l, today, deps.zone) && visible(deps, l))
    .sort(newestFirst);
  const pages = Math.max(1, Math.ceil(all.length / LINK_PAGE));
  const next: Next[] = page < pages ? [{ tool: "link_list", why: `next page ${String(page + 1)}` }] : [];
  return { path, next, links: all.slice((page - 1) * LINK_PAGE, page * LINK_PAGE).map((link) => shownLink(deps, link)), page, pages };
}

function groupedLinks(deps: GraphDeps, id: string, type: LinkType | undefined, page: number, path: PathStep[]): ListLinksResult {
  const below = deps.db.prepare("SELECT descendant_id AS id FROM entity_closure WHERE ancestor_id = ?");
  const subtree = [id, ...mergedInto(deps.db, id)].flatMap((root) => (below.all(root) as { id: string }[]).map((r) => r.id));
  const refs = new Set(subtree.map((d) => `entity/${d}`));
  const minimum = deps.graph.proposed_min_confidence;
  const today = dayInZone(deps.now, deps.zone);
  const entries: ShownEntry[] = [];
  for (const link of storedLinks(deps, [...refs]).sort(newestFirst)) {
    if (type !== undefined && link.type !== type) continue;
    if (!openOn(link, today, deps.zone) || !countsInBundles(link, minimum)) continue;
    const via = refs.has(link.to_ref) ? link.to_ref : link.from_ref;
    const other = via === link.to_ref ? link.from_ref : link.to_ref;
    if (refs.has(other) && via === link.from_ref) continue;
    const entry = entryFor(deps, other);
    if (entry === null) continue;
    entries.push({
      ...entry,
      date: link.valid_from,
      origin: link.origin,
      proposed: link.status === "proposed",
      type: link.type,
      via: via.slice("entity/".length),
    });
  }
  const pages = Math.max(1, Math.ceil(entries.length / LINK_PAGE));
  const shown = entries.slice((page - 1) * LINK_PAGE, page * LINK_PAGE);
  const groups = GROUP_ORDER.map((kind) => {
    const inKind = shown.filter((e) => e.kind === kind);
    return { kind, count: inKind.length, entries: inKind };
  }).filter((g) => g.count > 0);
  const next: Next[] = page < pages ? [{ tool: "link_list", why: `next page ${String(page + 1)}` }] : [];
  return { path, next, groups, page, pages };
}

/** Merge and split (src/structure/merge.ts): the same link between other ends, as it was proposed. */
export function copyLinkRow(
  db: Db,
  scope: string,
  row: { type: string; origin: string; confidence: number | null; follows_proposal: 0 | 1; reason: string | null; evidence: string | null; valid_from: string; created_at: string; created_by: string },
  ends: { from: string; to: string },
): string {
  const { seq } = db.prepare("SELECT coalesce(max(seq), 0) + 1 AS seq FROM link").get() as { seq: number };
  const id = linkId(scope, seq);
  db.prepare(
    `INSERT INTO link (seq, id, from_ref, to_ref, type, origin, confidence, reason, evidence, valid_from, valid_to, created_at, created_by, follows_proposal)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)`,
  ).run(seq, id, ends.from, ends.to, row.type, row.origin, row.confidence, row.reason, row.evidence, row.valid_from, row.created_at, row.created_by, row.follows_proposal);
  return id;
}

/** Ends the open links that followed a proposal now replaced or expired (D416); an agent's link from the same rule stays. */
export function endLinksFrom(db: Db, from: string, now: Date): void {
  db.prepare("UPDATE link SET valid_to = ? WHERE from_ref = ? AND follows_proposal = 1 AND valid_to IS NULL").run(now.toISOString(), from);
}

/** Ends an open link; an ended one stays as it is. */
export function endLink(db: Db, id: string, now: Date): void {
  db.prepare("UPDATE link SET valid_to = ? WHERE id = ? AND valid_to IS NULL").run(now.toISOString(), id);
}
