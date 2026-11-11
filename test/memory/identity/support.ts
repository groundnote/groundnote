import type { Identifier, MergeRecord, Sighting } from "../../../src/contracts/identity.js";
import type { EntityRef } from "../../../src/contracts/kinds.js";
import { ApprovalConfig, type Mode } from "../../../src/config/approval.js";
import { IdentityConfig } from "../../../src/config/memory/identity.js";
import type { Db } from "../../../src/db/connection.js";
import { addToClosure } from "../../../src/graph/closure.js";
import { writeEntityFts } from "../../../src/graph/fts.js";
import { IdentityService } from "../../../src/identity/service.js";
import { insertIdentifier } from "../../../src/identity/store.js";
import { jsonLogger } from "../../../src/log.js";
import { mergeEntities } from "../../../src/structure/merge.js";
import type { StructureContext } from "../../../src/structure/review.js";
import { closeStores, insert, NOW } from "../../support/db.js";
import { graphFixture, type GraphFixture } from "../../graph/support.js";
import type { IdentitySubject } from "../../fixtures/contracts/conformance.js";

const fixtures: GraphFixture[] = [];

export function closeIdentityFixtures(): void {
  for (const f of fixtures.splice(0)) closeStores(f.stores);
}

export interface IdentityWorld {
  f: GraphFixture;
  port: IdentityService;
  person: StructureContext;
  open(scope: string): Db;
}

export function identityWorld(mode: Mode = "autonomous"): IdentityWorld {
  const f = graphFixture();
  fixtures.push(f);
  const approval = ApprovalConfig.parse({ mode });
  const log = jsonLogger(() => undefined);
  const open = (scope: string): Db => f.stores.scopes.open(scope);
  const port = new IdentityService({ open, graph: f.deps.graph, identity: IdentityConfig.parse({}), approval, zone: "Europe/Berlin", publicUrl: f.deps.publicUrl, now: () => NOW, log });
  const person: StructureContext = { scope: "acme", grantId: "person:7", identity: "anna@example.org", now: NOW, zone: "Europe/Berlin", maxDepth: f.deps.graph.max_depth, approval, sealedScope: false, log };
  return { f, port, person, open };
}

/** Before every fixture date of package 0, so a merge at a fixture's time ends nothing before it began. */
const SEEDED_AT = "2026-01-01T10:00:00Z";
const PARTS = /^entity\/([a-z][a-z0-9-]*)-e(\d+)$/;

/** An entity row with the id the ref names, as a person confirmed it. */
export function seedAt(db: Db, entity: EntityRef, name: string, type: string): string {
  const parts = PARTS.exec(entity);
  if (parts?.[1] === undefined || parts[2] === undefined) throw new Error(entity);
  const id = entity.slice("entity/".length);
  const seq = Number(parts[2]);
  insert(db, "entity", { seq, id, scope: parts[1], created_at: SEEDED_AT, created_by: "agent" });
  const base = { id, type, name, aliases: "[]", parent_id: null, valid_from: "2026-01-01", valid_to: null, evidence: null, reason: "seeded" };
  insert(db, "entity_version", { ...base, version: 1, status: "unconfirmed", change: "create", channel: "mcp", changed_by: "person:1", changed_at: SEEDED_AT });
  insert(db, "entity_version", { ...base, version: 2, status: "active", change: "confirm", channel: "approval", changed_by: "person:1", changed_at: SEEDED_AT });
  addToClosure(db, id, null);
  writeEntityFts(db, seq, name, []);
  return id;
}

export function holdIdentifier(db: Db, scope: string, entityId: string, key: Pick<Sighting, "kind" | "system" | "value">, origin: Identifier["origin"]): void {
  insertIdentifier(db, scope, new Date(SEEDED_AT), {
    entityId,
    ...key,
    roleAddress: false,
    origin,
    evidence: "source/test",
    displayName: null,
    createdBy: origin === "deterministic" ? "code" : "person:1",
  });
}

/** The conformance subject of Paket 0 over the real port: the world is written as rows. */
export function identitySubject(): IdentitySubject {
  const world = identityWorld();
  const scopeOf = (entity: EntityRef): string => PARTS.exec(entity)?.[1] ?? "";
  const subject = Object.assign(Object.create(world.port) as IdentityService, {
    add(entity: EntityRef, name: string, identifiers: readonly Pick<Sighting, "kind" | "system" | "value">[] = [], origin: Identifier["origin"] = "deterministic"): void {
      const db = world.open(scopeOf(entity));
      const id = seedAt(db, entity, name, "person");
      for (const key of identifiers) holdIdentifier(db, scopeOf(entity), id, key, origin);
    },
    addOrganisation(domain: string, entity: EntityRef, name: string): void {
      const db = world.open(scopeOf(entity));
      const id = seedAt(db, entity, name, "organisation");
      holdIdentifier(db, scopeOf(entity), id, { kind: "domain", system: null, value: domain }, "deterministic");
    },
    merge(record: MergeRecord): void {
      const scope = scopeOf(record.from);
      const done = mergeEntities(world.open(scope), { from: record.from.slice(7), into: record.into.slice(7), reason: record.reason }, { ...world.person, scope, grantId: record.by, now: new Date(record.at) });
      if (!done.ok) throw new Error(done.error.code);
    },
  });
  return subject;
}

/** What every `decide()` call names since D309: the scope's structure policy, here the defaults. */
export const DECIDE_STRUCTURE = { approval: undefined, scope: "acme", zone: "Europe/Berlin", log: jsonLogger(() => undefined) };
