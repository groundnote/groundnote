import { afterEach, describe, expect, it } from "vitest";
import type { Db } from "../../../src/db/connection.js";
import { REDACTION_COLUMNS, redactionSql } from "../../../src/db/redaction-columns.js";
import { redactionTargetsContract } from "../../fixtures/contracts/conformance.js";
import { scopeDbWith } from "../../helpers/migrate-with.js";
import { KindRedactionTargets } from "../../../src/domain/kinds/redaction.js";

const open: Db[] = [];
function db(): Db {
  const handle = scopeDbWith([]);
  open.push(handle);
  return handle;
}
afterEach(() => {
  for (const handle of open.splice(0)) handle.close();
});

const compact = (sql: string): string => sql.replace(/\s+/g, " ").replace(/\( /g, "(").replace(/ \)/g, ")").trim();

function stored(handle: Db, name: string): string {
  return (handle.prepare("SELECT sql FROM sqlite_master WHERE name = ?").get(name) as { sql: string }).sql;
}

describe("scope migration 0012", () => {
  redactionTargetsContract(() => new KindRedactionTargets());

  it("adds details and reading behind the columns of phase 1", () => {
    const handle = db();
    const names = handle.prepare("SELECT name FROM pragma_table_info('rule_version')").all() as { name: string }[];
    expect(names.map((n) => n.name).slice(-3)).toEqual(["expires_on", "details", "reading"]);
  });

  it("ends in what the generator says for the registry", () => {
    const handle = db();
    const sql = redactionSql(REDACTION_COLUMNS);
    expect(compact(stored(handle, "rule_version_redaction_only"))).toBe(compact(sql.updateGuards.rule_version_redaction_only ?? ""));
    expect(compact(stored(handle, "redaction_apply"))).toBe(compact(sql.apply));
  });
});
