import type { NewEntity } from "../contracts/identity.js";
import { DETAIL_ENTITY_FIELDS, EntryProposalBody, NewEntityHandle, type ExtractedEntry } from "../contracts/kinds.js";
import type { EntryProposal, IdentityPort } from "../contracts/ports.js";
import type { SourceVersion } from "../domain/source-read.js";
import { unframedQuote, type CheckedEntry } from "./check.js";
import { dayIn, type PackParticipant } from "./pack.js";
import type { NumberedSegment } from "./segments.js";

/**
 * From a checked entry to an `EntryProposal`: `said_at`, the timestamp and the speaker come from the
 * cited segment (D274), entities of `new:<n>` handles from `IdentityPort.ensure` with only the
 * sightings code read for the participant, never anything of the model's.
 */

/** Window → handle → entity; null is `conflict` or `pending`: a person decides who it is, so the handle stays out (§4). */
export type HandleMap = Map<number, Map<string, string | null>>;

export async function resolveHandles(
  identity: IdentityPort,
  scope: string,
  sourceId: string,
  declared: ReadonlyMap<number, readonly NewEntity[]>,
  participants: readonly PackParticipant[],
): Promise<HandleMap> {
  const map: HandleMap = new Map();
  for (const [window, entities] of declared) {
    const handles = new Map<string, string | null>();
    for (const entity of entities) {
      const sightings = entity.participant === null ? [] : (participants.find((p) => p.n === entity.participant)?.sightings ?? []);
      const result = await identity.ensure(scope, { source_id: sourceId, entity: { type: entity.type, name: entity.name, aliases: entity.aliases }, sightings });
      handles.set(entity.handle, result.outcome === "entity" ? result.entity : null);
    }
    map.set(window, handles);
  }
  return map;
}

const CONFLICT = Symbol("conflict");

function mapValue(value: unknown, handles: ReadonlyMap<string, string | null>): unknown {
  if (Array.isArray(value)) return value.map((v) => mapValue(v, handles));
  if (typeof value !== "string" || !NewEntityHandle.safeParse(value).success || !handles.has(value)) return value;
  return handles.get(value) ?? CONFLICT;
}

/** Undefined when an entity of the entry is in conflict: then a person decides who it is (§4). */
export function mapDetails(entry: ExtractedEntry, handles: ReadonlyMap<string, string | null>): unknown {
  if (entry.details === null) return null;
  const details = { ...(entry.details as Record<string, unknown>) };
  for (const field of DETAIL_ENTITY_FIELDS[entry.kind]) {
    const mapped = mapValue(details[field], handles);
    if (mapped === CONFLICT || (Array.isArray(mapped) && mapped.includes(CONFLICT))) return undefined;
    details[field] = mapped;
  }
  return details;
}

export interface ProposalContext {
  scope: string;
  version: SourceVersion;
  segments: readonly NumberedSegment[];
  zone: string;
  job: string;
  profileHash: string;
}

export type Prepared = { ok: true; proposal: EntryProposal } | { ok: false; code: "identity-conflict" | "proposal-shape" };

export function prepareProposal(ctx: ProposalContext, checked: CheckedEntry, handles: HandleMap): Prepared {
  const { entry } = checked;
  const segment = ctx.segments.find((s) => s.n === entry.segment);
  if (segment === undefined) return { ok: false, code: "proposal-shape" };
  const details = mapDetails(entry, handles.get(checked.window) ?? new Map());
  if (details === undefined) return { ok: false, code: "identity-conflict" };
  const occurred = new Date(ctx.version.occurred_at ?? ctx.version.fetched_at);
  const saidAt = new Date(occurred.getTime() + (segment.timed ? segment.start_s * 1000 : 0));
  const body = EntryProposalBody.safeParse({
    kind: entry.kind,
    details,
    statement: entry.statement,
    said_at: saidAt.toISOString(),
    speaker: segment.speaker?.slice(0, 200) ?? null,
    relations: entry.relations,
    keywords: entry.keywords,
    valid_from: entry.valid_from ?? dayIn(ctx.zone, saidAt),
    valid_until: entry.valid_until,
    supersedes: entry.supersedes,
    reading: entry.reading,
  });
  if (!body.success) return { ok: false, code: "proposal-shape" };
  return {
    ok: true,
    proposal: {
      scope: ctx.scope,
      body: body.data,
      source: { id: ctx.version.id, version: ctx.version.version, quote: unframedQuote(entry.quote), timestamp_s: segment.timed ? segment.start_s : null, link: ctx.version.link },
      origin: { by: "extraction", job: ctx.job, profile_hash: ctx.profileHash },
      corroborates: entry.corroborates,
      answers: entry.answers,
      motivated_by: entry.motivated_by,
      fulfils: entry.fulfils,
      ...(checked.relationsDropped > 0 ? { relations_dropped: checked.relationsDropped } : {}),
    },
  };
}
