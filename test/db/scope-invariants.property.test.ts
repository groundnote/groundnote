import { createHash } from "node:crypto";
import { copyFileSync, rmSync } from "node:fs";
import fc from "fast-check";
import { afterAll, describe, expect, it, vi } from "vitest";
import { openConnection, type Db } from "../../src/db/connection.js";
import { latestVersion, migrate } from "../../src/db/migrate.js";
import { scopeMigrations } from "../../src/db/migrations/scope/index.js";
import { ScopeLockedError, type LockReason } from "../../src/db/scope-store.js";
import {
  NOW,
  closeStores,
  insert,
  jamieSource,
  openStores,
  ruleRow,
  tempDir,
  version,
  type Stores,
} from "../support/db.js";

// Up to 400 runs, each migrating a fresh file (about 9 ms since 0008), exceed the default 5 s on a loaded machine.
vi.setConfig({ testTimeout: 30_000 });

// Property-based checks of the scope-file invariants (docs/architecture.md sections 1, 4.1, 4.3)
// against the real scope migrations and ScopeStore. All data is invented.

type Row = Record<string, string | number | null>;
type Status = "proposed" | "confirmed" | "superseded" | "rejected";

// Every run migrates a new file, and migration 0006 ends with a VACUUM (docs/redaction.md 4.1).
vi.setConfig({ testTimeout: 60_000 });

const STATUSES: readonly Status[] = ["proposed", "confirmed", "superseded", "rejected"];
const RULE = "acme-0001";

let migrated: Db | undefined;
afterAll(() => {
  migrated?.close();
});

/** The real migrations and connection pragmas, once: migrating anew took most of every property run. */
function migratedFile(): Db {
  if (migrated !== undefined) return migrated;
  migrated = openConnection(":memory:", { mustExist: false });
  migrate(migrated, scopeMigrations, () => undefined);
  return migrated;
}

/** An empty scope file named `scope`: everything `body` writes, the meta row included, is rolled back. */
function withScope<T>(scope: string, body: (db: Db) => T): T {
  const db = migratedFile();
  db.exec("BEGIN");
  try {
    insert(db, "meta", { singleton: 1, scope, schema_version: latestVersion(scopeMigrations), created_at: NOW.toISOString() });
    return body(db);
  } finally {
    db.exec("ROLLBACK");
  }
}

function versionRow(ruleId: string, n: number, status: Status, extra: Row = {}): Row {
  return version({
    rule_id: ruleId,
    version: n,
    status,
    reason: `${status} by property test`,
    valid_until: status === "superseded" ? "2026-12-31" : null,
    ...extra,
  });
}

function writeHistory(db: Db, ruleId: string, history: readonly Status[], extra: Row = {}): void {
  history.forEach((status, i) => insert(db, "rule_version", versionRow(ruleId, i + 1, status, extra)));
}

/** Source `jamie:m1` and rule `acme-0001` without versions. */
function seedRule(db: Db): void {
  insert(db, "source", jamieSource());
  insert(db, "rule", ruleRow(1));
}

function versionNumbers(db: Db, ruleId: string): number[] {
  return (
    db.prepare("SELECT version FROM rule_version WHERE rule_id = ? ORDER BY version").all(ruleId) as {
      version: number;
    }[]
  ).map((r) => r.version);
}

const confirmedRun = (min: number) =>
  fc.integer({ min, max: 4 }).map((c) => Array.from({ length: c }, (): Status => "confirmed"));
const openHistory = confirmedRun(0).map((c): Status[] => ["proposed", ...c]);
const terminalHistory = fc.oneof(
  fc.constant<Status[]>(["proposed", "rejected"]),
  confirmedRun(1).map((c): Status[] => ["proposed", ...c, "superseded"]),
);
const day = fc
  .integer({ min: 0, max: 40 })
  .map((d) => new Date(Date.UTC(2026, 0, 1 + d)).toISOString().slice(0, 10));
const scopeName = fc.stringMatching(/^[a-z][a-z0-9-]{1,39}$/);
const fantasyName = fc.stringMatching(/^[a-z]{3,10}$/);

describe("P1 append-only", () => {
  const PRIMARY_KEY = {
    rule: "seq",
    rule_version: "rule_id, version",
    decision: "id",
    source: "id",
    source_attachment: "source_id, n",
    source_segment: "source_id, n",
  } as const;
  type Table = keyof typeof PRIMARY_KEY;
  const TABLES = Object.keys(PRIMARY_KEY) as Table[];

  const content = fc.record({
    sources: fc.uniqueArray(fantasyName, { minLength: 1, maxLength: 3 }),
    segments: fc.array(fc.nat({ max: 3 }), { minLength: 3, maxLength: 3 }),
    attachments: fc.array(fc.nat({ max: 3 }), { minLength: 3, maxLength: 3 }),
    speaker: fc.constantFrom("Brimbel", "Quarzfeld", "Tannwiese"),
    histories: fc.array(fc.oneof(openHistory, terminalHistory), { minLength: 1, maxLength: 3 }),
  });

  const mutation = fc.record({
    table: fc.constantFrom(...TABLES),
    kind: fc.constantFrom("update", "delete", "replace"),
    pick: fc.option(fc.nat({ max: 30 }), { nil: null }),
    column: fc.nat({ max: 30 }),
    value: fc.oneof(fc.string({ maxLength: 20 }), fc.integer(), fc.constant(null)),
    rowid: fc.integer(),
  });
  // SQLite rejects a non-integer for an INTEGER PRIMARY KEY with "datatype mismatch" before any
  // trigger runs; such a statement is no change attempt, so these columns get integers only.
  const ROWID_ALIAS = new Set(["rule.seq", "decision.id"]);

  function fill(db: Db, c: typeof content extends fc.Arbitrary<infer T> ? T : never): void {
    c.sources.forEach((name, i) => {
      const id = `jamie:${name}`;
      insert(db, "source", jamieSource({ id, title: `Runde ${name}` }));
      const segments = (c.segments[i] ?? 0) + (i === 0 ? 1 : 0);
      for (let n = 1; n <= segments; n++) {
        insert(db, "source_segment", { source_id: id, n, start_s: n * 7, speaker: c.speaker, text: `Satz ${String(n)}` });
      }
      const attachments = (c.attachments[i] ?? 0) + (i === 0 ? 1 : 0);
      for (let n = 1; n <= attachments; n++) {
        insert(db, "source_attachment", {
          source_id: id,
          n,
          filename: `${name}-${String(n)}.pdf`,
          media_type: "application/pdf",
          size: n * 100,
          external: null,
          text: null,
          text_origin: "none",
        });
      }
    });
    c.histories.forEach((history, i) => {
      const rule = ruleRow(i + 1);
      insert(db, "rule", rule);
      writeHistory(db, String(rule.id), history, { source_id: `jamie:${c.sources[0] ?? ""}` });
    });
    insert(db, "decision", {
      origin: "grant",
      rule_id: RULE,
      version: 1,
      kind: "review",
      decided_by: "person:1",
      decided_by_identity: "pruefer@example.org",
      decided_at: "2026-03-13T10:00:00Z",
      reason: null,
      new_version: null,
    });
  }

  function snapshot(db: Db): string {
    const hash = createHash("sha256");
    for (const table of TABLES) {
      hash.update(JSON.stringify(db.prepare(`SELECT * FROM ${table} ORDER BY ${PRIMARY_KEY[table]}`).all()));
    }
    return hash.digest("hex");
  }

  it("every UPDATE, DELETE and INSERT OR REPLACE on the six tables aborts and leaves all rows unchanged", () => {
    fc.assert(
      fc.property(content, fc.array(mutation, { minLength: 1, maxLength: 12 }), (c, mutations) => { withScope("acme", (db) => {
          fill(db, c);
          const before = snapshot(db);
          for (const m of mutations) {
            const key = PRIMARY_KEY[m.table];
            const { n } = db.prepare(`SELECT count(*) AS n FROM ${m.table}`).get() as { n: number };
            expect(n).toBeGreaterThan(0);
            const where =
              m.pick === null
                ? ""
                : ` WHERE (${key}) IN (SELECT ${key} FROM ${m.table} ORDER BY ${key} LIMIT 1 OFFSET ${String(m.pick % n)})`;
            const columns = (db.pragma(`table_info(${m.table})`) as { name: string }[]).map((col) => col.name);
            const column = columns[m.column % columns.length] ?? "";
            const change =
              m.kind === "update"
                ? () =>
                    db
                      .prepare(`UPDATE ${m.table} SET ${column} = ?${where}`)
                      .run(ROWID_ALIAS.has(`${m.table}.${column}`) ? m.rowid : m.value)
                : m.kind === "replace"
                  ? () => db.prepare(`INSERT OR REPLACE INTO ${m.table} SELECT * FROM ${m.table}${where}`).run()
                  : () => db.prepare(`DELETE FROM ${m.table}${where}`).run();
            // REPLACE may be stopped earlier by an insert trigger (e.g. version-gap); what counts
            // is that it aborts and the snapshot below stays identical.
            expect(change).toThrow(m.kind === "replace" ? /append-only|attachment-gap|invalid-transition|rule-id-not-in-scope|source-immutable|terminal-state|version-gap/ : /append-only/);
          }
          expect(snapshot(db)).toBe(before);
        }); },
      ),
      { numRuns: 100 },
    );
  });
});

describe("P2 no version after a terminal state", () => {
  const attempt = fc.record({
    offset: fc.oneof(
      { arbitrary: fc.constant(0), weight: 3 },
      { arbitrary: fc.integer({ min: -3, max: 3 }), weight: 1 },
    ),
    status: fc.constantFrom(...STATUSES),
    kind: fc.constantFrom("rule", "note"),
    statement: fc.string({ maxLength: 600 }),
    quote: fc.string({ maxLength: 40 }),
    timestamp_s: fc.option(fc.integer({ min: -5, max: 5000 }), { nil: null }),
    valid_from: day,
    valid_until: fc.option(day, { nil: null }),
    superseded_by: fc.option(fc.constantFrom(RULE, "acme-0002", "acme-9999"), { nil: null }),
  });

  it("any further INSERT into rule_version fails, whatever the fields", () => {
    fc.assert(
      fc.property(terminalHistory, attempt, (history, a) => { withScope("acme", (db) => {
          seedRule(db);
          insert(db, "rule", ruleRow(2));
          writeHistory(db, RULE, history);
          const n = history.length + 1 + a.offset;
          const { offset, ...fields } = a;
          const write = () => insert(db, "rule_version", versionRow(RULE, n, a.status, fields));
          expect(write).toThrow(offset === 0 ? /terminal-state/ : /version-gap/);
          expect(versionNumbers(db, RULE)).toHaveLength(history.length);
        }); },
      ),
      { numRuns: 300 },
    );
  });
});

describe("P3 version sequence", () => {
  it("versions are contiguous from 1; every gap or repetition aborts", () => {
    const k = fc.integer({ min: 0, max: 6 });
    fc.assert(
      fc.property(
        k.chain((existing) => fc.tuple(fc.constant(existing), fc.integer({ min: -2, max: existing + 4 }))),
        ([existing, candidate]) => { withScope("acme", (db) => {
            seedRule(db);
            const history: Status[] = existing === 0 ? [] : ["proposed", ...Array.from({ length: existing - 1 }, (): Status => "confirmed")];
            writeHistory(db, RULE, history);
            const status: Status = existing === 0 ? "proposed" : "confirmed";
            const write = () => insert(db, "rule_version", versionRow(RULE, candidate, status));
            const contiguous = candidate === existing + 1;
            if (contiguous) expect(write).not.toThrow();
            else expect(write).toThrow(/version-gap/);
            const total = existing + (contiguous ? 1 : 0);
            expect(versionNumbers(db, RULE)).toEqual(Array.from({ length: total }, (_, i) => i + 1));
          }); },
      ),
      { numRuns: 300 },
    );
  });
});

describe("P4 transitions", () => {
  const ALLOWED: Record<Status | "none", readonly Status[]> = {
    none: ["proposed"],
    proposed: ["confirmed", "rejected"],
    confirmed: ["confirmed", "superseded"],
    superseded: [],
    rejected: [],
  };

  it("only the contract transitions are accepted by INSERT", () => {
    const seen = new Set<string>();
    fc.assert(
      fc.property(fc.array(fc.constantFrom(...STATUSES), { minLength: 1, maxLength: 10 }), (sequence) => { withScope("acme", (db) => {
          seedRule(db);
          let state: Status | "none" = "none";
          let n = 0;
          for (const next of sequence) {
            seen.add(`${state}->${next}`);
            const write = () => insert(db, "rule_version", versionRow(RULE, n + 1, next));
            if (ALLOWED[state].includes(next)) {
              expect(write).not.toThrow();
              n += 1;
              state = next;
            } else {
              const terminal = state === "rejected" || state === "superseded";
              expect(write).toThrow(terminal ? /terminal-state/ : /invalid-transition/);
            }
            expect(versionNumbers(db, RULE)).toHaveLength(n);
          }
          if (state !== "none") {
            const current = db.prepare("SELECT status FROM current_version WHERE rule_id = ?").get(RULE) as {
              status: Status;
            };
            expect(current.status).toBe(state);
          }
        }); },
      ),
      { numRuns: 300 },
    );
    // All 4 x 4 pairs between written states plus the 4 first versions were exercised.
    expect(seen.size).toBe(20);
  });
});

describe("P5 validity CHECKs", () => {
  const PREFIX: Record<Status, readonly Status[]> = {
    proposed: [],
    confirmed: ["proposed"],
    rejected: ["proposed"],
    superseded: ["proposed", "confirmed"],
  };

  it("the schema accepts exactly the valid combinations of status, valid_until and superseded_by", () => {
    fc.assert(
      fc.property(
        fc.constantFrom(...STATUSES),
        day,
        fc.option(day, { nil: null }),
        fc.constantFrom(null, "acme-0002"),
        (status, from, until, by) => { withScope("acme", (db) => {
            seedRule(db);
            insert(db, "rule", ruleRow(2));
            writeHistory(db, RULE, PREFIX[status]);
            const valid =
              (status === "superseded") === (until !== null) &&
              (by === null || status === "superseded") &&
              (until === null || until >= from) &&
              (status !== "rejected" || (until === null && by === null));
            const write = () =>
              insert(
                db,
                "rule_version",
                versionRow(RULE, PREFIX[status].length + 1, status, {
                  valid_from: from,
                  valid_until: until,
                  superseded_by: by,
                }),
              );
            if (valid) expect(write).not.toThrow();
            else expect(write).toThrow(/CHECK constraint failed/);
          }); },
      ),
      { numRuns: 400 },
    );
  });
});

describe("P6 scope separation", () => {
  const digits = fc.stringMatching(/^\d{4,7}$/);
  const candidateId = (scope: string) =>
    fc.oneof(
      digits.map((d) => `${scope}-${d}`),
      fc.tuple(scopeName.filter((other) => other !== scope), digits).map(([other, d]) => `${other}-${d}`),
      fc.stringMatching(/^\d{0,3}$/).map((d) => `${scope}-${d}`),
      fc.string({ maxLength: 12 }).map((rest) => `${scope}-${rest}`),
      fc.string({ maxLength: 20 }),
    );

  it("a rule id is accepted only as <scope>-<4+ digits> of the file's own scope", () => {
    fc.assert(
      fc.property(
        scopeName.chain((scope) => fc.tuple(fc.constant(scope), candidateId(scope))),
        ([scope, id]) => { withScope(scope, (db) => {
            const own = new RegExp(`^${scope}-\\d{4,}$`).test(id);
            const write = () =>
              insert(db, "rule", { seq: 1, id, created_at: "2026-03-12T10:00:00Z", created_by: "person:1" });
            if (own) expect(write).not.toThrow();
            else expect(write).toThrow(/rule-id-not-in-scope/);
          }); },
      ),
      { numRuns: 400 },
    );
  });

  function lockOf(s: Stores, scope: string): LockReason | "open" {
    try {
      s.scopes.open(scope);
      return "open";
    } catch (error) {
      if (error instanceof ScopeLockedError) return error.reason;
      throw error;
    }
  }

  function inDir<T>(body: (dir: string) => T): T {
    const dir = tempDir("groundnote-prop-");
    try {
      return body(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it("meta.scope other than the file name locks the scope", () => {
    fc.assert(
      fc.property(fc.uniqueArray(scopeName, { minLength: 2, maxLength: 2 }), ([own, foreign]) => { inDir((dir) => {
          const a = own ?? "";
          const b = foreign ?? "";
          const first = openStores(dir, [a, b]);
          try {
            first.scopes.create(a);
          } finally {
            closeStores(first);
          }
          copyFileSync(first.scopes.path(a), first.scopes.path(b));
          const s = openStores(dir, [a, b]);
          try {
            expect(lockOf(s, b)).toBe("scope-mismatch");
            expect(lockOf(s, a)).toBe("open");
          } finally {
            closeStores(s);
          }
        }); },
      ),
      { numRuns: 15 },
    );
  });

  it("fewer rule versions than backup_state remembers locks the scope, otherwise it opens", () => {
    fc.assert(
      fc.property(fc.nat({ max: 4 }), fc.nat({ max: 6 }), (written, remembered) => { inDir((dir) => {
          const first = openStores(dir, ["acme"]);
          try {
            first.scopes.create("acme");
            const db = first.scopes.open("acme");
            seedRule(db);
            const history: Status[] =
              written === 0 ? [] : ["proposed", ...Array.from({ length: written - 1 }, (): Status => "confirmed")];
            writeHistory(db, RULE, history);
          } finally {
            closeStores(first);
          }
          const s = openStores(dir, ["acme"]);
          try {
            s.ops.raiseVersionCount("acme", remembered);
            expect(lockOf(s, "acme")).toBe(written < remembered ? "versions-missing" : "open");
          } finally {
            closeStores(s);
          }
        }); },
      ),
      { numRuns: 25 },
    );
  });
});

describe("P7 quote and source are immutable", () => {
  const word = fc.constantFrom("Quarzfeld", "Morgenlicht", "Brimbel", "Tannwiese", "liefert", "immer", "erst", "Rückfrage");
  const quote = fc.array(word, { minLength: 4, maxLength: 9 }).map((w) => w.join(" ")).filter((q) => q.length >= 20);
  const link = fc.constantFrom(null, "https://example.org/aufnahme/1", "https://example.org/aufnahme/2");
  const change = fc.record({
    quote: fc.option(quote, { nil: null }),
    source: fc.constantFrom("keep", "jamie:zweitlauf", "mail:<brimbel@example.org>", "manual:person:7"),
    timestamp: fc.oneof(fc.constant<"keep">("keep"), fc.constant(null), fc.integer({ min: 0, max: 200 })),
    link: fc.oneof(fc.constant<"keep">("keep"), link),
  });

  function seedSources(db: Db): void {
    insert(db, "source", jamieSource({ id: "jamie:zweitlauf", title: "Zweitlauf" }));
    insert(db, "source", {
      id: "mail:<brimbel@example.org>",
      kind: "mail",
      title: "Lieferung",
      occurred_at: "2026-03-12T08:00:00Z",
      sender: "brimbel@example.org",
      thread: "mail:<brimbel@example.org>",
      link: null,
      excerpt: "Quarzfeld liefert immer erst nach Rückfrage",
      fulltext_sha256: "c".repeat(64),
      fetched_at: "2026-03-12T10:00:00Z",
      feeder: "service:1",
    });
    insert(db, "source", jamieSource({
      id: "manual:person:7",
      kind: "manual",
      title: null,
      occurred_at: null,
      fulltext_sha256: null,
    }));
  }

  it("a later version with different quote, source, timestamp or link aborts", () => {
    fc.assert(
      fc.property(quote, link, fc.integer({ min: 1, max: 2 }), change, (original, originalLink, prefix, c) => { withScope("acme", (db) => {
          seedRule(db);
          seedSources(db);
          const evidence = { source_id: "jamie:m1", quote: original, timestamp_s: 120, source_link: originalLink };
          writeHistory(db, RULE, prefix === 1 ? ["proposed"] : ["proposed", "confirmed"], evidence);
          const next = {
            source_id: c.source === "keep" ? evidence.source_id : c.source,
            quote: c.quote ?? original,
            timestamp_s: c.timestamp === "keep" ? evidence.timestamp_s : c.timestamp,
            source_link: c.link === "keep" ? originalLink : c.link,
          };
          const same =
            next.source_id === evidence.source_id &&
            next.quote === evidence.quote &&
            next.timestamp_s === evidence.timestamp_s &&
            next.source_link === evidence.source_link;
          const write = () => insert(db, "rule_version", versionRow(RULE, prefix + 1, "confirmed", next));
          if (same) expect(write).not.toThrow();
          else expect(write).toThrow(/source-immutable/);
        }); },
      ),
      { numRuns: 300 },
    );
  });
});

describe("P1b meta cannot be replaced", () => {
  it("INSERT OR REPLACE on meta aborts and keeps the scope name", () => {
    withScope("acme", (db) => {
      const before = JSON.stringify(db.prepare("SELECT * FROM meta").all());
      expect(() => db.prepare("INSERT OR REPLACE INTO meta SELECT * FROM meta").run()).toThrow(/append-only/);
      expect(JSON.stringify(db.prepare("SELECT * FROM meta").all())).toBe(before);
    });
  });
});
