import { z } from "zod";
import { EntityType } from "../graph/config.js";
import { Instant } from "../domain/schemas.js";
import { EntityRef, NewEntityHandle } from "./kinds.js";

/** Identity across channels (docs/memory.md §4): identifiers first, names only as a proposal. */

export const IDENTIFIER_KINDS = [
  "email",
  "aad_object_id",
  "jamie_participant",
  "phone_e164",
  "domain",
  "notion_user",
  "clickup_user",
  "external",
] as const;
export const IdentifierKind = z.enum(IDENTIFIER_KINDS);
export type IdentifierKind = z.infer<typeof IdentifierKind>;

const SystemName = z.string().regex(/^[a-z][a-z0-9-]{1,31}$/);
const IdentifierValue = z.string().min(1).max(320);
const Evidence = z.string().min(1).max(1000);

/** The key under which an identifier belongs to at most one active entity. */
const IDENTIFIER_KEY = { kind: IdentifierKind, system: SystemName.nullable(), value: IdentifierValue };
const needsSystem = (i: { kind: IdentifierKind; system: string | null }): boolean => (i.kind === "external") === (i.system !== null);
const SYSTEM_MESSAGE = { message: "system is set exactly for kind external", path: ["system"] };

const FORMAT: Partial<Record<IdentifierKind, RegExp>> = {
  email: /^[^@\s]{1,64}@[^@\s]{1,255}$/,
  phone_e164: /^\+[1-9]\d{6,14}$/,
  domain: /^[^@\s/]{1,253}\.[^@\s/.]{2,63}$/,
};
/** The form the key is compared in: what `normalizeIdentifierValue` gives, in the shape of its kind. */
function isNormalized(i: { kind: IdentifierKind; value: string }): boolean {
  const normalized = normalizeIdentifierValue(i.kind, i.value);
  return normalized === i.value && (FORMAT[i.kind]?.test(normalized) ?? true);
}
const NORMALIZED_MESSAGE = { message: "value is not in the normalized form of its kind", path: ["value"] };

/**
 * A row of `entity_identifier`. At most one active entity holds a `(kind, system, value)`: a partial
 * unique index on `valid_until IS NULL` and a trigger, written by package 2. `src/identity/**` writes
 * deterministic identifiers, `src/structure/**` confirmed and human ones.
 */
export const Identifier = z
  .object({
    entity: EntityRef,
    ...IDENTIFIER_KEY,
    /** info@, office@ …: identifies only the organisation. */
    role_address: z.boolean(),
    origin: z.enum(["deterministic", "proposed", "human"]),
    /** `source/…` with the header or participant field that shows it. */
    evidence: Evidence,
    /** The only values of a foreign system Groundnote keeps, with their date (docs/memory.md §1, D273). */
    display_name: z.string().min(1).max(200).nullable(),
    display_as_of: Instant.nullable(),
    valid_from: Instant,
    valid_until: Instant.nullable(),
  })
  .strict()
  .refine(needsSystem, SYSTEM_MESSAGE)
  .refine(isNormalized, NORMALIZED_MESSAGE)
  .refine((i) => (i.display_name === null) === (i.display_as_of === null), {
    message: "display_name and display_as_of are set together",
    path: ["display_as_of"],
  })
  .refine((i) => !i.role_address || i.kind === "email", { message: "only an address is a role address", path: ["role_address"] });
export type Identifier = z.infer<typeof Identifier>;

/** An identifier as a channel presents it, already normalized, before any entity is known. */
export const Sighting = z
  .object({
    ...IDENTIFIER_KEY,
    display_name: z.string().min(1).max(200).nullable(),
    /**
     * The channel vouches for the value: a mail sender whose authentication was checked, a participant
     * or member list of Jamie or Teams. A claimed `From:` is false (docs/memory.md §4).
     */
    authenticated: z.boolean(),
    /** info@, office@ …: says who the organisation is, never who the person is. */
    role_address: z.boolean(),
    evidence: Evidence,
  })
  .strict()
  .refine(needsSystem, SYSTEM_MESSAGE)
  .refine(isNormalized, NORMALIZED_MESSAGE);
export type Sighting = z.infer<typeof Sighting>;

/**
 * A new entity the model proposes. It carries no identifier: text of a source must never decide who
 * someone is. `participant` points at a participant of the context pack, whose sightings code read
 * from the headers; only those reach the new entity (D274).
 */
export const NewEntity = z
  .object({
    handle: NewEntityHandle,
    type: EntityType,
    name: z.string().trim().min(1).max(200),
    aliases: z.array(z.string().trim().min(1).max(200)).max(20),
    participant: z.number().int().min(1).nullable(),
  })
  .strict();
export type NewEntity = z.infer<typeof NewEntity>;

/** Why a stage 3 candidate was proposed; never a link by itself. */
export const NameMatch = z.enum(["alias", "token-subset", "spelling"]);

/** The person side of a match. Only `identifier` links without a person. */
const PersonMatch = z.discriminatedUnion("stage", [
  z.object({ stage: z.literal("identifier"), entity: EntityRef, origin: z.literal("deterministic") }).strict(),
  /** Two deterministic identifiers of one sighting set point at two entities: a merge proposal, no link. */
  z.object({ stage: z.literal("conflict"), entities: z.array(EntityRef).min(2).max(10) }).strict(),
  z
    .object({
      stage: z.literal("name"),
      candidates: z.array(z.object({ entity: EntityRef, match: NameMatch }).strict()).min(1).max(10),
    })
    .strict(),
  z.object({ stage: z.literal("none"), created: EntityRef }).strict(),
  /** A row of origin `proposed` holds a proven identifier: a person decides, and nothing new is created. */
  z.object({ stage: z.literal("pending"), entity: EntityRef }).strict(),
  /** A role address or a bare domain: it says who the organisation is, there is no person to find. */
  z.object({ stage: z.literal("organisation-only") }).strict(),
]);

/**
 * Stage 2 never ends the search for the person: `organisation` comes from the domain beside whatever
 * `person` found, so a new colleague of a known organisation still gets an entity and identifiers.
 */
export const IdentityMatch = z.object({ organisation: EntityRef.nullable(), person: PersonMatch }).strict();
export type IdentityMatch = z.infer<typeof IdentityMatch>;

/**
 * What `IdentityPort.ensure` needs. `source_id`, `type` and the normalized name make the call
 * idempotent: the same person in another window, in a retry or under a new profile is one entity.
 */
export interface EnsureRequest {
  source_id: string;
  entity: Pick<NewEntity, "type" | "name" | "aliases">;
  /** What code read for the participant, never anything from the model. */
  sightings: readonly Sighting[];
}

/**
 * `conflict`: the sightings point at two entities. `pending`: only a `proposed` row holds one. Either
 * way the entry goes to a person instead of guessing, and nothing new is created.
 */
export type EnsureResult =
  | { outcome: "entity"; entity: EntityRef }
  | { outcome: "conflict"; entities: readonly EntityRef[] }
  | { outcome: "pending"; entity: EntityRef };

const MoveList = z.array(z.string().min(1).max(400));

/** Decided by a person; `moved` is exactly what a later split has to read backwards. */
export const MergeRecord = z
  .object({
    from: EntityRef,
    into: EntityRef,
    by: z.string().min(1).max(200),
    at: Instant,
    reason: z.string().min(1).max(1000),
    moved: z.object({ identifiers: MoveList, links: MoveList }).strict(),
  })
  .strict()
  .refine((m) => m.from !== m.into, { message: "an entity cannot merge into itself", path: ["into"] });
export type MergeRecord = z.infer<typeof MergeRecord>;

/** A split: the record it reverses, and what came after the merge and still needs a person. */
export const SplitRecord = z
  .object({
    merge: z.object({ from: EntityRef, into: EntityRef, at: Instant }).strict(),
    by: z.string().min(1).max(200),
    at: Instant,
    reason: z.string().min(1).max(1000),
    moved_back: z.object({ identifiers: MoveList, links: MoveList }).strict(),
    undecided: z.object({ identifiers: MoveList, links: MoveList }).strict(),
  })
  .strict();
export type SplitRecord = z.infer<typeof SplitRecord>;

/** Lowercase address, lowercase domain, phone as E.164; other kinds are stored as they came. */
export function normalizeIdentifierValue(kind: IdentifierKind, value: string): string {
  const trimmed = value.trim();
  if (kind === "email" || kind === "domain") return trimmed.toLowerCase();
  // The national trunk zero in "+49 (0)30" is no digit of an E.164 number.
  if (kind === "phone_e164") return trimmed.replace(/\(0\)/g, "").replace(/[\s()/.-]/g, "");
  return trimmed;
}

/**
 * May this sighting link without a person? Exactly the identifiers of stage 1: a vouched-for address,
 * never a role address, and the user ids of a directory. A Jamie participant with an address arrives
 * as `email`, so one address is one key in every channel; a participant without one proves nothing,
 * and a phone number or a foreign record id says who to ask, not who it is.
 */
export function isDeterministic(sighting: Sighting): boolean {
  if (sighting.role_address) return false;
  switch (sighting.kind) {
    case "email":
      return sighting.authenticated;
    case "aad_object_id":
    case "notion_user":
    case "clickup_user":
      return true;
    case "jamie_participant":
    case "phone_e164":
    case "domain":
    case "external":
      return false;
  }
}
