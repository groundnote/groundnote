import type { Db } from "../../src/db/connection.js";
import { addToClosure, moveInClosure } from "../../src/graph/closure.js";
import { DEFAULT_ENTITY_TYPES, GraphConfig } from "../../src/graph/config.js";
import type { GraphWriteDeps } from "../../src/graph/deps.js";
import { writeEntityFts } from "../../src/graph/fts.js";
import { entityId } from "../../src/graph/ids.js";
import { insert, NOW, openStores, tempDir, type Stores } from "../support/db.js";

export interface GraphFixture {
  stores: Stores;
  db: Db;
  deps: GraphWriteDeps;
}

/** Scopes `acme` and `beta` created; deps for `acme` over MCP, both scopes allowed. */
export function graphFixture(overrides: Partial<GraphConfig> = {}): GraphFixture {
  const stores = openStores(tempDir(), ["acme", "beta", "gamma"]);
  stores.scopes.create("acme");
  stores.scopes.create("beta");
  const db = stores.scopes.open("acme");
  const deps: GraphWriteDeps = {
    db,
    scope: "acme",
    allowedScopes: new Set(["acme", "beta"]),
    graph: GraphConfig.parse({ entity_types: [...DEFAULT_ENTITY_TYPES, "team"], ...overrides }),
    zone: "Europe/Berlin",
    publicUrl: "https://groundnote.example.org",
    now: NOW,
    actor: { grantId: "person:1", channel: "mcp", canRead: true },
  };
  return { stores, db, deps };
}

export interface Seed {
  name: string;
  type?: string;
  parent?: string | null;
  aliases?: string[];
  status?: "unconfirmed" | "active";
}

/** Raw rows for read tests (G2 does not depend on the write path). */
export function seedEntity(db: Db, seed: Seed, scope = "acme"): string {
  const { seq } = db.prepare("SELECT coalesce(max(seq), 0) + 1 AS seq FROM entity").get() as { seq: number };
  const id = entityId(scope, seq);
  insert(db, "entity", { seq, id, scope, created_at: "2026-11-01T10:00:00Z", created_by: "agent" });
  const base = {
    id,
    type: seed.type ?? "department",
    name: seed.name,
    aliases: JSON.stringify(seed.aliases ?? []),
    parent_id: seed.parent ?? null,
    valid_from: "2026-11-01",
    valid_to: null,
    evidence: null,
    changed_at: "2026-11-01T10:00:00Z",
    reason: "seeded",
  };
  insert(db, "entity_version", { ...base, version: 1, status: "unconfirmed", change: "create", channel: "mcp", changed_by: "person:1" });
  if (seed.status === "active") {
    insert(db, "entity_version", { ...base, version: 2, status: "active", change: "confirm", channel: "approval", changed_by: "person:1" });
  }
  addToClosure(db, id, seed.parent ?? null);
  writeEntityFts(db, seq, seed.name, seed.aliases ?? []);
  return id;
}

/** Raw move as an agent version plus the closure update. */
export function seedMove(db: Db, id: string, parent: string | null): void {
  db.prepare(
    `INSERT INTO entity_version (id, version, type, name, aliases, parent_id, status, valid_from, valid_to, evidence,
       change, channel, changed_by, changed_at, reason)
     SELECT id, version + 1, type, name, aliases, ?, status, valid_from, valid_to, evidence, 'move', 'mcp', 'person:1',
       changed_at, 'seeded move' FROM entity_current WHERE id = ?`,
  ).run(parent, id);
  moveInClosure(db, id, parent);
}
