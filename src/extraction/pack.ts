import { MAX_CANDIDATES, MAX_ENTRIES_HARD, type ContextPack, MAIL_CONTEXT_MAX_SEGMENTS } from "../contracts/extraction.js";
import { isRoleAddress, type IdentityConfig } from "../config/memory/identity.js";
import { traitKeysOf } from "../config/memory/index.js";
import { normalizeIdentifierValue, type Sighting } from "../contracts/identity.js";
import type { EntityRef, EntryKind } from "../contracts/kinds.js";
import type { IdentityPort } from "../contracts/ports.js";
import type { SourceVersion } from "../domain/source-read.js";
import type { ExtractionSettings } from "./profile.js";
import { labelOf, segmentsIn, segmentsOf, WINDOW_MAX_CHARS, windowsOf, type NumberedSegment, type WindowBounds } from "./segments.js";

/**
 * The context pack of each window (docs/memory.md §2): built by code, never by the model. It holds the
 * framed source, the participants with their resolved entities, candidates from search a+b, from
 * version 2 the entries of this source and the changed segments, and the scope's trait keys.
 */

export type PackEntry = ContextPack["candidates"][number];

/** Search and entries of package 1, wired by the integration (docs/memory/extraction.md). */
export interface PackEntrySource {
  /** Up to `limit` entries of search a+b over `text`, newest version, not rejected. */
  candidates(scope: string, text: string, limit: number): Promise<readonly PackEntry[]>;
  /** The current entries that cite this source. */
  ofSource(scope: string, sourceId: string): Promise<readonly PackEntry[]>;
}

export interface PackParticipant {
  n: number;
  name: string;
  sightings: readonly Sighting[];
}

/** Turns what a source lists into sightings; package 2 may bring a reader that knows more channels. */
export type SightingReader = (version: SourceVersion) => readonly PackParticipant[];

/**
 * The conservative reader: a participant of a meeting delivered by a feeder is vouched for by the
 * participant list; every address in a mail is only claimed, so it never links by itself (§4).
 */
export function participantSightings(identity: IdentityConfig): SightingReader {
  return (version) =>
    version.participants.map((participant, i) => {
      const address = participant.address;
      if (address === null) return { n: i + 1, name: participant.name, sightings: [] };
      const sighting: Sighting = {
        kind: "email",
        system: null,
        value: normalizeIdentifierValue("email", address),
        display_name: participant.name,
        authenticated: version.kind === "jamie",
        role_address: isRoleAddress(identity, address),
        evidence: `participant ${String(i + 1)} of source ${version.id} version ${String(version.version)}`.slice(0, 1000),
      };
      return { n: i + 1, name: participant.name, sightings: [sighting] };
    });
}

export interface PackDeps {
  settings: ExtractionSettings;
  identity: IdentityPort;
  entries: PackEntrySource;
  sightings: SightingReader;
}

export interface BuiltWindow {
  pack: ContextPack;
  bounds: WindowBounds;
}

export interface BuiltPacks {
  segments: NumberedSegment[];
  participants: readonly PackParticipant[];
  windows: BuiltWindow[];
}

/** The day "by Friday" counts from: the source's own day in the instance's zone. */
export function dayIn(zone: string, at: Date): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit" }).format(at);
}

async function resolveParticipant(identity: IdentityPort, scope: string, participant: PackParticipant): Promise<EntityRef | null> {
  if (participant.sightings.length === 0) return null;
  const match = await identity.resolve(scope, participant.sightings);
  if (match.person.stage === "identifier") return match.person.entity;
  if (match.person.stage === "none") return match.person.created;
  return null;
}

/** Characters of mail text a window of an attachment carries as `mail_context` (D436). */
export const MAIL_CONTEXT_MAX_CHARS = 4_000;

/**
 * The start of the mail an attachment came with (D436): its sender and the first segments of its text up to
 * `MAIL_CONTEXT_MAX_CHARS`, the last of them shortened to fit. Only for a window of an attachment of a mail.
 */
function mailContextOf(version: SourceVersion, segments: readonly NumberedSegment[], inWindow: readonly NumberedSegment[]): ContextPack["mail_context"] {
  if (version.kind !== "mail" || inWindow[0]?.attachment === undefined) return undefined;
  const context: { n: number; text: string }[] = [];
  let room = MAIL_CONTEXT_MAX_CHARS;
  for (const s of segments) {
    if (s.attachment !== undefined || room <= 0 || context.length >= MAIL_CONTEXT_MAX_SEGMENTS) break;
    const text = s.text.slice(0, room);
    context.push({ n: s.n, text });
    room -= text.length;
  }
  const sender = labelOf(version.sender);
  if (context.length === 0 && sender === null) return undefined;
  return { sender, segments: context };
}

/** Segments whose text differs from the version before, by number. */
function changedSegments(current: readonly NumberedSegment[], before: readonly NumberedSegment[]): number[] {
  return current.filter((segment) => before.find((b) => b.n === segment.n)?.text !== segment.text).map((segment) => segment.n);
}

export async function buildPacks(
  deps: PackDeps,
  scope: string,
  version: SourceVersion,
  before: SourceVersion | undefined,
  kinds: readonly EntryKind[],
  /** The window size; only `eval/windows` sets another one, to compare it with `WINDOW_MAX_CHARS` (D447). */
  maxChars: number = WINDOW_MAX_CHARS,
): Promise<BuiltPacks> {
  const segments = segmentsOf(version);
  const participantsRead = deps.sightings(version);
  const participants = await Promise.all(
    participantsRead.map(async (p) => ({ n: p.n, name: p.name, entity: await resolveParticipant(deps.identity, scope, p) })),
  );
  const previous =
    before === undefined
      ? null
      : { entries: (await deps.entries.ofSource(scope, version.id)).slice(0, MAX_ENTRIES_HARD), changed_segments: changedSegments(segments, segmentsOf(before)) };
  const occurred = version.occurred_at ?? version.fetched_at;
  const windows: BuiltWindow[] = [];
  for (const bounds of windowsOf(segments, maxChars)) {
    const inWindow = segmentsIn(segments, bounds);
    const text = inWindow.map((s) => s.text).join("\n");
    const candidates = (await deps.entries.candidates(scope, text, MAX_CANDIDATES)).slice(0, MAX_CANDIDATES);
    const mailContext = mailContextOf(version, segments, inWindow);
    const pack: ContextPack = {
      scope,
      source: { id: version.id, version: version.version, kind: version.kind, title: version.title, occurred_at: occurred },
      window: { index: bounds.index, count: bounds.count, first: bounds.first, last: bounds.last },
      segments: inWindow.map((s) => ({ n: s.n, speaker: s.speaker, text: s.text, ...(s.attachment === undefined ? {} : { attachment: { ...s.attachment } }) })),
      ...(mailContext === undefined ? {} : { mail_context: mailContext }),
      participants: participants.slice(0, 100),
      candidates: [...candidates],
      previous,
      trait_keys: [...traitKeysOf(deps.settings.memory, scope)],
      entity_types: [...deps.settings.graph.entity_types],
      kinds: [...kinds],
      today: dayIn(deps.settings.zone, new Date(occurred)),
    };
    windows.push({ pack, bounds });
  }
  return { segments, participants: participantsRead, windows };
}
