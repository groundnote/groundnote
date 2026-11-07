import { IdentityConfig, isFreemailDomain } from "../../config/memory/identity.js";
import { isDeterministic, type EnsureRequest, type EnsureResult, type Identifier, type IdentityMatch, type MergeRecord, type Sighting } from "../identity.js";
import type { EntityRef } from "../kinds.js";
import type { IdentityPort } from "../ports.js";

const AT = "2026-01-01T00:00:00.000Z";
const MAX_NAME_CANDIDATES = 10;

type Key = Pick<Sighting, "kind" | "system" | "value">;

function tokens(name: string): string[] {
  return name.toLowerCase().split(/\s+/).filter((t) => t.length > 0);
}

function scopeOf(entity: EntityRef): string {
  const scope = /^entity\/(.+)-e\d+$/.exec(entity)?.[1];
  if (scope === undefined) throw new Error(`no entity ref: ${entity}`);
  return scope;
}

/** The stages in their order, on memory and per scope; an entity is added with `add`, or created by stage 4. */
export class FakeIdentityPort implements IdentityPort {
  private readonly owners = new Map<string, Identifier>();
  private readonly names = new Map<EntityRef, string>();
  private readonly organisations = new Map<string, EntityRef>();
  private readonly merges = new Map<EntityRef, MergeRecord>();
  private readonly ensured = new Map<string, EntityRef>();
  private seq = 0;

  constructor(private readonly config: IdentityConfig = IdentityConfig.parse({})) {}

  private keyOf(scope: string, i: Key): string {
    return JSON.stringify([scope, i.kind, i.system, i.value]);
  }

  /** Declares an entity and the identifiers it already holds. */
  add(entity: EntityRef, name: string, identifiers: readonly Key[] = [], origin: Identifier["origin"] = "deterministic"): void {
    this.names.set(entity, name);
    for (const i of identifiers) this.hold(entity, i, origin);
  }

  /** Declares the organisation a domain stands for. */
  addOrganisation(domain: string, entity: EntityRef, name: string): void {
    this.organisations.set(`${scopeOf(entity)} ${domain.toLowerCase()}`, entity);
    this.names.set(entity, name);
  }

  /** Hangs `from` onto `into`, as the approval page of package 2 will. */
  merge(record: MergeRecord): void {
    this.merges.set(record.from, record);
    for (const identifier of this.owners.values()) {
      if (identifier.entity === record.from) identifier.entity = record.into;
    }
  }

  /** A proven identifier leaves a `proposed` row where it is: that row waits for a person, not for this. */
  private attach(entity: EntityRef, sightings: readonly Sighting[]): void {
    for (const sighting of sightings) {
      if (this.owners.get(this.keyOf(scopeOf(entity), sighting))?.origin !== "proposed") this.hold(entity, sighting, "deterministic");
    }
  }

  private hold(entity: EntityRef, i: Key, origin: Identifier["origin"]): void {
    const key = this.keyOf(scopeOf(entity), i);
    const owner = this.owners.get(key);
    if (owner !== undefined && owner.entity !== entity) throw new Error(`identifier held by ${owner.entity}`);
    this.owners.set(key, {
      entity,
      kind: i.kind,
      system: i.system,
      value: i.value,
      role_address: false,
      origin,
      evidence: "source/fake",
      display_name: null,
      display_as_of: null,
      valid_from: AT,
      valid_until: null,
    });
  }

  private create(scope: string, name: string): EntityRef {
    this.seq += 1;
    const entity = `entity/${scope}-e${String(9000 + this.seq)}`;
    this.names.set(entity, name);
    return entity;
  }

  /** Stage 1 reads only what is proven: a row of origin `proposed` links nobody. */
  private holders(scope: string, proven: readonly Sighting[]): EntityRef[] {
    const held = proven.flatMap((s) => {
      const owner = this.owners.get(this.keyOf(scope, s));
      return owner === undefined || owner.origin === "proposed" ? [] : [owner.entity];
    });
    return [...new Set(held)];
  }

  private proposedOwner(scope: string, proven: readonly Sighting[]): EntityRef | undefined {
    return proven.map((s) => this.owners.get(this.keyOf(scope, s))).find((owner) => owner?.origin === "proposed")?.entity;
  }

  private organisationOf(scope: string, sightings: readonly Sighting[]): EntityRef | null {
    for (const sighting of sightings) {
      const domain = sighting.kind === "domain" ? sighting.value : sighting.kind === "email" ? sighting.value.split("@")[1] : undefined;
      if (domain === undefined || isFreemailDomain(this.config, domain)) continue;
      const found = this.organisations.get(`${scope} ${domain}`);
      if (found !== undefined) return found;
    }
    return null;
  }

  private byName(scope: string, sightings: readonly Sighting[]): EntityRef[] {
    const wanted = sightings.flatMap((s) => (s.display_name === null ? [] : [tokens(s.display_name)])).find((t) => t.length > 0);
    if (wanted === undefined) return [];
    const inScope = [...this.names].filter(([entity]) => scopeOf(entity) === scope);
    return inScope
      .filter(([, name]) => {
        const have = tokens(name);
        return have.every((t) => wanted.includes(t)) || wanted.every((t) => have.includes(t));
      })
      .map(([entity]) => entity);
  }

  private person(scope: string, sightings: readonly Sighting[], organisation: EntityRef | null): IdentityMatch["person"] {
    const proven = sightings.filter(isDeterministic);
    const held = this.holders(scope, proven);
    const [first, second] = held;
    if (first !== undefined && second !== undefined) return { stage: "conflict", entities: held.slice(0, 10) };
    if (first !== undefined) {
      this.attach(first, proven);
      return { stage: "identifier", entity: first, origin: "deterministic" };
    }
    const pending = this.proposedOwner(scope, proven);
    if (pending !== undefined) return { stage: "pending", entity: pending };
    if (sightings.every((s) => s.kind === "domain" || s.role_address)) return { stage: "organisation-only" };
    const named = this.byName(scope, sightings).filter((entity) => entity !== organisation);
    if (named.length > 0) return { stage: "name", candidates: named.slice(0, MAX_NAME_CANDIDATES).map((entity) => ({ entity, match: "token-subset" as const })) };
    const label = sightings.find((s) => s.display_name !== null)?.display_name ?? sightings[0]?.value ?? "unknown";
    const created = this.create(scope, label);
    this.attach(created, proven);
    return { stage: "none", created };
  }

  resolve(scope: string, sightings: readonly Sighting[]): Promise<IdentityMatch> {
    const organisation = this.organisationOf(scope, sightings);
    return Promise.resolve({ organisation, person: this.person(scope, sightings, organisation) });
  }

  ensure(scope: string, request: EnsureRequest): Promise<EnsureResult> {
    const proven = request.sightings.filter(isDeterministic);
    const held = this.holders(scope, proven);
    if (held.length > 1) return Promise.resolve({ outcome: "conflict", entities: held });
    const pending = this.proposedOwner(scope, proven);
    if (held.length === 0 && pending !== undefined) return Promise.resolve({ outcome: "pending", entity: pending });
    const key = JSON.stringify([scope, request.source_id, request.entity.type, tokens(request.entity.name)]);
    const entity = held[0] ?? this.ensured.get(key) ?? this.create(scope, request.entity.name);
    this.ensured.set(key, entity);
    this.attach(entity, proven);
    return Promise.resolve({ outcome: "entity", entity });
  }

  identifiersOf(scope: string, entity: EntityRef): Promise<readonly Identifier[]> {
    if (scopeOf(entity) !== scope) return Promise.resolve([]);
    return Promise.resolve([...this.owners.values()].filter((i) => i.entity === entity));
  }

  currentOf(scope: string, entity: EntityRef): Promise<{ entity: EntityRef; merge: MergeRecord | null }> {
    if (scopeOf(entity) !== scope) return Promise.resolve({ entity, merge: null });
    let current = entity;
    let last: MergeRecord | null = null;
    for (let record = this.merges.get(current); record !== undefined; record = this.merges.get(current)) {
      current = record.into;
      last = record;
    }
    return Promise.resolve({ entity: current, merge: last });
  }
}
