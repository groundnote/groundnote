import { join } from "node:path";
import { openConnection, type Db } from "../../src/db/connection.js";
import { latestVersion, migrate, type Migration } from "../../src/db/migrate.js";
import { opsMigrations } from "../../src/db/migrations/ops/index.js";
import { scopeMigrations } from "../../src/db/migrations/scope/index.js";
import { tempDir } from "../support/db.js";

/**
 * A package's migrations stay out of `migrations/{scope,ops}/index.ts` until the integration
 * (docs/memory.md §12). These helpers run them on top of everything registered. `ScopeStore` keeps
 * the handle it cached, so `upgradeScope(stores.scopes.open("acme"), [m])` serves later `open` calls.
 */

function checked(registered: readonly Migration[], extra: readonly Migration[]): Migration[] {
  const latest = latestVersion(registered);
  for (const m of extra) {
    if (m.version <= latest) throw new RangeError(`migration ${String(m.version)} is not above the registered ${String(latest)}`);
  }
  if (new Set(extra.map((m) => m.version)).size !== extra.length) throw new RangeError("duplicate migration version");
  return [...registered, ...extra];
}

function refuseCreate(): never {
  throw new Error("upgrade needs a migrated file, not an empty one");
}

/** Runs `extra` on an open scope file that holds the registered migrations. */
export function upgradeScope(db: Db, extra: readonly Migration[]): void {
  migrate(db, checked(scopeMigrations, extra), refuseCreate);
}

/** Runs `extra` on an open `ops` file that holds the registered migrations. */
export function upgradeOps(db: Db, extra: readonly Migration[]): void {
  migrate(db, checked(opsMigrations, extra), refuseCreate);
}

/** A fresh scope file with everything registered plus `extra`; the caller closes it. */
export function scopeDbWith(extra: readonly Migration[], scope = "acme"): Db {
  const db = openConnection(join(tempDir("groundnote-migrate-with-"), `${scope}.sqlite`), { mustExist: false });
  migrate(db, checked(scopeMigrations, extra), (version) => {
    db.prepare("INSERT INTO meta (singleton, scope, schema_version, created_at) VALUES (1, ?, ?, ?)").run(scope, version, new Date(0).toISOString());
  });
  return db;
}

/** A fresh `ops` file with everything registered plus `extra`; the caller closes it. */
export function opsDbWith(extra: readonly Migration[]): Db {
  const db = openConnection(join(tempDir("groundnote-migrate-with-"), "ops.sqlite"), { mustExist: false });
  migrate(db, checked(opsMigrations, extra), (version) => {
    db.prepare("INSERT INTO meta (singleton, schema_version, created_at) VALUES (1, ?, ?)").run(version, new Date(0).toISOString());
  });
  return db;
}
