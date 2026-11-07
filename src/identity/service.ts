import type { ApprovalConfig } from "../config/approval.js";
import type { IdentityConfig} from "../config/memory/identity.js";
import { isFreemailDomain, isRoleAddress } from "../config/memory/identity.js";
import { isDeterministic, type EnsureRequest, type EnsureResult, type Identifier, type IdentityMatch, type MergeRecord, type Sighting } from "../contracts/identity.js";
import type { EntityRef } from "../contracts/kinds.js";
import type { IdentityPort } from "../contracts/ports.js";
import type { Db } from "../db/connection.js";
import type { GraphConfig } from "../graph/config.js";
import type { GraphWriteDeps } from "../graph/deps.js";
import { MAX_ALIASES } from "../graph/entities.js";
import type { Candidate } from "../graph/errors.js";
import { scopeOfEntityId } from "../graph/ids.js";
import { normalize } from "../graph/normalize.js";
import { loadEntity } from "../graph/read.js";
import { DUPLICATE_SCORE, findCandidates } from "../graph/resolve.js";
import type { Logger } from "../log.js";
import { intakeCreate } from "../structure/policy/intake.js";
import { currentEntity } from "./current.js";
import { activeHolder, activeOf, hasValue, insertIdentifier, toIdentifier, type IdentifierKey } from "./store.js";

/**
 * The real `IdentityPort` (docs/memory.md §4): fixed stages, and only the first links without a person.
 * Every call runs in one transaction of the scope file. A new entity goes through the structure intake,
 * so the scope's mode decides on it like on any other create, and a person sees it on the approval page.
 */

export interface IdentityDeps {
  /** The scope's file; throws for a scope the instance does not have. */
  open(scope: string): Db;
  graph: GraphConfig;
  identity: IdentityConfig;
  approval: ApprovalConfig | undefined;
  zone: string;
  publicUrl: string;
  now(): Date;
  log: Logger;
}

/** Who writes an entity of stage `none` or of `ensure`: the service itself, never a caller. */
export const IDENTITY_ACTOR = "service:identity";
/** Where a new person is created when stage 2 found no organisation. */
const MAX_NAME_CANDIDATES = 10;
const PERSON = "person";

type NameMatch = "alias" | "token-subset" | "spelling";

function nameMatch(match: Candidate["match"]): NameMatch {
  if (match === "exact" || match === "alias") return "alias";
  if (match === "tokens" || match === "subset" || match === "initials") return "token-subset";
  return "spelling";
}

const ref = (id: string): EntityRef => `entity/${id}`;
const isArchived = (db: Db, id: string): boolean => loadEntity(db, id)?.status === "archived";
const idOf = (entity: EntityRef): string => entity.slice("entity/".length);

export class IdentityService implements IdentityPort {
  constructor(private readonly deps: IdentityDeps) {}

  private isRole(sighting: Sighting): boolean {
    return sighting.role_address || (sighting.kind === "email" && isRoleAddress(this.deps.identity, sighting.value));
  }

  /** Stage 1 only reads what is proven, and a role address proves no person (§4). */
  private proven(sightings: readonly Sighting[]): Sighting[] {
    return sightings.filter((s) => !this.isRole(s) && isDeterministic(s));
  }

  private writeDeps(db: Db, scope: string): GraphWriteDeps {
    return {
      db,
      scope,
      allowedScopes: new Set([scope]),
      graph: this.deps.graph,
      zone: this.deps.zone,
      publicUrl: this.deps.publicUrl,
      now: this.deps.now(),
      actor: { grantId: IDENTITY_ACTOR, channel: "api", canRead: true },
    };
  }

  /** Entities a proven sighting points at, merged ones followed to what stands for them now. */
  private holders(db: Db, proven: readonly Sighting[]): { held: string[]; pending: string | undefined } {
    const held = new Set<string>();
    let pending: string | undefined;
    for (const sighting of proven) {
      const row = activeHolder(db, sighting);
      if (row === undefined) continue;
      const now = currentEntity(db, row.entity_id).id;
      // An archived holder no merge leads on from takes nothing new: a person decides (§4).
      if (row.origin === "proposed" || isArchived(db, now)) pending ??= now;
      else held.add(now);
    }
    return { held: [...held], pending };
  }

  /** A proven identifier no row holds becomes this entity's; one a `proposed` row holds waits for a person. */
  private attach(db: Db, scope: string, entityId: string, proven: readonly Sighting[]): void {
    for (const sighting of proven) {
      if (activeHolder(db, sighting) !== undefined) continue;
      insertIdentifier(db, scope, this.deps.now(), {
        entityId,
        kind: sighting.kind,
        system: sighting.system,
        value: sighting.value,
        roleAddress: false,
        origin: "deterministic",
        evidence: sighting.evidence,
        displayName: sighting.display_name,
        createdBy: "code",
      });
    }
  }

  /** Stage 2: an entity holding the domain of an address or a domain sighting; never a freemail domain. */
  private organisation(db: Db, sightings: readonly Sighting[]): string | null {
    for (const sighting of sightings) {
      const domain = sighting.kind === "domain" ? sighting.value : sighting.kind === "email" ? sighting.value.split("@")[1] : undefined;
      if (domain === undefined || isFreemailDomain(this.deps.identity, domain)) continue;
      const row = activeHolder(db, { kind: "domain", system: null, value: domain });
      if (row === undefined || row.origin === "proposed") continue;
      const now = currentEntity(db, row.entity_id).id;
      if (!isArchived(db, now)) return now;
    }
    return null;
  }

  /** Stage 3: names give candidates of type person, never a link. */
  private byName(db: Db, sightings: readonly Sighting[], organisation: string | null): { entity: EntityRef; match: NameMatch }[] {
    const names = sightings.flatMap((s) => (s.display_name === null ? [] : [normalize(s.display_name)])).filter((key) => key !== "");
    const found = new Map<string, NameMatch>();
    for (const key of names) {
      const exclude = new Set(organisation === null ? [] : [organisation]);
      for (const candidate of findCandidates(db, key, { type: PERSON, exclude, minScore: DUPLICATE_SCORE })) {
        if (!found.has(candidate.id)) found.set(candidate.id, nameMatch(candidate.match));
      }
    }
    return [...found].slice(0, MAX_NAME_CANDIDATES).map(([id, match]) => ({ entity: ref(id), match }));
  }

  private label(sightings: readonly Sighting[]): string {
    const named = sightings.map((s) => s.display_name?.trim() ?? "").find((name) => name !== "");
    if (named !== undefined) return named;
    const address = sightings.find((s) => s.kind === "email");
    return address?.value ?? `${sightings[0]?.kind ?? "unknown"} ${sightings[0]?.value ?? ""}`.trim();
  }

  /**
   * A new `unconfirmed` entity through the structure intake. Two people may share a name, so a twin does
   * not stop it, as it would stop an agent's `entity_create`: the policy flags it `duplicate` and a person looks.
   */
  private create(db: Db, scope: string, entity: { type: string; name: string; aliases: readonly string[] }, parent: string | null): string {
    const deps = this.writeDeps(db, scope);
    if (!deps.graph.entity_types.includes(entity.type)) throw new Error(`entity type ${entity.type} is not configured`);
    const name = entity.name.trim();
    const aliases = [...new Set(entity.aliases.map((a) => a.trim()).filter((a) => a !== "" && a !== name))].slice(0, MAX_ALIASES);
    const input = { type: entity.type, name, aliases, parent_id: parent, force: true, reason: "identity: no identifier matched" };
    return intakeCreate(deps, input, { approval: this.deps.approval, log: this.deps.log }, { twins: true }).entity.id;
  }

  private person(db: Db, scope: string, sightings: readonly Sighting[], organisation: string | null): IdentityMatch["person"] {
    const proven = this.proven(sightings);
    const { held, pending } = this.holders(db, proven);
    const [first] = held;
    if (held.length > 1) return { stage: "conflict", entities: held.slice(0, 10).map(ref) };
    if (first !== undefined) {
      this.attach(db, scope, first, proven);
      return { stage: "identifier", entity: ref(first), origin: "deterministic" };
    }
    if (pending !== undefined) return { stage: "pending", entity: ref(pending) };
    if (sightings.every((s) => s.kind === "domain" || this.isRole(s))) return { stage: "organisation-only" };
    const named = this.byName(db, sightings, organisation);
    if (named.length > 0) return { stage: "name", candidates: named };
    const created = this.create(db, scope, { type: PERSON, name: this.label(sightings), aliases: [] }, organisation);
    this.attach(db, scope, created, proven);
    return { stage: "none", created: ref(created) };
  }

  resolve(scope: string, sightings: readonly Sighting[]): Promise<IdentityMatch> {
    const db = this.deps.open(scope);
    return Promise.resolve(
      db.transaction((): IdentityMatch => {
        const organisation = this.organisation(db, sightings);
        return { organisation: organisation === null ? null : ref(organisation), person: this.person(db, scope, sightings, organisation) };
      })(),
    );
  }

  ensure(scope: string, request: EnsureRequest): Promise<EnsureResult> {
    const db = this.deps.open(scope);
    return Promise.resolve(
      db.transaction((): EnsureResult => {
        const proven = this.proven(request.sightings);
        const { held, pending } = this.holders(db, proven);
        const [first] = held;
        if (held.length > 1) return { outcome: "conflict", entities: held.map(ref) };
        if (first === undefined && pending !== undefined) return { outcome: "pending", entity: ref(pending) };
        const key = [request.source_id, request.entity.type, normalize(request.entity.name)] as const;
        const known = db.prepare("SELECT entity_id FROM identity_ensure WHERE source_id = ? AND type = ? AND name_key = ?").get(...key) as { entity_id: string } | undefined;
        // Found by the name key alone: the call is answered again, but a name never earns an identifier (§4).
        if (first === undefined && known !== undefined) {
          const now = currentEntity(db, known.entity_id).id;
          return isArchived(db, now) ? { outcome: "pending", entity: ref(now) } : { outcome: "entity", entity: ref(now) };
        }
        const entity = first ?? this.create(db, scope, request.entity, this.organisation(db, request.sightings));
        if (known === undefined) {
          db.prepare("INSERT INTO identity_ensure (source_id, type, name_key, entity_id, created_at) VALUES (?, ?, ?, ?, ?)").run(...key, entity, this.deps.now().toISOString());
        }
        this.attach(db, scope, entity, proven);
        return { outcome: "entity", entity: ref(entity) };
      })(),
    );
  }

  identifiersOf(scope: string, entity: EntityRef): Promise<readonly Identifier[]> {
    const id = idOf(entity);
    if (scopeOfEntityId(id) !== scope) return Promise.resolve([]);
    const db = this.deps.open(scope);
    return Promise.resolve(activeOf(db, id).filter(hasValue).map(toIdentifier));
  }

  currentOf(scope: string, entity: EntityRef): Promise<{ entity: EntityRef; merge: MergeRecord | null }> {
    const id = idOf(entity);
    if (scopeOfEntityId(id) !== scope) return Promise.resolve({ entity, merge: null });
    const db = this.deps.open(scope);
    if (loadEntity(db, id) === undefined) return Promise.resolve({ entity, merge: null });
    const current = currentEntity(db, id);
    return Promise.resolve({ entity: ref(current.id), merge: current.merge });
  }
}

export type { IdentifierKey };
