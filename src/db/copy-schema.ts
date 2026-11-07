import { openInMemory, openUntrusted, type Db } from "./connection.js";
import { LEDGER_SQL, type Migration } from "./migrate.js";
import { scopeMigrations } from "./migrations/scope/index.js";

/** A copy whose schema is not one the migrations produce; the message counts per type and names nothing out of the file. */
export class CopySchemaUnexpected extends Error {
  constructor(detail: string) {
    super(detail);
    this.name = "CopySchemaUnexpected";
  }
}

interface SchemaObject {
  type: string;
  name: string;
  tbl_name: string;
  sql: string | null;
}

/** What the `type` column of `sqlite_master` may hold; the parser goes by the SQL, so `TRIGGER` still runs as a trigger. */
const KNOWN_TYPES: ReadonlySet<string> = new Set(["table", "index", "trigger", "view"]);

const master = (db: Db): SchemaObject[] => db.prepare("SELECT type, name, tbl_name, sql FROM sqlite_master").all() as SchemaObject[];

/** Everything by its exact row: a trigger, view or index is code that runs, and a column of a table can hold what a replay never clears. */
const identity = (object: SchemaObject): string => `${object.type}\0${object.name}\0${object.tbl_name}\0${object.sql ?? ""}`;

const LEDGER_ROW = identity({ type: "table", name: "schema_applied", tbl_name: "schema_applied", sql: LEDGER_SQL });

const fresh = new Map<readonly Migration[], Map<number, ReadonlySet<string>>>();

/** What fresh migrations of a file family up to `version` produce. */
function expectedAt(family: readonly Migration[], version: number): ReadonlySet<string> {
  const versions = fresh.get(family) ?? new Map<number, ReadonlySet<string>>();
  fresh.set(family, versions);
  const known = versions.get(version);
  if (known !== undefined) return known;
  const memory = openInMemory();
  try {
    for (const migration of family) {
      if (migration.version > version) continue;
      if (migration.build !== undefined) memory.exec(migration.build(memory));
      memory.exec(migration.sql);
    }
    const expected = new Set(master(memory).map(identity));
    versions.set(version, expected);
    return expected;
  } finally {
    memory.close();
  }
}

function differing(objects: readonly SchemaObject[]): string {
  const counts = new Map<string, number>();
  for (const { type } of objects) {
    // The column is text out of the file: it never reaches a report.
    const named = KNOWN_TYPES.has(type) ? type : "other";
    counts.set(named, (counts.get(named) ?? 0) + 1);
  }
  return [...counts].map(([type, n]) => `${String(n)} ${type}`).sort().join(", ");
}

/**
 * Compares the schema of a file that is not the live one with its own `schema_version` (docs/redaction.md
 * section 7); the problem as text, `null` when there is none. Reads `sqlite_master` and `meta` only.
 * `family` is the migration list of the file: a scope file unless the caller says otherwise.
 */
export function copySchemaProblem(db: Db, family: readonly Migration[] = scopeMigrations): string | null {
  const objects = master(db);
  if (!objects.some((object) => object.type === "table" && object.name === "meta")) return "schema-unexpected: no meta table";
  const row = db.prepare("SELECT schema_version FROM meta WHERE singleton = 1").get() as { schema_version: unknown } | undefined;
  const version = row?.schema_version;
  if (typeof version !== "number" || !family.some((migration) => migration.version === version)) return "schema-unexpected: unknown schema_version";
  const expected = expectedAt(family, version);
  // The runner's ledger exists from its first run on, so a file of an older release has none; another shape of it is no ledger.
  const compared = objects.filter((object) => identity(object) !== LEDGER_ROW);
  const present = new Set(compared.map(identity));
  const extra = compared.filter((object) => !expected.has(identity(object)));
  const absent = expected.size - [...expected].filter((key) => present.has(key)).length;
  if (extra.length === 0 && absent === 0) return null;
  return `schema-unexpected: ${extra.length === 0 ? "no extra object" : `extra or changed: ${differing(extra)}`}, ${String(absent)} missing`;
}

/** The same on a read-only handle of its own, for the step before a writing open. */
export function copySchemaProblemOf(path: string): string | null {
  const db = openUntrusted(path);
  try {
    return copySchemaProblem(db);
  } finally {
    db.close();
  }
}
