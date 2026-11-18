import fc from "fast-check";
import { afterAll, describe, expect, it, vi } from "vitest";
import type { Db } from "../../src/db/connection.js";
import {
  REDACTED_ADDRESS,
  REDACTED_RESULTS,
  REDACTED_TEXT,
  REDACTION_COLUMNS,
  type RedactionColumn,
  type RedactionRule,
  type TargetKind,
} from "../../src/db/redaction-columns.js";
import { insert, jamieSource, ruleRow, version } from "../support/db.js";
import {
  addEntity,
  allRows,
  entityVersion,
  MAIL,
  MAIL_NO_AUTH,
  nextEntityVersion,
  nextRuleVersion,
  redactionScope,
  rolledBack,
  TARGETS,
  tombstone,
  type Row,
} from "../support/redaction.js";

// Property tests P1 to P5 and P7 of docs/redaction.md 3.5 against the real migrations and pragmas.
// One file per describe; every run works inside a savepoint it rolls back. All data is invented.

vi.setConfig({ testTimeout: 60_000 });

const AT = "2026-11-06T12:00:00Z";
const RUNS = { numRuns: 300 };

interface Column {
  name: string;
  type: string;
  pk: number;
}

const files: Db[] = [];

function scope(): Db {
  const db = redactionScope();
  files.push(db);
  return db;
}

afterAll(() => {
  for (const db of files) db.close();
});

/** Tables with an append-only guard, read from the file; `meta` keeps its own rule (schema_version moves). */
function appendOnlyTables(db: Db): string[] {
  const rows = db.prepare("SELECT tbl_name AS t FROM sqlite_master WHERE type = 'trigger' AND name LIKE '%\\_no\\_delete' ESCAPE '\\'").all() as { t: string }[];
  return rows.map((r) => r.t).sort();
}

function columnsOf(db: Db, table: string): Column[] {
  return db.prepare(`PRAGMA table_xinfo("${table}")`).all() as Column[];
}

function whereRow(db: Db, table: string, row: Row): { sql: string; values: (string | number | null)[] } {
  const keys = columnsOf(db, table).filter((c) => c.pk > 0).map((c) => c.name);
  return { sql: keys.map((k) => `"${k}" IS ?`).join(" AND "), values: keys.map((k) => row[k] ?? null) };
}

function pick<T>(list: readonly T[], index: number): T {
  const item = list[index % list.length];
  if (item === undefined) throw new Error("empty list");
  return item;
}

function failure(run: () => unknown): string | null {
  try {
    run();
    return null;
  } catch (error) {
    return (error as Error).message;
  }
}

function kindOf(target: string): TargetKind {
  return target.slice(0, target.indexOf("/")) as TargetKind;
}

/** `redact(OLD)` of section 3.2, written independently of the generator: the oracle of P2. */
function redactedValue(rule: RedactionRule, old: string | number | null): string | number | null {
  switch (rule) {
    case "NULLIFY":
      return null;
    case "MARK":
      return old === null ? null : REDACTED_TEXT;
    case "EMPTY_ARRAY":
      return "[]";
    case "EMPTY":
      return old === null ? null : "";
    case "ADDRESS":
      return REDACTED_ADDRESS;
    case "RESULTS":
      return REDACTED_RESULTS;
  }
}

function redactRow(row: Row, columns: readonly RedactionColumn[], kind: TargetKind): Row {
  const out: Row = { ...row };
  for (const column of columns) {
    const rule = column.removedBy?.[kind];
    if (rule !== undefined) out[column.name] = redactedValue(rule, row[column.name] ?? null);
  }
  return out;
}

/** Every table, FTS5 shadow tables and internal bookkeeping too, hex for blobs. */
function snapshot(db: Db): Map<string, unknown[]> {
  const tables = (db.prepare("PRAGMA table_list").all() as { schema: string; name: string; type: string }[])
    .filter((t) => t.schema === "main" && (t.type === "table" || t.type === "shadow"));
  return new Map(
    tables.map((t) => [
      t.name,
      (db.prepare(`SELECT * FROM "${t.name}"`).all() as Record<string, unknown>[]).map((row) =>
        Object.fromEntries(Object.entries(row).map(([k, v]) => [k, Buffer.isBuffer(v) ? v.toString("hex") : v])),
      ),
    ]),
  );
}

function expectedAfter(db: Db, target: string, before: Map<string, unknown[]>): Map<string, unknown[]> {
  const expected = new Map(before);
  const kind = kindOf(target);
  for (const entry of REDACTION_COLUMNS) {
    const covers = entry.covers[kind];
    if (covers === undefined) continue;
    // With every column, so this scans in the order of `snapshot`; a covering index would not.
    const covered = db.prepare(`SELECT *, (${covers("@t", "")}) AS c FROM "${entry.table}"`).all({ t: target }) as { c: number }[];
    const rows = before.get(entry.table) as Row[];
    expected.set(entry.table, rows.map((row, i) => (covered[i]?.c === 1 ? redactRow(row, entry.columns, kind) : row)));
  }
  return expected;
}

describe("P1 no update reaches a committed row", () => {
  const db = scope();
  tombstone(db, "source/jamie:m2");
  const tables = appendOnlyTables(db).filter((t) => t !== "meta");

  it("covers every registry table and the tombstones", () => {
    for (const entry of REDACTION_COLUMNS) expect(tables).toContain(entry.table);
    expect(tables).toEqual(expect.arrayContaining(["rule", "entity", "redaction", "redaction_seal", "classification", "secret_finding"]));
  });

  const SAME = Symbol("same");
  const value = fc.oneof(
    fc.constantFrom<string | number | null | typeof SAME>(SAME, null, REDACTED_TEXT, REDACTED_ADDRESS, REDACTED_RESULTS, "[]", "", 0, 1, AT),
    fc.string({ maxLength: 40 }),
  );
  const update = fc.record({
    table: fc.constantFrom(...tables),
    row: fc.nat(),
    picks: fc.array(fc.record({ column: fc.nat(), value }), { minLength: 1, maxLength: 8 }),
    redacted: fc.subarray([...TARGETS], { maxLength: 3 }),
  });

  /**
   * The columns an update changes as the guards see it: they compare `NEW.c IS OLD.c` after the column's affinity,
   * so `'1'` on an INTEGER column holding 1 changes nothing. SQLite decides it against the row, before the update runs.
   */
  function changedColumns(table: string, row: Row, next: Map<string, unknown>): Set<string> {
    const where = whereRow(db, table, row);
    const changes = (column: string, value: unknown): boolean =>
      (db.prepare(`SELECT ? IS "${column}" AS same FROM "${table}" WHERE ${where.sql}`).get(value, ...where.values) as { same: number }).same !== 1;
    return new Set([...next.entries()].filter(([column, value]) => changes(column, value)).map(([column]) => column));
  }

  const onlyChanges = (changed: ReadonlySet<string>, free: readonly string[]): boolean => [...changed].every((column) => free.includes(column));

  /** The one allowed update on history: only `valid_to` of an open link, from NULL to a value. */
  function isEndOnce(table: string, row: Row, next: Map<string, unknown>, changed: ReadonlySet<string>): boolean {
    if (table !== "link" || row.valid_to !== null) return false;
    const end = next.get("valid_to");
    if (end === undefined || end === null) return false;
    return onlyChanges(changed, ["valid_to"]);
  }

  const after = (row: Row, next: Map<string, unknown>, column: string): unknown => (next.has(column) ? next.get(column) : row[column]);

  /**
   * The other allowed update: a person decides an open move request once, and its request text stays. Once an end
   * of the request (entity, from or to parent) is redacted, the person's words are stored only as the marker
   * (docs/redaction.md section 2), so a decision reason other than NULL or the marker is refused. A request to a
   * redacted parent can only be declined (scope 0049), one on a redacted entity is no longer decided (scope 0050).
   */
  function isDecideOnce(table: string, row: Row, next: Map<string, unknown>, changed: ReadonlySet<string>, tombstoned: ReadonlySet<string>): boolean {
    if (table !== "move_request" || row.status !== "open") return false;
    const status = next.get("status");
    const decided = ["status", "decided_by", "decided_by_identity", "decided_at", "decision_reason", "new_version"];
    const words = after(row, next, "decision_reason");
    const isRedacted = (end: Row[string] | undefined): boolean => end !== null && tombstoned.has(`entity/${String(end)}`);
    const endRedacted = [row.entity_id, row.from_parent, row.to_parent].some(isRedacted);
    const wordsAllowed = words === null || words === REDACTED_TEXT || !endRedacted;
    const statusAllowed = (status === "declined" || !isRedacted(row.to_parent)) && !isRedacted(row.entity_id);
    return status !== undefined && status !== "open" && wordsAllowed && statusAllowed && onlyChanges(changed, decided);
  }

  /** An update of one row by column name, in the shape the property draws: column and row are looked up, not fixed. */
  function byName(table: string, id: string, redacted: readonly string[], values: Record<string, string>): { table: string; row: number; picks: { column: number; value: string }[]; redacted: string[] } {
    const columns = columnsOf(db, table).map((c) => c.name);
    const row = allRows(db, table).findIndex((r) => r.id === id);
    return { table, row, picks: Object.entries(values).map(([name, value]) => ({ column: columns.indexOf(name), value })), redacted: [...redacted] };
  }

  const decline = { status: "declined", decided_by: "person:1", decided_by_identity: "anna@example.org", decided_at: AT };
  // Checked on every run besides the random ones. First the counterexample of seed -1556489636 (an invalid status
  // with words on a request whose entity is redacted), a decline with words and one with the marker, each with one
  // end redacted. Then allowed updates that write a frame column as text the column's affinity turns into the number
  // the row holds: `'1'` and `' 1'` on INTEGER columns of the open request, `'0.7'` on the REAL confidence of an open link.
  // In between, an apply and a decline with the marker on a request whose target parent is redacted (scope 0049),
  // and the same two on a request whose entity is redacted (scope 0050).
  const examples: [ReturnType<typeof byName>][] = [
    [byName("move_request", "acme-q0001", ["entity/acme-e0004"], { status: "", decision_reason: "" })],
    [byName("move_request", "acme-q0001", ["entity/acme-e0001"], { ...decline, decision_reason: "bleibt" })],
    [byName("move_request", "acme-q0001", ["entity/acme-e0003"], { ...decline, decision_reason: REDACTED_TEXT })],
    [byName("move_request", "acme-q0001", ["entity/acme-e0001"], { ...decline, status: "applied", new_version: "2", decision_reason: REDACTED_TEXT })],
    [byName("move_request", "acme-q0001", ["entity/acme-e0001"], { ...decline, decision_reason: REDACTED_TEXT })],
    [byName("move_request", "acme-q0001", ["entity/acme-e0004"], { ...decline, status: "applied", new_version: "2", decision_reason: REDACTED_TEXT })],
    [byName("move_request", "acme-q0001", ["entity/acme-e0004"], { ...decline, decision_reason: REDACTED_TEXT })],
    [byName("move_request", "acme-q0001", [], { ...decline, decision_reason: "bleibt", base_version: "1" })],
    [byName("move_request", "acme-q0001", [], { ...decline, decision_reason: "bleibt", subtree_size: " 1" })],
    [byName("link", "acme-l0001", [], { valid_to: AT, confidence: "0.7" })],
  ];

  /** Package identity (0014): an open identifier is ended once, with who ended it, and nothing else of it changes. */
  function isIdentifierEndOnce(table: string, row: Row, next: Map<string, unknown>, changed: ReadonlySet<string>): boolean {
    if (table !== "entity_identifier" || row.valid_until !== null) return false;
    return after(row, next, "valid_until") !== null && after(row, next, "ended_by") !== null && onlyChanges(changed, ["valid_until", "ended_by"]);
  }

  /** Package identity (0014): an open hold moves its clock forward and is settled once; a settled one never changes. */
  function isHoldOpen(table: string, row: Row, next: Map<string, unknown>, changed: ReadonlySet<string>): boolean {
    if (table !== "relation_hold" || row.settled_at !== null) return false;
    const clock = after(row, next, "clock_from");
    return typeof clock === "string" && clock >= String(row.clock_from) && onlyChanges(changed, ["clock_from", "settled_at", "outcome"]);
  }

  /** The value an INTEGER column stores for `value`, by the column affinity itself rather than a copy of its rules. */
  function asInteger(value: unknown): unknown {
    db.exec("CREATE TEMP TABLE IF NOT EXISTS affinity_probe (v INTEGER)");
    db.prepare("DELETE FROM affinity_probe").run();
    db.prepare("INSERT INTO affinity_probe (v) VALUES (?)").run(value);
    return db.prepare("SELECT v FROM affinity_probe").pluck().get();
  }

  /**
   * Trust asks (0052): an open ask is closed once, and a decision it names is a person's decision of the same rule whose
   * kind matches the outcome (`confirm`/`review` → `confirmed`, `reject`/`revoke` → `rejected`); a closed ask never changes.
   */
  function isAskCloseOnce(table: string, row: Row, next: Map<string, unknown>, changed: ReadonlySet<string>): boolean {
    if (table !== "trust_ask" || row.closed_at !== null) return false;
    if (after(row, next, "closed_at") === null || !onlyChanges(changed, ["closed_at", "closed_by", "outcome", "decision_id"])) return false;
    const decision = after(row, next, "decision_id");
    if (decision === null) return true;
    const text = (column: string): string | null => {
      const value = after(row, next, column);
      return typeof value === "string" ? value : typeof value === "number" ? value.toString() : null;
    };
    const kinds = { confirmed: ["confirm", "review"], rejected: ["reject", "revoke"] }[text("outcome") ?? ""] ?? [];
    return db
      .prepare("SELECT 1 FROM decision WHERE id IS ? AND rule_id = ? AND decided_by IS ? AND kind IN (SELECT value FROM json_each(?))")
      .get(asInteger(decision), row.rule_id, text("closed_by"), JSON.stringify(kinds)) !== undefined;
  }

  it("aborts with append-only, whatever the columns and values, the redacted values included", () => {
    fc.assert(
      fc.property(update, (u) => {
        rolledBack(db, () => {
          for (const target of u.redacted) {
            if (target !== "source/jamie:m2") tombstone(db, target);
          }
          const tombstoned = new Set((db.prepare("SELECT target FROM redaction").all() as { target: string }[]).map((r) => r.target));
          const columns = columnsOf(db, u.table);
          const rows = allRows(db, u.table);
          const row = pick(rows, u.row);
          const next = new Map<string, unknown>();
          for (const choice of u.picks) {
            const column = pick(columns, choice.column);
            // A rowid alias refuses a non-integer before any trigger runs: no write either way.
            const integerOnly = column.pk > 0 && column.type === "INTEGER" && typeof choice.value !== "number" && choice.value !== SAME;
            next.set(column.name, choice.value === SAME ? (row[column.name] ?? null) : integerOnly ? 1 : choice.value);
          }
          const changed = changedColumns(u.table, row, next);
          const allowed = isEndOnce(u.table, row, next, changed) || isDecideOnce(u.table, row, next, changed, tombstoned) || isIdentifierEndOnce(u.table, row, next, changed) || isHoldOpen(u.table, row, next, changed) || isAskCloseOnce(u.table, row, next, changed);
          const names = [...next.keys()];
          const where = whereRow(db, u.table, row);
          const statement = db.prepare(`UPDATE "${u.table}" SET ${names.map((n) => `"${n}" = ?`).join(", ")} WHERE ${where.sql}`);
          const error = failure(() => statement.run(...names.map((n) => next.get(n)), ...where.values));
          if (allowed) {
            // Allowed by the guard; only the column's own constraints may still refuse the value: a CHECK,
            // or NOT NULL for a NULL status, which the guard's `NEW.status <> 'open'` lets through as unknown.
            if (error !== null) {
              expect(error).toMatch(/CHECK|NOT NULL constraint failed: move_request\.status/);
              expect(allRows(db, u.table)).toEqual(rows);
            }
            return;
          }
          expect(error).toBe("append-only");
          expect(allRows(db, u.table)).toEqual(rows);
        });
      }),
      { ...RUNS, examples },
    );
  });

  it("the end-once of a link passes, also on a redacted link, and only once", () => {
    rolledBack(db, () => {
      tombstone(db, "link/acme-l0001");
      db.prepare("UPDATE link SET valid_to = ? WHERE id = 'acme-l0001'").run(AT);
      expect(db.prepare("SELECT reason, evidence, valid_to FROM link WHERE id = 'acme-l0001'").get()).toEqual({ reason: REDACTED_TEXT, evidence: null, valid_to: AT });
      expect(failure(() => db.prepare("UPDATE link SET valid_to = ? WHERE id = 'acme-l0001'").run("2026-11-07T12:00:00Z"))).toBe("append-only");
    });
  });
});

describe("P1 a move request to a redacted parent can only be declined (scope 0049)", () => {
  const db = scope();
  const decided = "decided_by = 'person:1', decided_by_identity = 'anna@example.org', decided_at = ?";
  const apply = db.prepare(`UPDATE move_request SET status = 'applied', ${decided}, new_version = 2 WHERE id = 'acme-q0001'`);
  const decline = db.prepare(`UPDATE move_request SET status = 'declined', ${decided}, decision_reason = ? WHERE id = 'acme-q0001'`);
  const status = (): unknown => db.prepare("SELECT status FROM move_request WHERE id = 'acme-q0001'").pluck().get();

  it("an apply aborts with append-only once the target parent is redacted", () => {
    rolledBack(db, () => {
      tombstone(db, "entity/acme-e0001");
      expect(failure(() => apply.run(AT))).toBe("append-only");
      expect(status()).toBe("open");
    });
  });

  it("a decline with the marker passes on a redacted target parent, one with words does not", () => {
    rolledBack(db, () => {
      tombstone(db, "entity/acme-e0001");
      expect(failure(() => decline.run(AT, "bleibt"))).toBe("append-only");
      expect(failure(() => decline.run(AT, REDACTED_TEXT))).toBeNull();
      expect(status()).toBe("declined");
    });
  });

  it("an apply still passes when only the source parent is redacted", () => {
    rolledBack(db, () => {
      tombstone(db, "entity/acme-e0003");
      expect(failure(() => apply.run(AT))).toBeNull();
      expect(status()).toBe("applied");
    });
  });
});

describe("P1 a move request on a redacted entity is no longer decided (scope 0050)", () => {
  const db = scope();
  const decided = "decided_by = 'person:1', decided_by_identity = 'anna@example.org', decided_at = ?";
  const apply = db.prepare(`UPDATE move_request SET status = 'applied', ${decided}, new_version = 2, decision_reason = ? WHERE id = 'acme-q0001'`);
  const decline = db.prepare(`UPDATE move_request SET status = 'declined', ${decided}, decision_reason = ? WHERE id = 'acme-q0001'`);
  const request = (): unknown => db.prepare("SELECT status, reason FROM move_request WHERE id = 'acme-q0001'").get();

  it("the redaction marks the request text and leaves it open", () => {
    rolledBack(db, () => {
      tombstone(db, "entity/acme-e0004");
      expect(request()).toEqual({ status: "open", reason: REDACTED_TEXT });
    });
  });

  it("an apply aborts with append-only once the entity is redacted, with the marker or without words", () => {
    rolledBack(db, () => {
      tombstone(db, "entity/acme-e0004");
      expect(failure(() => apply.run(AT, REDACTED_TEXT))).toBe("append-only");
      expect(failure(() => apply.run(AT, null))).toBe("append-only");
      expect(request()).toEqual({ status: "open", reason: REDACTED_TEXT });
    });
  });

  it("a decline aborts with append-only once the entity is redacted, with the marker or without words", () => {
    rolledBack(db, () => {
      tombstone(db, "entity/acme-e0004");
      expect(failure(() => decline.run(AT, REDACTED_TEXT))).toBe("append-only");
      expect(failure(() => decline.run(AT, null))).toBe("append-only");
      expect(request()).toEqual({ status: "open", reason: REDACTED_TEXT });
    });
  });
});

describe("P1 for package identity (0014)", () => {
  const db = scope();

  it("an identifier is ended once, and a second end is refused", () => {
    rolledBack(db, () => {
      db.prepare("UPDATE entity_identifier SET valid_until = ?, ended_by = 'person:1' WHERE id = 'acme-i0001'").run(AT);
      expect(failure(() => db.prepare("UPDATE entity_identifier SET valid_until = ?, ended_by = 'person:2' WHERE id = 'acme-i0001'").run("2026-11-07T12:00:00Z"))).toBe("append-only");
    });
  });

  it("a hold is settled once, and a second settle or a clock after it is refused", () => {
    rolledBack(db, () => {
      db.prepare("UPDATE relation_hold SET clock_from = ? WHERE link_id = 'acme-l0002'").run("2026-11-06T13:00:00Z");
      db.prepare("UPDATE relation_hold SET settled_at = ?, outcome = 'adopted' WHERE link_id = 'acme-l0002'").run(AT);
      expect(failure(() => db.prepare("UPDATE relation_hold SET settled_at = ?, outcome = 'person' WHERE link_id = 'acme-l0002'").run("2026-11-07T12:00:00Z"))).toBe("append-only");
      expect(failure(() => db.prepare("UPDATE relation_hold SET clock_from = ? WHERE link_id = 'acme-l0002'").run("2026-11-07T12:00:00Z"))).toBe("append-only");
    });
  });
});

describe("P2 the apply trigger changes exactly the covered rows", () => {
  const db = scope();

  it("every covered row equals redact(OLD), everything else is byte-identical, no row count moves", () => {
    fc.assert(
      fc.property(
        fc.shuffledSubarray([...TARGETS], { minLength: 1, maxLength: 5 }),
        fc.constantFrom("erasure-request", "confidential", "capture-error", "other"),
        (targets, category) => {
          rolledBack(db, () => {
            for (const target of targets) {
              const before = snapshot(db);
              const expected = expectedAfter(db, target, before);
              tombstone(db, target, category);
              const after = snapshot(db);
              const added = new Set(["redaction", "redaction_seal"]);
              for (const [table, rows] of after) {
                if (added.has(table)) expect(rows, table).toHaveLength((before.get(table) ?? []).length + 1);
                else expect(rows, table).toEqual(expected.get(table));
              }
            }
          });
        },
      ),
      { numRuns: 100 },
    );
  });

  it("removes the text of every table of section 2", () => {
    rolledBack(db, () => {
      tombstone(db, `source/${MAIL}`);
      expect(db.prepare("SELECT title, sender, link, excerpt, fulltext_sha256 FROM source WHERE id = ?").get(MAIL)).toEqual({ title: REDACTED_TEXT, sender: null, link: null, excerpt: REDACTED_TEXT, fulltext_sha256: "" });
      expect(db.prepare("SELECT filename, external, text FROM source_attachment WHERE source_id = ?").get(MAIL)).toEqual({ filename: REDACTED_TEXT, external: null, text: REDACTED_TEXT });
      expect(db.prepare("SELECT from_address, authentication_results FROM source_auth WHERE source_id = ?").get(MAIL)).toEqual({ from_address: REDACTED_ADDRESS, authentication_results: REDACTED_RESULTS });
      const cited = db.prepare("SELECT statement, quote, speaker, source_link FROM rule_version WHERE rule_id = 'acme-0002'").get() as Row;
      expect(cited).toMatchObject({ quote: REDACTED_TEXT, speaker: null, source_link: null });
      expect(cited.statement).not.toBe(REDACTED_TEXT);

      tombstone(db, "source/jamie:m1");
      expect(db.prepare("SELECT speaker, text FROM source_segment WHERE source_id = 'jamie:m1' AND n = 1").get()).toEqual({ speaker: null, text: REDACTED_TEXT });
      expect(db.prepare("SELECT text FROM source_attachment WHERE source_id = 'jamie:m1' AND n = 2").get()).toEqual({ text: null });

      tombstone(db, "rule/acme-0004");
      expect(db.prepare("SELECT DISTINCT statement, quote, relations, keywords, reason FROM rule_version WHERE rule_id = 'acme-0004'").all()).toEqual([{ statement: REDACTED_TEXT, quote: REDACTED_TEXT, relations: "[]", keywords: "[]", reason: REDACTED_TEXT }]);
      expect(db.prepare("SELECT reason FROM decision WHERE rule_id = 'acme-0004'").get()).toEqual({ reason: REDACTED_TEXT });

      tombstone(db, "entity/acme-e0002");
      expect(db.prepare("SELECT DISTINCT name, aliases, evidence, reason FROM entity_version WHERE id = 'acme-e0002'").all()).toEqual([{ name: REDACTED_TEXT, aliases: "[]", evidence: null, reason: REDACTED_TEXT }]);
      expect(db.prepare("SELECT reason FROM review WHERE target = 'entity/acme-e0002@1'").get()).toEqual({ reason: REDACTED_TEXT });

      tombstone(db, "link/acme-l0002");
      expect(db.prepare("SELECT reason, evidence FROM link WHERE id = 'acme-l0002'").get()).toEqual({ reason: null, evidence: null });
    });
  });

  it("a NULL reason of a decision or review stays NULL", () => {
    rolledBack(db, () => {
      tombstone(db, "rule/acme-0001");
      expect(db.prepare("SELECT reason FROM decision WHERE rule_id = 'acme-0001'").get()).toEqual({ reason: null });
      tombstone(db, "entity/acme-e0001");
      expect(db.prepare("SELECT reason FROM review WHERE target = 'entity/acme-e0001@1'").get()).toEqual({ reason: null });
    });
  });

  it("a tombstone of entity acme-e000 reaches neither acme-e0001 nor its reviews", () => {
    rolledBack(db, () => {
      const before = allRows(db, "review");
      tombstone(db, "entity/acme-e000");
      expect(allRows(db, "review")).toEqual(before);
    });
  });
});

describe("P3 no delete, replace or upsert", () => {
  const db = scope();
  tombstone(db, "source/jamie:m2");
  const tables = appendOnlyTables(db);

  function forbidden(table: string, row: Row): (() => unknown)[] {
    const columns = Object.keys(row);
    const list = columns.map((c) => `"${c}"`).join(", ");
    const marks = columns.map((c) => `@${c}`).join(", ");
    const nonKey = columnsOf(db, table).find((c) => c.pk === 0)?.name ?? columns[0];
    const where = whereRow(db, table, row);
    return [
      () => db.prepare(`DELETE FROM "${table}" WHERE ${where.sql}`).run(...where.values),
      () => db.prepare(`INSERT OR REPLACE INTO "${table}" (${list}) VALUES (${marks})`).run(row),
      () => db.prepare(`INSERT INTO "${table}" (${list}) VALUES (${marks}) ON CONFLICT DO UPDATE SET "${String(nonKey)}" = excluded."${String(nonKey)}"`).run(row),
    ];
  }

  it("all three abort on every append-only table and leave it unchanged", () => {
    expect(tables).toContain("meta");
    for (const table of tables) {
      const rows = allRows(db, table);
      expect(rows.length, table).toBeGreaterThan(0);
      for (const statement of forbidden(table, pick(rows, 0))) {
        expect(failure(statement), table).not.toBeNull();
        expect(allRows(db, table), table).toEqual(rows);
      }
    }
  });

  /** A temp trigger that runs while the tombstone is still open, after all content changed. */
  function duringApply(body: string, target: string): string | null {
    return rolledBack(db, () => {
      db.exec(`CREATE TEMP TRIGGER probe BEFORE INSERT ON redaction_seal BEGIN ${body}; END`);
      const error = failure(() => {
        tombstone(db, target);
      });
      return error;
    });
  }

  it("the probe itself does not break a redaction", () => {
    expect(duringApply("SELECT 1", "rule/acme-0001")).toBeNull();
  });

  it("all three abort while a redaction is applied, and the whole redaction rolls back", () => {
    fc.assert(
      fc.property(fc.constantFrom(...tables), fc.constantFrom(...TARGETS.filter((t) => t !== "source/jamie:m2")), (table, target) => {
        const before = snapshot(db);
        const nonKey = columnsOf(db, table).find((c) => c.pk === 0)?.name ?? pick(columnsOf(db, table), 0).name;
        for (const body of [
          `DELETE FROM "${table}"`,
          `INSERT OR REPLACE INTO "${table}" SELECT * FROM "${table}"`,
          `INSERT INTO "${table}" SELECT * FROM "${table}" WHERE true ON CONFLICT DO UPDATE SET "${nonKey}" = excluded."${nonKey}"`,
        ]) {
          expect(duringApply(body, target), `${table}: ${body}`).not.toBeNull();
          expect(snapshot(db)).toEqual(before);
        }
      }),
      { numRuns: 100 },
    );
  });

  it("an update outside the rule of the table aborts while a redaction is applied", () => {
    expect(duringApply("UPDATE source SET feeder = 'other' WHERE id = 'jamie:m1'", "source/jamie:m1")).toBe("append-only");
    expect(duringApply("UPDATE rule_version SET statement = 'Some other statement.' WHERE rule_id = 'acme-0001'", "source/jamie:m1")).toBe("append-only");
    expect(duringApply(`UPDATE source SET title = '${REDACTED_TEXT}' WHERE id = 'jamie:m1'`, "rule/acme-0002")).toBe("append-only");
  });
});

describe("P4 tombstones", () => {
  const db = scope();
  const row = (target: string, seq = 90): Row => ({ seq, id: `acme-t${String(seq).padStart(4, "0")}`, target, category: "other", decided_by: "person:1", decided_by_identity: "anna@example.org", redacted_at: AT });

  it("a second tombstone for the same target fails, whatever its seq and category", () => {
    fc.assert(
      fc.property(fc.constantFrom(...TARGETS), fc.integer({ min: 2, max: 9000 }), (target, seq) => {
        rolledBack(db, () => {
          tombstone(db, target);
          expect(failure(() => insert(db, "redaction", row(target, seq)))).toMatch(/UNIQUE/);
        });
      }),
      { numRuns: 50 },
    );
  });

  it("a seal without tombstone fails", () => {
    expect(failure(() => insert(db, "redaction_seal", { redaction_seq: 77 }))).toMatch(/FOREIGN KEY/);
  });

  it("redaction_open is empty after every statement", () => {
    fc.assert(
      fc.property(fc.shuffledSubarray([...TARGETS], { minLength: 1 }), (targets) => {
        rolledBack(db, () => {
          for (const target of targets) {
            tombstone(db, target);
            expect(db.prepare("SELECT * FROM redaction_open").all()).toEqual([]);
          }
        });
      }),
      { numRuns: 50 },
    );
  });

  it("refuses a versioned ref and a manual source, accepts a mail id with an @", () => {
    const id = fc.stringMatching(/^[a-z0-9-]{1,12}$/);
    fc.assert(
      fc.property(fc.constantFrom("rule", "entity", "link"), id, fc.integer({ min: 1, max: 99 }), (kind, ref, v) => {
        expect(failure(() => insert(db, "redaction", row(`${kind}/${ref}@${String(v)}`)))).toMatch(/CHECK/);
      }),
    );
    expect(failure(() => insert(db, "redaction", row("source/manual:service:1")))).toMatch(/CHECK/);
    rolledBack(db, () => {
      expect(failure(() => insert(db, "redaction", row("source/mail:<a@b>")))).toBeNull();
      expect(db.prepare("SELECT count(*) AS n FROM redaction_seal").get()).toEqual({ n: 1 });
    });
  });

  it("refuses an unknown kind, category, a non-person and an id of another scope", () => {
    expect(failure(() => insert(db, "redaction", row("attachment/jamie:m1#1")))).toMatch(/CHECK/);
    expect(failure(() => insert(db, "redaction", { ...row("rule/acme-0001"), category: "free text" }))).toMatch(/CHECK/);
    expect(failure(() => insert(db, "redaction", { ...row("rule/acme-0001"), decided_by: "service:1" }))).toMatch(/CHECK/);
    expect(failure(() => insert(db, "redaction", { ...row("rule/acme-0001"), redacted_at: "2026-11-06" }))).toMatch(/CHECK/);
    expect(failure(() => insert(db, "redaction", { ...row("rule/acme-0001"), id: "beta-t0090" }))).toBe("redaction-id-not-in-scope");
    expect(failure(() => insert(db, "redaction", { ...row("rule/acme-0001"), id: "acme-t0091" }))).toBe("redaction-id-not-in-scope");
  });

  it("a tombstone of an absent target stands and blocks the target from being created", () => {
    rolledBack(db, () => {
      tombstone(db, "source/mail:<gone@example.org>");
      expect(failure(() => insert(db, "source", jamieSource({ id: "mail:<gone@example.org>", kind: "mail", thread: "mail:<gone@example.org>", excerpt: "x" })))).toBe("redacted");
    });
  });
});

const NEW_LINK: Row = { follows_proposal: 0, seq: 9, id: "acme-l0009", type: "concerns", origin: "human", confidence: null, reason: "nennt es", evidence: null, valid_from: AT, valid_to: null, created_at: AT, created_by: "person:1" };

/** Every insert of section 3.4 with the target that must stop it; each also passes without the tombstone. */
const GUARDED_INSERTS: readonly { name: string; target: string; write: (db: Db) => void }[] = [
  { name: "a version of a redacted rule", target: "rule/acme-0002", write: (db) => insert(db, "rule_version", nextRuleVersion(db, "acme-0002", { status: "confirmed" })) },
  { name: "a new proposal citing a redacted source", target: "source/jamie:m2", write: (db) => { insert(db, "rule", ruleRow(9)); insert(db, "rule_version", version({ rule_id: "acme-0009", source_id: "jamie:m2" })); } },
  { name: "a confirm citing a redacted source", target: `source/${MAIL}`, write: (db) => insert(db, "rule_version", nextRuleVersion(db, "acme-0002", { status: "confirmed" })) },
  { name: "a proposal superseding a redacted rule", target: "rule/acme-0003", write: (db) => { insert(db, "rule", ruleRow(9)); insert(db, "rule_version", version({ rule_id: "acme-0009", supersedes: "acme-0003" })); } },
  { name: "a decision on a redacted rule", target: "rule/acme-0002", write: (db) => insert(db, "decision", { rule_id: "acme-0002", version: 1, kind: "review", origin: "grant", decided_by: "person:1", decided_by_identity: "anna@example.org", decided_at: AT, reason: null, new_version: null }) },
  { name: "a version of a redacted entity", target: "entity/acme-e0002", write: (db) => insert(db, "entity_version", nextEntityVersion(db, "acme-e0002", { change: "update", channel: "mcp", changed_by: "service:1" })) },
  { name: "a move under a redacted parent", target: "entity/acme-e0003", write: (db) => insert(db, "entity_version", nextEntityVersion(db, "acme-e0002", { change: "move", channel: "mcp", changed_by: "service:1", parent_id: "acme-e0003" })) },
  { name: "a new entity under a redacted parent", target: "entity/acme-e0003", write: (db) => { addEntity(db, 9, "acme-e0003"); } },
  { name: "a review of a redacted entity", target: "entity/acme-e0004", write: (db) => insert(db, "review", { via: "single", seq: 9, id: "acme-r0009", target: "entity/acme-e0004@1", verdict: "confirm", decided_by: "person:1", decided_by_identity: "anna@example.org", decided_at: AT, reason: null, new_version: null }) },
  { name: "a review of a redacted link", target: "link/acme-l0002", write: (db) => insert(db, "review", { via: "single", seq: 9, id: "acme-r0009", target: "link/acme-l0002", verdict: "confirm", decided_by: "person:1", decided_by_identity: "anna@example.org", decided_at: AT, reason: null, new_version: null }) },
  { name: "a link from a redacted rule", target: "rule/acme-0003", write: (db) => insert(db, "link", { follows_proposal: 0, ...NEW_LINK, from_ref: "rule/acme-0003", to_ref: "entity/acme-e0001" }) },
  { name: "a link to a redacted entity", target: "entity/acme-e0002", write: (db) => insert(db, "link", { follows_proposal: 0, ...NEW_LINK, from_ref: "rule/acme-0003", to_ref: "entity/acme-e0002" }) },
  { name: "a link from a redacted source", target: "source/jamie:m2", write: (db) => insert(db, "link", { follows_proposal: 0, ...NEW_LINK, from_ref: "source/jamie:m2", to_ref: "entity/acme-e0001" }) },
  { name: "a link from an attachment of a redacted source", target: `source/${MAIL}`, write: (db) => insert(db, "link", { follows_proposal: 0, ...NEW_LINK, from_ref: `attachment/${MAIL}#1`, to_ref: "entity/acme-e0001" }) },
  { name: "a link to an attachment of a redacted source", target: "source/jamie:m1", write: (db) => insert(db, "link", { follows_proposal: 0, ...NEW_LINK, from_ref: "entity/acme-e0001", to_ref: "attachment/jamie:m1#2" }) },
  { name: "a redacted source delivered again", target: "source/jamie:m9", write: (db) => insert(db, "source", jamieSource({ id: "jamie:m9" })) },
  { name: "a segment of a redacted source", target: "source/jamie:m2", write: (db) => insert(db, "source_segment", { source_id: "jamie:m2", n: 1, start_s: 0, speaker: null, text: "Text" }) },
  { name: "an attachment of a redacted source", target: "source/jamie:m2", write: (db) => insert(db, "source_attachment", { source_id: "jamie:m2", n: 1, filename: "a.pdf", media_type: "application/pdf", size: null, external: null, text: null, text_origin: "none" }) },
  { name: "the auth of a redacted source", target: `source/${MAIL_NO_AUTH}`, write: (db) => insert(db, "source_auth", { source_id: MAIL_NO_AUTH, from_address: "anna@example.org", authentication_results: '["dkim=pass"]' }) },
];

describe("P5 writes to redacted targets", () => {
  const db = scope();

  it.each(GUARDED_INSERTS)("$name passes without the tombstone and aborts with redacted after it", ({ target, write }) => {
    rolledBack(db, () => {
      expect(failure(() => { write(db); })).toBeNull();
    });
    rolledBack(db, () => {
      tombstone(db, target);
      expect(failure(() => { write(db); })).toBe("redacted");
    });
  });

  it("an entity keeps its place under a parent that is redacted later", () => {
    rolledBack(db, () => {
      tombstone(db, "entity/acme-e0001");
      expect(failure(() => insert(db, "entity_version", nextEntityVersion(db, "acme-e0002", { change: "update", channel: "mcp", changed_by: "service:1" })))).toBeNull();
    });
  });

  it("a tombstone blocks nothing outside its target", () => {
    rolledBack(db, () => {
      tombstone(db, "source/jamie:m2");
      expect(failure(() => insert(db, "source_segment", { source_id: "jamie:m1", n: 3, start_s: 20, speaker: null, text: "Weiter" }))).toBeNull();
      expect(failure(() => insert(db, "rule_version", nextRuleVersion(db, "acme-0003", { status: "confirmed" })))).toBeNull();
    });
  });
});

describe("P7 what stays possible after a source was redacted", () => {
  const db = scope();
  const person = { origin: "grant", decided_by: "person:1", decided_by_identity: "anna@example.org", decided_at: AT, mode: null, classification_id: null };
  const end = { status: "superseded", valid_until: "2026-11-06" };

  function decide(ruleId: string, kind: string, from: number, to: number): void {
    insert(db, "decision", { ...person, rule_id: ruleId, version: from, kind, reason: "person says so", new_version: to });
  }

  it("a reject of a proposed rule passes the unchanged rule_version_transition, a confirm aborts", () => {
    rolledBack(db, () => {
      tombstone(db, `source/${MAIL}`);
      expect(failure(() => insert(db, "rule_version", nextRuleVersion(db, "acme-0002", { status: "confirmed" })))).toBe("redacted");
      insert(db, "rule_version", nextRuleVersion(db, "acme-0002", { status: "rejected", reason: "person says so" }));
      decide("acme-0002", "reject", 1, 2);
      expect(db.prepare("SELECT status, quote, source_link FROM rule_version WHERE rule_id = 'acme-0002' AND version = 2").get()).toEqual({ status: "rejected", quote: REDACTED_TEXT, source_link: null });
    });
  });

  it("a revoke of a confirmed rule passes", () => {
    rolledBack(db, () => {
      tombstone(db, "source/jamie:m1");
      insert(db, "rule_version", nextRuleVersion(db, "acme-0001", end));
      decide("acme-0001", "revoke", 2, 3);
      expect(db.prepare("SELECT status FROM current_version WHERE rule_id = 'acme-0001'").get()).toEqual({ status: "superseded" });
    });
  });

  it("a supersede of a confirmed rule passes, with the new rule citing another source", () => {
    rolledBack(db, () => {
      tombstone(db, "source/jamie:m1");
      insert(db, "rule", ruleRow(9));
      insert(db, "rule_version", version({ rule_id: "acme-0009", source_id: "jamie:m2", supersedes: "acme-0001" }));
      insert(db, "rule_version", nextRuleVersion(db, "acme-0001", { ...end, superseded_by: "acme-0009" }));
      expect(db.prepare("SELECT superseded_by FROM current_version WHERE rule_id = 'acme-0001'").get()).toEqual({ superseded_by: "acme-0009" });
    });
  });

  it("a retract of an auto-adopted rule passes", () => {
    rolledBack(db, () => {
      insert(db, "rule", ruleRow(9));
      insert(db, "rule_version", version({ rule_id: "acme-0009", source_id: "jamie:m2" }));
      insert(db, "rule_version", version({ rule_id: "acme-0009", source_id: "jamie:m2", version: 2, status: "confirmed", changed_by: "policy@r1" }));
      const classified = insert(db, "classification", { rule_id: "acme-0009", version: 1, ruleset: "r1", mode: "autonomous", classes: "[]", exceptions: "[]", patterns: "[]", detector: "[]", sender: "internal", sender_basis: "domain", model: null, outcome: "auto", reasons: "[]", basis: "class-review:x", classified_at: AT });
      insert(db, "decision", { rule_id: "acme-0009", version: 1, kind: "confirm", origin: "auto", decided_by: "policy@r1", decided_by_identity: null, decided_at: AT, reason: null, new_version: 2, mode: "autonomous", classification_id: Number(classified.lastInsertRowid) });
      tombstone(db, "source/jamie:m2");
      insert(db, "rule_version", nextRuleVersion(db, "acme-0009", end));
      insert(db, "decision", { rule_id: "acme-0009", version: 2, kind: "retract", origin: "grant", decided_by: "service:1", decided_by_identity: null, decided_at: AT, reason: "person says so", new_version: 3, mode: null, classification_id: null });
      expect(db.prepare("SELECT status, quote FROM current_version WHERE rule_id = 'acme-0009'").get()).toEqual({ status: "superseded", quote: REDACTED_TEXT });
    });
  });

  it("a version with the old quote still aborts: source-immutable did not get weaker", () => {
    rolledBack(db, () => {
      tombstone(db, "source/jamie:m1");
      expect(failure(() => insert(db, "rule_version", nextRuleVersion(db, "acme-0001", { ...end, quote: "bei den schwarzen Haken müssen wir immer" })))).toBe("source-immutable");
    });
  });

  it("an entity whose only open child is redacted can be archived; without the tombstone it cannot", () => {
    const archive = nextEntityVersion(db, "acme-e0003", { status: "archived", valid_to: "2026-11-06", change: "archive", channel: "approval", changed_by: "person:1", reason: "aufgelöst" });
    expect(failure(() => insert(db, "entity_version", archive))).toBe("has-children");
    rolledBack(db, () => {
      tombstone(db, "entity/acme-e0004");
      expect(failure(() => insert(db, "entity_version", archive))).toBeNull();
      expect(db.prepare("SELECT status FROM entity_current WHERE id = 'acme-e0003'").get()).toEqual({ status: "archived" });
    });
  });

  it("an entity with a second open child stays blocked", () => {
    rolledBack(db, () => {
      addEntity(db, 9, "acme-e0003");
      tombstone(db, "entity/acme-e0004");
      expect(failure(() => insert(db, "entity_version", entityVersion("acme-e0003", { version: 2, status: "archived", valid_to: "2026-11-06", change: "archive", channel: "approval", changed_by: "person:1" })))).toBe("has-children");
    });
  });
});
