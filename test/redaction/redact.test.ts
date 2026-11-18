import { chmodSync, copyFileSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync, existsSync, readdirSync } from "node:fs";
import { BackupLock } from "../../src/backup/lock.js";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Config } from "../../src/config/file.js";
import { probeBackups } from "../../src/backup/probe.js";
import { replayChecks, restoreScope, type RestoreInput } from "../../src/backup/restore.js";
import type { Check } from "../../src/backup/inspect.js";
import { vacuumInto } from "../../src/backup/snapshot.js";
import { verifyBackups } from "../../src/backup/verify.js";
import { openConnection, type Db } from "../../src/db/connection.js";
import { bearerIdentity, OpsStore, type JournalEntry } from "../../src/db/ops-store.js";
import { REDACTED_TEXT, REDACTION_COLUMNS, type TargetKind } from "../../src/db/redaction-columns.js";
import { ScopeStore } from "../../src/db/scope-store.js";
import { redactedIds, redactedRead, tombstoneOf } from "../../src/domain/redacted.js";
import { INSTANCE_KEY } from "../../src/keys/directory.js";
import { keyedDirectory, seal } from "../support/keys.js";
import { jsonLogger } from "../../src/log.js";
import { redact, RedactionRefused, type RedactDeps, type RedactRequest } from "../../src/redaction/redact.js";
import { residue } from "../../src/redaction/residue.js";
import { scrubOtherScopes } from "../../src/redaction/redact.js";
import { finishPurgeOnce } from "../../src/redaction/purge.js";
import { replayIntoCopy, replayIntoLive, ReplayRefused, retryPendingPurges, type ReplayDeps } from "../../src/redaction/replay.js";
import { contentOf, coveredRows, dependentsOf, parseTarget, stampOf } from "../../src/redaction/targets.js";
import { DEFAULT_OPTIONS, resolveOptions } from "../../src/search/lexical/options.js";
import { indexStats, missingVectors, nearest, searchable, writeVectors } from "../../src/search/semantic/vector-store.js";
import { startVectorIndexer } from "../../src/search/semantic/indexer.js";
import { textSha256 } from "../../src/search/semantic/text.js";
import { MARKER_TEXT_HASH, FAKE_SPEC, FakeEmbedder, fakeHandle } from "./support.js";
import { accessApp, type AppFixture } from "../http/fixture.js";
import { AT, CANARY_TARGETS, canaryWord, CITING, ENTITY, filesHolding, fts5Tables, LINK, MAIL, MEETING, PAGE, REJECTED, RULE, seedCanary, seedColumnWords, SPEC, vocabularyHits } from "../support/canary.js";
import { insert, jamieSource, NOW, ruleRow, tempDir, version } from "../support/db.js";
import { nextRuleVersion, tombstone } from "../support/redaction.js";
import { newServiceToken } from "../../src/ops/app.js";

/** The last check of a replay on a copy: what decides whether a restore may link it. */
function tombstonesApplied(path: string, journal: readonly JournalEntry[], options: Pick<RestoreInput, "lexical" | "dataDir">): Check | undefined {
  return replayChecks(path, journal, options).checks.at(-1);
}

const COPY: Config["backup"] = { kind: "copy", directory: "/nonexistent", deadman_url: "https://hc.example.org/x", retention_days: 30, max_plain_bytes: 2 ** 30 };
/** Trigrams are off by default; AC-2 needs them on, so `lex_tri` holds the canary before and proves the check. */
const WITH_TRIGRAMS = resolveOptions({ features: { trigram: true } });
const fixtures: AppFixture[] = [];

afterEach(() => {
  for (const f of fixtures.splice(0)) f.close();
});

interface Live {
  dataDir: string;
  ops: OpsStore;
  scopes: ScopeStore;
  logs: string[];
  replay: ReplayDeps;
  close(): void;
}

/** The wiring of `src/main.ts` on an existing data directory. */
function liveStores(dataDir: string, backup: Config["backup"] = COPY): Live {
  const logs: string[] = [];
  const log = jsonLogger((line) => logs.push(line), () => NOW);
  const ops = OpsStore.open(dataDir, () => NOW);
  const replay: ReplayDeps = { ops, lexical: DEFAULT_OPTIONS, backup, log, dataDir, configured: ["acme"] };
  const scopes = new ScopeStore({ dataDir, scopes: ["acme"], ops, now: () => NOW, log, afterOpen: (scope, db) => { replayIntoLive(replay, scope, db); } });
  return { dataDir, ops, scopes, logs, replay, close: () => { scopes.close(); ops.close(); } };
}

function freshLive(word: string, backup: Config["backup"] = COPY): Live {
  const live = liveStores(tempDir(), backup);
  live.scopes.create("acme");
  const db = live.scopes.open("acme");
  seedCanary(db, word);
  live.scopes.recordWrite("acme");
  return live;
}

function deps(live: Live, backup: Config["backup"] = COPY): RedactDeps {
  return { ops: live.ops, scopes: live.scopes, lexical: DEFAULT_OPTIONS, backup, log: jsonLogger((line) => live.logs.push(line), () => NOW), now: () => NOW };
}

function request(targets: readonly string[], overrides: Partial<RedactRequest> = {}): RedactRequest {
  return {
    scope: "acme", targets, category: "erasure-request", rotateKey: false, decidedBy: "person:1", decidedByIdentity: "anna@example.org", channel: "approval",
    audit: () => undefined,
    ...overrides,
  };
}

function snapshotTo(db: Db, path: string): void {
  db.prepare("VACUUM INTO ?").run(path);
}

interface LogRow {
  id: string;
  terms: string | null;
  variants: string | null;
  stages: string | null;
  input_sha256: string | null;
}

function logRows(db: Db): LogRow[] {
  return db.prepare("SELECT id, terms, variants, stages, input_sha256 FROM search_log ORDER BY id").all() as LogRow[];
}

function bearerSearch(f: AppFixture, token: string, text: string): Promise<Response> {
  return Promise.resolve(f.app.request("/v1/search", {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ scopes: ["acme"], text }),
  }));
}

/** A served scope with the canary searched through the API, so it also lands in `search_log` terms. */
async function servedCanary(word: string): Promise<{ f: AppFixture; token: string; db: Db; rdeps: RedactDeps }> {
  const f = await accessApp(["acme"], { config: { search: { lexical: { features: { trigram: true } } } } });
  fixtures.push(f);
  const token = newServiceToken();
  f.stores.ops.createGrant({ kind: "service", auth: "bearer", identity: bearerIdentity(token), scopes: ["acme"], rights: ["read"], label: null });
  const db = f.stores.scopes.open("acme");
  seedCanary(db, word, WITH_TRIGRAMS);
  f.stores.scopes.recordWrite("acme");
  const rdeps: RedactDeps = { ops: f.stores.ops, scopes: f.stores.scopes, lexical: WITH_TRIGRAMS, backup: COPY, log: jsonLogger((line) => f.logs.push(line), () => NOW), now: () => NOW };
  return { f, token, db, rdeps };
}

describe("the byte scan", () => {
  it("finds all three encodings and nothing else", () => {
    const dir = tempDir();
    const word = canaryWord();
    writeFileSync(join(dir, "utf8"), Buffer.from(`x${word}x`, "utf8"));
    writeFileSync(join(dir, "le"), Buffer.from(`x${word}x`, "utf16le"));
    writeFileSync(join(dir, "be"), Buffer.from(`x${word}x`, "utf16le").swap16());
    writeFileSync(join(dir, "none"), Buffer.from(`x${word.slice(0, -1)}!`, "utf8"));
    expect(filesHolding(dir, word).map((file) => file.slice(dir.length + 1)).sort()).toEqual(["be", "le", "utf8"]);
  });
});

describe("AC-1 to AC-4 on a served scope", () => {
  it("nothing holds the canary after the redaction, and everything did before", async () => {
    const word = canaryWord();
    const { f, token, db, rdeps } = await servedCanary(word);
    const dataDir = f.stores.dataDir;

    const answer = await bearerSearch(f, token, word);
    expect(answer.status, f.logs.join("\n")).toBe(200);
    const found = await answer.json() as { bundles: { head: { ref: string } }[] };
    expect(found.bundles.map((b) => b.head.ref)).toContain(`rule/${RULE}@2`);
    const logged = logRows(db);
    expect(logged.some((row) => row.terms?.includes(word))).toBe(true);
    expect(filesHolding(dataDir, word).map((file) => file.slice(dataDir.length + 1))).toContain("scopes/acme.sqlite-wal");
    db.pragma("wal_checkpoint(PASSIVE)");
    expect(filesHolding(dataDir, word).map((file) => file.slice(dataDir.length + 1))).toContain("scopes/acme.sqlite");
    const tables = fts5Tables(db);
    expect(tables).toEqual(["entity_fts", "lex_passage_stem", "lex_passage_tri", "lex_passage_word", "lex_stem", "lex_tri", "lex_word", "rejected_fts", "rule_fts"]);
    for (const table of tables) expect(vocabularyHits(db, table, word).length, table).toBeGreaterThan(0);
    expect(db.prepare("SELECT count(*) AS n FROM vec_rule WHERE seq = 1").get()).toEqual({ n: 1 });

    const outcome = await redact(rdeps, request(CANARY_TARGETS));
    expect(outcome.purge).toBe("purged");
    expect(outcome.tombstones.map((t) => t.id)).toEqual(CANARY_TARGETS.map((_, i) => `acme-t${String(i + 1).padStart(4, "0")}`));
    expect(outcome.removed).toMatchObject({ rule_version: 10, source_segment: 2, source_auth: 1, exports: 0 });
    expect(outcome.removed.index_rows).toBeGreaterThan(0);
    expect(outcome.removed.log_rows).toBeGreaterThan(0);

    // AC-1
    expect(filesHolding(dataDir, word)).toEqual([]);
    // AC-2
    for (const table of tables) expect(vocabularyHits(db, table, word), table).toEqual([]);
    // AC-4
    const now = logRows(db);
    expect(JSON.stringify(now)).not.toContain(word);
    for (const row of logged) expect(now.find((r) => r.id === row.id)?.input_sha256).toBe(row.input_sha256);
    expect(now.filter((row) => logged.some((old) => old.id === row.id)).every((row) => row.terms === "[]" && row.variants === "[]" && row.stages === "[]")).toBe(true);
    // the vectors, the process log, and what is left to read
    expect(db.prepare("SELECT count(*) AS n FROM vec_rule WHERE seq IN (1, 3)").get()).toEqual({ n: 0 });
    expect(f.logs.join("\n")).not.toContain(word);
    expect(f.logs.join("\n")).not.toContain("example.org");
    expect(f.logs.find((line) => line.includes('"event":"redaction"'))).toContain('"kinds":"rule:2,source:3,entity:1,link:1"');
    expect(residue(db)).toEqual([]);
    expect(db.prepare("SELECT count(*) AS n FROM redaction_open").get()).toEqual({ n: 0 });
    // AC-3, last: a new search for the word writes the word to search_log again, as any search does
    const after = await (await bearerSearch(f, token, word)).json() as { bundles: unknown[] };
    expect(after.bundles).toEqual([]);
    const read = await f.app.request(`/v1/rules/${RULE}`, { headers: { authorization: `Bearer ${token}` } });
    expect(await read.text()).not.toContain(word);
    expect(tombstoneOf(db, `rule/${RULE}`)).toMatchObject({ id: "acme-t0001", category: "erasure-request", redactedAt: NOW.toISOString(), decidedBy: "person:1" });
    expect(redactedRead(db, `rule/${RULE}`)).toEqual({ ref: `rule/${RULE}`, redacted: { at: NOW.toISOString(), category: "erasure-request" } });
    expect(redactedRead(db, `rule/${CITING}`)).toBeUndefined();
    expect(redactedIds(db, "source")).toEqual(new Set([MEETING, MAIL, PAGE]));
  }, 20_000);

  it("a rule that only lost its source stays searchable on its statement, without the quote", async () => {
    const word = canaryWord();
    const { f, token, db, rdeps } = await servedCanary(word);
    await redact(rdeps, request([`source/${MAIL}`]));
    const current = db.prepare("SELECT statement, quote, speaker, source_link FROM current_version WHERE rule_id = ?").get(CITING);
    expect(current).toEqual({ statement: "Die Aussage bleibt nach der Löschung der Quelle stehen.", quote: REDACTED_TEXT, speaker: null, source_link: null });
    const search = await (await bearerSearch(f, token, "Aussage Löschung Quelle")).json() as { bundles: { head: { ref: string } }[] };
    expect(search.bundles.map((b) => b.head.ref)).toContain(`rule/${CITING}@2`);
    expect(db.prepare("SELECT quote FROM rule_fts WHERE rowid = 2").get()).toEqual({ quote: "" });
    expect(db.prepare("SELECT quote FROM rejected_fts WHERE rowid = 3").get()).toEqual({ quote: "" });
    expect(db.prepare("SELECT statement <> '' AS kept FROM rejected_fts WHERE rowid = 3").get()).toEqual({ kept: 1 });
    expect(db.prepare("SELECT count(*) AS n FROM vec_rule WHERE seq = 2").get()).toEqual({ n: 1 });
    expect(residue(db)).toEqual([]);
  });

  it("clears log rows by a removed name also when the search hit nothing of the target", async () => {
    const word = canaryWord();
    const { db, rdeps } = await servedCanary(word);
    const row = { at: NOW.toISOString(), grant_id: "service:1", channel: "api", operation: "search", outcome: 200, cross_scope: 0, stages: '{"a":1}', input_sha256: "c".repeat(64) };
    insert(db, "search_log", { ...row, id: "by-term", refs: "[]", terms: JSON.stringify([word]), variants: "{}" });
    insert(db, "search_log", { ...row, id: "by-variant", refs: "[]", terms: '["x"]', variants: JSON.stringify({ x: [word.toUpperCase()] }) });
    insert(db, "search_log", { ...row, id: "by-ref", refs: `["rule/${REJECTED}@2"]`, terms: '["other"]', variants: "{}" });
    insert(db, "search_log", { ...row, id: "untouched", refs: `["rule/${CITING}@2"]`, terms: '["other"]', variants: "{}" });
    insert(db, "search_log", { ...row, id: "read-only", operation: "read_rule", refs: `["rule/${REJECTED}@2"]`, terms: null, variants: null, stages: null, input_sha256: null });
    await redact(rdeps, request([`source/${MEETING}`, `rule/${REJECTED}`]));
    const rows = logRows(db);
    const of = (id: string): LogRow | undefined => rows.find((r) => r.id === id);
    for (const id of ["by-term", "by-variant", "by-ref"]) expect(of(id), id).toMatchObject({ terms: "[]", variants: "[]", stages: "[]", input_sha256: "c".repeat(64) });
    expect(of("untouched")).toMatchObject({ terms: '["other"]', stages: '{"a":1}' });
    expect(of("read-only")).toMatchObject({ terms: null, variants: null, stages: null });
  });
});

describe("the registry decides what a tombstone scrubs and shows (docs/redaction.md 3.6)", () => {
  /** Every column with a token class, per kind: a later table that names its class must get a word in `seedColumnWords`. */
  function classified(): { key: string; show: string | undefined }[] {
    return REDACTION_COLUMNS.flatMap((table) =>
      table.columns.flatMap((column) =>
        Object.keys(column.removedBy ?? {})
          .filter(() => column.token !== "none")
          .map((kind) => ({ key: `${table.table}.${column.name}/${kind as TargetKind}`, show: column.show })),
      ),
    );
  }

  it("each content column with its own word: the preview shows it, a log row with it is cleared, and a kept column clears nothing", async () => {
    const live = liveStores(tempDir());
    live.scopes.create("acme");
    const db = live.scopes.open("acme");
    const { words, control, targets } = seedColumnWords(db);
    expect([...words.keys()].sort()).toEqual(classified().map((c) => c.key).sort());

    const row = { at: NOW.toISOString(), grant_id: "service:1", channel: "api", operation: "search", outcome: 200, cross_scope: 0, refs: "[]", variants: "{}", stages: '{"a":1}', input_sha256: "c".repeat(64) };
    const logged = [...words.entries(), ["control", { word: control }] as const];
    for (const [key, { word }] of logged) insert(db, "search_log", { ...row, id: key, terms: JSON.stringify([word]) });

    for (const { key, show } of classified()) {
      const entry = words.get(key);
      const parsed = entry === undefined ? undefined : parseTarget(entry.target);
      if (entry === undefined || parsed === undefined) throw new Error(key);
      const shown = contentOf(db, parsed).filter((line) => line.field === show);
      expect(shown.some((line) => line.text.includes(entry.word)), `${key} on the preview`).toBe(true);
    }

    await redact(deps(live), request(targets));
    const left = db.prepare("SELECT id, terms FROM search_log WHERE terms <> '[]' AND operation = 'search'").all();
    expect(left).toEqual([{ id: "control", terms: JSON.stringify([control]) }]);
    live.close();
  });
});

describe("search terms in another scope (docs/redaction.md 4.4)", () => {
  it("a failing scope is named by code, the next one is still cleared, and the redaction goes through", async () => {
    const word = canaryWord();
    const live = freshLive(word);
    live.scopes.close();
    const scopes = new ScopeStore({ dataDir: live.dataDir, scopes: ["acme", "beta", "gamma"], ops: live.ops, now: () => NOW, log: live.replay.log });
    scopes.create("beta");
    scopes.create("gamma");
    const beta = scopes.open("beta");
    const gamma = scopes.open("gamma");
    const row = { id: "hit", at: NOW.toISOString(), grant_id: "service:1", channel: "api", operation: "search", outcome: 200, cross_scope: 1, refs: "[]", terms: JSON.stringify([word]), variants: "{}", stages: '{"a":1}', input_sha256: "c".repeat(64) };
    for (const db of [beta, gamma]) insert(db, "search_log", row);
    vi.spyOn(beta, "transaction").mockImplementation(() => {
      throw new Database.SqliteError("disk I/O error", "SQLITE_IOERR");
    });
    const outcome = await redact({ ...deps(live), scopes }, request([`rule/${RULE}`]));
    expect(outcome.tombstones).toHaveLength(1);
    expect(gamma.prepare("SELECT terms FROM search_log WHERE id = 'hit'").pluck().get()).toBe(JSON.stringify([word]));
    scrubOtherScopes({ ...deps(live), scopes }, "acme", outcome.foreign);
    const line = live.logs.find((l) => l.includes("redaction-foreign-scrub-failed")) ?? "{}";
    expect(JSON.parse(line)).toMatchObject({ scope: "beta", code: "SQLITE_IOERR" });
    expect(line).not.toContain(word);
    expect(gamma.prepare("SELECT terms FROM search_log WHERE id = 'hit'").pluck().get()).toBe("[]");
    scopes.close();
    live.ops.close();
  });
});

describe("a work folder that cannot be removed (docs/redaction.md 4.4)", () => {
  it.skipIf(process.getuid?.() === 0)("keeps the purge pending; the retry waits for the backup lock, removes it, and only then says purged", async () => {
    const word = canaryWord();
    const live = freshLive(word);
    const stuck = join(live.dataDir, ".backup-killed");
    const inner = join(stuck, "inner");
    mkdirSync(inner, { recursive: true, mode: 0o700 });
    writeFileSync(join(inner, "copy.sqlite"), word);
    chmodSync(inner, 0o500);
    const outcome = await redact(deps(live), request([`rule/${RULE}`]));
    expect(outcome.purge).toBe("pending");
    expect(live.ops.purgeState("acme-t0001")).toBe("pending");
    expect(live.logs.join("")).toContain("work-leftover-remove-failed");
    expect(live.logs.join("")).not.toContain(word);

    const lock = new BackupLock();
    retryPendingPurges(live.replay, lock, (scope) => live.scopes.open(scope));
    expect(live.ops.purgeState("acme-t0001")).toBe("pending");

    chmodSync(inner, 0o700);
    const release = lock.tryAcquire("run");
    retryPendingPurges(live.replay, lock, (scope) => live.scopes.open(scope));
    expect(existsSync(stuck), "a running job's folder stays").toBe(true);
    expect(live.ops.purgeState("acme-t0001")).toBe("pending");
    release?.();

    retryPendingPurges(live.replay, lock, (scope) => live.scopes.open(scope));
    expect(existsSync(stuck)).toBe(false);
    expect(live.ops.purgeState("acme-t0001")).toBe("purged");
    live.close();
  });

  it("an open does not call a purge purged while a work folder lies there, and removes nothing without the lock", () => {
    const live = freshLive(canaryWord());
    live.ops.journalRedactions([{ id: "acme-t0001", scope: "acme", seq: 1, target: `rule/${RULE}`, category: "other", decidedBy: "person:1", decidedByIdentity: "anna@example.org", redactedAt: NOW.toISOString(), rotateRequested: false }]);
    const dataDir = live.dataDir;
    live.close();
    mkdirSync(join(dataDir, ".probe-running"), { mode: 0o700 });
    const again = liveStores(dataDir);
    again.scopes.open("acme");
    expect(again.ops.purgeState("acme-t0001")).toBe("pending");
    expect(existsSync(join(dataDir, ".probe-running"))).toBe(true);
    again.close();
  });
});

describe("search terms in another scope: twins, a busy file and the replay (docs/redaction.md 4.4)", () => {
  const LOG = { at: NOW.toISOString(), grant_id: "service:1", channel: "api", operation: "search", outcome: 200, cross_scope: 1, variants: "{}", stages: '{"a":1}', input_sha256: "c".repeat(64) };

  function twoScopes(word: string): { live: Live; scopes: ScopeStore; beta: Db; acme: Db } {
    const live = freshLive(word);
    live.scopes.close();
    const scopes = new ScopeStore({ dataDir: live.dataDir, scopes: ["acme", "beta"], ops: live.ops, now: () => NOW, log: live.replay.log });
    scopes.create("beta");
    return { live, scopes, beta: scopes.open("beta"), acme: scopes.open("acme") };
  }

  it("clears the twin of a row its own scope cleared by ref, though no token of the removed text stands in it", async () => {
    const { live, scopes, beta, acme } = twoScopes(canaryWord());
    const shared = { ...LOG, id: "search-1", terms: '["umschrieben"]' };
    insert(acme, "search_log", { ...shared, refs: `["rule/${RULE}@2"]` });
    insert(beta, "search_log", { ...shared, refs: "[]" });
    insert(beta, "search_log", { ...LOG, id: "search-2", refs: "[]", terms: '["umschrieben"]' });
    const { foreign } = await redact({ ...deps(live), scopes }, request([`rule/${RULE}`]));
    scrubOtherScopes({ ...deps(live), scopes }, "acme", foreign);
    expect(beta.prepare("SELECT terms FROM search_log WHERE id = 'search-1'").pluck().get()).toBe("[]");
    expect(beta.prepare("SELECT terms FROM search_log WHERE id = 'search-2'").pluck().get()).toBe('["umschrieben"]');
    scopes.close();
    live.ops.close();
  });

  it("a reader in the other file: the row is cleared, and the log names the scope with the code busy", async () => {
    const word = canaryWord();
    const { live, scopes, beta } = twoScopes(word);
    insert(beta, "search_log", { ...LOG, id: "hit", refs: "[]", terms: JSON.stringify([word]) });
    const reader = openConnection(scopes.path("beta"), { mustExist: true });
    reader.exec("BEGIN");
    reader.prepare("SELECT count(*) FROM search_log").get();
    const { foreign } = await redact({ ...deps(live), scopes }, request([`rule/${RULE}`]));
    scrubOtherScopes({ ...deps(live), scopes }, "acme", foreign);
    reader.exec("COMMIT");
    reader.close();
    expect(beta.prepare("SELECT terms FROM search_log WHERE id = 'hit'").pluck().get()).toBe("[]");
    const line = live.logs.find((l) => l.includes("redaction-foreign-scrub-failed")) ?? "{}";
    expect(JSON.parse(line)).toMatchObject({ level: "error", scope: "beta", code: "busy" });
    scopes.close();
    live.ops.close();
  });

  it("with litestream a reader is the normal case: the same line, as a warning", async () => {
    const word = canaryWord();
    const { live, scopes, beta } = twoScopes(word);
    insert(beta, "search_log", { ...LOG, id: "hit", refs: "[]", terms: JSON.stringify([word]) });
    const reader = openConnection(scopes.path("beta"), { mustExist: true });
    reader.exec("BEGIN");
    reader.prepare("SELECT count(*) FROM search_log").get();
    const litestream = { ...deps(live), backup: { kind: "litestream", target: "s3://b/g", prefix: "g", deadman_url: "https://hc.example.org/x", retention_days: 30, max_plain_bytes: 2 ** 30 } as Config["backup"], scopes };
    const { foreign } = await redact(litestream, request([`rule/${RULE}`]));
    scrubOtherScopes(litestream, "acme", foreign);
    reader.exec("COMMIT");
    reader.close();
    const line = live.logs.find((l) => l.includes("redaction-foreign-scrub-failed")) ?? "{}";
    expect(JSON.parse(line)).toMatchObject({ level: "warn", scope: "beta", code: "busy" });
    scopes.close();
    live.ops.close();
  });

  it("a replay clears no other scope and says so in the log: scope and count, no token", () => {
    const word = canaryWord();
    const live = freshLive(word);
    live.ops.journalRedactions([{ id: "acme-t0001", scope: "acme", seq: 1, target: `rule/${RULE}`, category: "other", decidedBy: "person:1", decidedByIdentity: "anna@example.org", redactedAt: NOW.toISOString(), rotateRequested: false }]);
    const dataDir = live.dataDir;
    live.close();
    const again = liveStores(dataDir);
    again.scopes.open("acme");
    const line = again.logs.find((l) => l.includes("redaction-foreign-scrub-skipped")) ?? "{}";
    expect(JSON.parse(line)).toMatchObject({ scope: "acme", count: 1 });
    expect(line).not.toContain(word);
    again.close();
  });
});

describe("the twins of cleared rows wait until they are gone (docs/redaction.md 4.4)", () => {
  const LOG = { at: NOW.toISOString(), grant_id: "service:1", channel: "api", operation: "search", outcome: 200, cross_scope: 1, variants: "{}", stages: '{"a":1}', input_sha256: "c".repeat(64) };
  const NAMES = ["acme", "beta"] as const;

  /** The wiring of `src/main.ts` for two scopes. */
  function durable(dataDir: string, backup: Config["backup"] = COPY): Live {
    const logs: string[] = [];
    const log = jsonLogger((line) => logs.push(line), () => NOW);
    const ops = OpsStore.open(dataDir, () => NOW);
    const replay: ReplayDeps = { ops, lexical: DEFAULT_OPTIONS, backup, log, dataDir, configured: NAMES };
    const scopes = new ScopeStore({ dataDir, scopes: [...NAMES], ops, now: () => NOW, log, afterOpen: (scope, db) => { replayIntoLive(replay, scope, db); } });
    return { dataDir, ops, scopes, logs, replay, close: () => { scopes.close(); ops.close(); } };
  }

  /** A canary in `acme`, and one search over both scopes that hit the rule, so one id stands in both files. */
  function searched(word: string, backup: Config["backup"] = COPY): Live {
    const live = durable(tempDir(), backup);
    live.scopes.create("acme");
    live.scopes.create("beta");
    const acme = live.scopes.open("acme");
    seedCanary(acme, word);
    live.scopes.recordWrite("acme");
    insert(acme, "search_log", { ...LOG, id: "twin", terms: '["umschrieben"]', refs: `["rule/${RULE}@2"]` });
    const beta = live.scopes.open("beta");
    insert(beta, "search_log", { ...LOG, id: "twin", terms: '["umschrieben"]', refs: "[]" });
    insert(beta, "search_log", { ...LOG, id: "only-here", terms: JSON.stringify([word]), refs: "[]" });
    return live;
  }
  const termsOf = (db: Db, id: string): unknown => db.prepare("SELECT terms FROM search_log WHERE id = ?").pluck().get(id);
  const everyDeps = (live: Live): RedactDeps => ({ ...deps(live), scopes: live.scopes });

  it("a scope locked during the clearing: the twin goes at its next open; the term without a twin stays, as section 2 says", async () => {
    const word = canaryWord();
    const live = searched(word);
    live.scopes.lockAfterFailedRedaction("beta");
    const { foreign } = await redact(everyDeps(live), request([`rule/${RULE}`]));
    scrubOtherScopes(everyDeps(live), "acme", foreign);
    expect(live.ops.foreignScrubIds("beta")).toEqual(["twin"]);
    const { dataDir } = live;
    live.close();
    const again = durable(dataDir);
    expect(again.ops.foreignScrubIds("beta")).toEqual(["twin"]);
    const beta = again.scopes.open("beta");
    expect(termsOf(beta, "twin")).toBe("[]");
    expect(termsOf(beta, "only-here")).toBe(JSON.stringify([word]));
    expect(again.ops.foreignScrubIds("beta")).toEqual([]);
    again.close();
  });

  it("the process dies between the commit and the clearing: the twin goes at the next open", async () => {
    const live = searched(canaryWord());
    await redact(everyDeps(live), request([`rule/${RULE}`]));
    const { dataDir } = live;
    live.close();
    const again = durable(dataDir);
    expect(termsOf(again.scopes.open("beta"), "twin")).toBe("[]");
    expect(again.ops.foreignScrubIds("beta")).toEqual([]);
    again.close();
  });

  it("a replay reads the ids before its commit, and the other scope clears them", () => {
    const word = canaryWord();
    const live = searched(word);
    live.ops.journalRedactions([{ id: "acme-t0001", scope: "acme", seq: 1, target: `rule/${RULE}`, category: "other", decidedBy: "person:1", decidedByIdentity: "anna@example.org", redactedAt: NOW.toISOString(), rotateRequested: false }]);
    const { dataDir } = live;
    live.close();
    const again = durable(dataDir);
    const acme = again.scopes.open("acme");
    expect(termsOf(acme, "twin")).toBe("[]");
    expect(again.ops.foreignScrubIds("beta")).toEqual(["twin"]);
    expect(again.logs.join("")).toContain("redaction-foreign-scrub-skipped");
    expect(again.logs.join("")).not.toContain(word);
    expect(termsOf(again.scopes.open("beta"), "twin")).toBe("[]");
    expect(again.ops.foreignScrubIds("beta")).toEqual([]);
    again.close();
  });

  it("busy: the row is cleared, the id stays through every retry until a compaction passes", async () => {
    const live = searched(canaryWord());
    const beta = live.scopes.open("beta");
    const reader = openConnection(live.scopes.path("beta"), { mustExist: true });
    reader.exec("BEGIN");
    reader.prepare("SELECT count(*) FROM search_log").get();
    const { foreign } = await redact(everyDeps(live), request([`rule/${RULE}`]));
    scrubOtherScopes(everyDeps(live), "acme", foreign);
    expect(termsOf(beta, "twin")).toBe("[]");
    expect(live.ops.foreignScrubIds("beta")).toEqual(["twin"]);
    const lock = new BackupLock();
    const open = (scope: string): Db => live.scopes.open(scope);
    retryPendingPurges(live.replay, lock, open);
    expect(live.ops.foreignScrubIds("beta")).toEqual(["twin"]);
    reader.exec("COMMIT");
    reader.close();
    retryPendingPurges(live.replay, lock, open);
    expect(live.ops.foreignScrubIds("beta")).toEqual([]);
    live.close();
  });

  it("a retry waits while a job holds the lock", async () => {
    const live = searched(canaryWord());
    await redact(everyDeps(live), request([`rule/${RULE}`]));
    const lock = new BackupLock();
    const release = lock.tryAcquire("run");
    retryPendingPurges(live.replay, lock, (scope) => live.scopes.open(scope));
    expect(live.ops.foreignScrubIds("beta")).toEqual(["twin"]);
    release?.();
    retryPendingPurges(live.replay, lock, (scope) => live.scopes.open(scope));
    expect(live.ops.foreignScrubIds("beta")).toEqual([]);
    live.close();
  });

  it("litestream: the id goes once the row is cleared, or it would compact every minute for good", async () => {
    const litestream = { kind: "litestream", target: "s3://b/g", prefix: "g", deadman_url: "https://hc.example.org/x", retention_days: 30, max_plain_bytes: 2 ** 30 } as Config["backup"];
    const live = searched(canaryWord(), litestream);
    const reader = openConnection(live.scopes.path("beta"), { mustExist: true });
    reader.exec("BEGIN");
    reader.prepare("SELECT count(*) FROM search_log").get();
    const withReplica: RedactDeps = { ...deps(live, litestream), scopes: live.scopes };
    const { foreign } = await redact(withReplica, request([`rule/${RULE}`]));
    scrubOtherScopes(withReplica, "acme", foreign);
    reader.exec("COMMIT");
    reader.close();
    expect(termsOf(live.scopes.open("beta"), "twin")).toBe("[]");
    expect(live.ops.foreignScrubIds("beta")).toEqual([]);
    live.close();
  });

  it("an id without a row in that scope costs it no compaction in the direct run", async () => {
    const word = canaryWord();
    const live = durable(tempDir());
    live.scopes.create("acme");
    live.scopes.create("beta");
    const acme = live.scopes.open("acme");
    seedCanary(acme, word);
    live.scopes.recordWrite("acme");
    insert(acme, "search_log", { ...LOG, id: "alone", terms: '["umschrieben"]', refs: `["rule/${RULE}@2"]` });
    const beta = live.scopes.open("beta");
    const exec = vi.spyOn(beta, "exec");
    const { foreign } = await redact(everyDeps(live), request([`rule/${RULE}`]));
    expect(live.ops.foreignScrubIds("beta")).toEqual(["alone"]);
    scrubOtherScopes(everyDeps(live), "acme", foreign);
    expect(live.ops.foreignScrubIds("beta")).toEqual([]);
    expect(exec).not.toHaveBeenCalled();
    live.close();
  });
});

describe("a retry leaves the archive written after the tombstone (docs/redaction.md 4.4)", () => {
  it("deletes what is stamped up to the newest tombstone, with its .sha256, and nothing newer", async () => {
    const exportDir = tempDir("groundnote-export-");
    const backup = { ...COPY, export_directory: exportDir };
    const live = freshLive(canaryWord(), backup);
    await redact(deps(live, backup), request([`rule/${RULE}`]));
    const directory = join(exportDir, "acme");
    mkdirSync(directory, { recursive: true });
    const older = "acme-export-20200101T000000.123Z-1a2b3c4d.tar.gz.age";
    const sameSecond = "acme-export-20261105T120000.900Z-1a2b3c4d.tar.gz.age";
    const nextSecond = "acme-export-20261105T120001.000Z-1a2b3c4d.tar.gz.age";
    const secondsOnly = "acme-export-20991231T235959Z.tar.gz.age";
    const noMonth = "acme-export-20261305T120000.000Z-1a2b3c4d.tar.gz.age";
    for (const file of [older, `${older}.sha256`, sameSecond, nextSecond, `${nextSecond}.sha256`, secondsOnly, noMonth, "acme-export-unstamped.tar.gz"]) writeFileSync(join(directory, file), "x");
    const outcome = finishPurgeOnce(live.scopes.open("acme"), "acme", backup);
    expect(outcome.exports).toBe(5);
    expect(readdirSync(directory).sort()).toEqual([nextSecond, `${nextSecond}.sha256`, secondsOnly].sort());
    live.close();
  });
});

describe("an export volume that is away (docs/redaction.md 4.4)", () => {
  it("a missing root keeps the purge pending, and the retry ends it once the root is back", async () => {
    const root = join(realpathSync(tempDir("groundnote-exports-")), "volume");
    const backup = { ...COPY, export_directory: root };
    const live = freshLive(canaryWord(), backup);
    expect((await redact(deps(live, backup), request([`rule/${RULE}`]))).purge).toBe("pending");
    expect(finishPurgeOnce(live.scopes.open("acme"), "acme", backup).state).toBe("pending");
    mkdirSync(root);
    expect(finishPurgeOnce(live.scopes.open("acme"), "acme", backup).state).toBe("purged");
    live.close();
  });

  it("repeats no VACUUM while only the volume holds the purge, and compacts again for a new tombstone", async () => {
    const root = join(realpathSync(tempDir("groundnote-exports-")), "volume");
    const backup = { ...COPY, export_directory: root };
    const live = freshLive(canaryWord(), backup);
    await redact(deps(live, backup), request([`rule/${RULE}`]));
    const db = live.scopes.open("acme");
    const exec = vi.spyOn(db, "exec");
    const vacuums = (): number => exec.mock.calls.filter(([sql]) => sql === "VACUUM").length;
    for (let i = 0; i < 3; i += 1) expect(finishPurgeOnce(db, "acme", backup).state).toBe("pending");
    expect(vacuums()).toBe(1);
    await redact(deps(live, backup), request([`link/${LINK}`]));
    const before = vacuums();
    expect(finishPurgeOnce(db, "acme", backup).state).toBe("pending");
    expect(vacuums()).toBe(before + 1);
    live.close();
  });

  it("with the mount guard: a root without a mount keeps the purge pending in the request and in the retry", async () => {
    const backup = { ...COPY, export_directory: realpathSync(tempDir("groundnote-exports-")) };
    const live = freshLive(canaryWord(), backup);
    const mountGuard = (path: string): boolean => path === backup.export_directory;
    expect((await redact({ ...deps(live, backup), mountGuard }, request([`rule/${RULE}`]))).purge).toBe("pending");
    expect(finishPurgeOnce(live.scopes.open("acme"), "acme", backup, mountGuard).state).toBe("pending");
    expect(finishPurgeOnce(live.scopes.open("acme"), "acme", backup).state).toBe("purged");
    live.close();
  });
});

describe("a compaction that fails while a file is opened (docs/redaction.md 4.4)", () => {
  it("leaves the purge pending and does not lock the scope", () => {
    const live = freshLive(canaryWord());
    live.ops.journalRedactions([{ id: "acme-t0001", scope: "acme", seq: 1, target: `rule/${RULE}`, category: "other", decidedBy: "person:1", decidedByIdentity: "anna@example.org", redactedAt: NOW.toISOString(), rotateRequested: false }]);
    live.scopes.close();
    const scopes = new ScopeStore({
      dataDir: live.dataDir, scopes: ["acme"], ops: live.ops, now: () => NOW, log: live.replay.log,
      afterOpen: (scope, db) => {
        const exec = db.exec.bind(db);
        vi.spyOn(db, "exec").mockImplementation((sql: string) => {
          if (sql === "VACUUM") throw new Database.SqliteError("database or disk is full", "SQLITE_FULL");
          return exec(sql);
        });
        replayIntoLive(live.replay, scope, db);
      },
    });
    scopes.open("acme");
    expect(scopes.lockReason("acme")).toBeUndefined();
    expect(live.ops.purgeState("acme-t0001")).toBe("pending");
    expect(live.logs.join("")).toContain("redaction-purge-failed");
    scopes.close();
    live.ops.close();
  });
});

describe("refusals and the audit", () => {
  it("refuses an invalid, an unknown and an already redacted target, and journals nothing", async () => {
    const word = canaryWord();
    const live = freshLive(word);
    const refused = async (targets: string[]): Promise<unknown> => redact(deps(live), request(targets)).catch((error: unknown) => (error instanceof RedactionRefused ? error.code : error));
    expect(await refused([`rule/${RULE}@1`])).toBe("invalid-target");
    expect(await refused(["source/manual:service:1"])).toBe("invalid-target");
    expect(await refused(["rule/acme-0999"])).toBe("not-found");
    expect(live.ops.redactionJournal("acme")).toEqual([]);
    await redact(deps(live), request([`rule/${RULE}`]));
    expect(await refused([`rule/${RULE}`])).toBe("already-redacted");
    expect(live.ops.redactionJournal("acme")).toHaveLength(1);
    live.close();
  });

  it("runs the audit in the scope transaction: its row commits with the tombstones", async () => {
    const live = freshLive(canaryWord());
    await redact(deps(live), request([`link/${LINK}`], {
      audit: (db, tombstones) => {
        expect(db.inTransaction).toBe(true);
        insert(db, "search_log", { id: "audit", at: NOW.toISOString(), grant_id: "person:1", channel: "approval", operation: "redact", outcome: 200, cross_scope: 0, refs: JSON.stringify(tombstones.flatMap((t) => [t.id, t.target])), terms: null, variants: null, stages: null, input_sha256: null });
      },
    }));
    expect(live.scopes.open("acme").prepare("SELECT refs FROM search_log WHERE id = 'audit'").get()).toEqual({ refs: `["acme-t0001","link/${LINK}"]` });
    live.close();
  });
});

describe("targets", () => {
  it("parses per kind: a mail id may hold an @, a rule ref may not", () => {
    expect(parseTarget(`source/${MAIL}`)).toEqual({ kind: "source", id: MAIL });
    for (const bad of [`rule/${RULE}@1`, `entity/${ENTITY}@2`, "source/manual:x", "attachment/x#1", "rule/", "nonsense"]) expect(parseTarget(bad), bad).toBeUndefined();
  });

  it("offers links preselected and citing rules not, up to 49, and names the rest", () => {
    const live = freshLive(canaryWord());
    const db = live.scopes.open("acme");
    insert(db, "link", { follows_proposal: 0, seq: 2, id: "acme-l0002", from_ref: `attachment/${MEETING}#1`, to_ref: `entity/${ENTITY}`, type: "mentions", origin: "human", confidence: null, reason: "steht im Anhang", evidence: null, valid_from: "2026-03-12T10:00:00Z", valid_to: null, created_at: "2026-03-12T10:00:00Z", created_by: "person:1" });
    expect(dependentsOf(db, { kind: "source", id: MEETING })).toEqual({
      dependents: [{ ref: "link/acme-l0002", kind: "link", preselected: true, required: false }, { ref: `rule/${RULE}`, kind: "rule", preselected: false, required: false }],
      truncated: 0,
    });
    for (let seq = 4; seq < 60; seq++) {
      insert(db, "rule", ruleRow(seq));
      insert(db, "rule_version", version({ rule_id: `acme-${String(seq).padStart(4, "0")}`, source_id: MEETING }));
    }
    const many = dependentsOf(db, { kind: "source", id: MEETING });
    expect(many.dependents).toHaveLength(49);
    expect(many.truncated).toBe(9);
    live.close();
  });

  describe("a chain of merged duplicates (A to B to the target)", () => {
    const entity = (db: Db, seq: number, id: string, name: string): void => {
      insert(db, "entity", { seq, id, scope: "acme", created_at: AT, created_by: "agent" });
      insert(db, "entity_version", { id, version: 1, type: "department", name, aliases: "[]", parent_id: null, status: "unconfirmed", valid_from: "2026-03-12", valid_to: null, evidence: null, change: "create", channel: "mcp", changed_by: "service:1", changed_at: AT, reason: "angelegt" });
      insert(db, "entity_closure", { ancestor_id: id, descendant_id: id, depth: 0 });
    };
    const merged = (db: Db, seq: number, from: string, to: string, verdict = "confirm"): void => {
      const id = `acme-l${String(seq).padStart(4, "0")}`;
      insert(db, "link", { follows_proposal: 0, seq, id, from_ref: `entity/${from}`, to_ref: `entity/${to}`, type: "same_as", origin: "proposed", confidence: 0.9, reason: "gleich", evidence: null, valid_from: AT, valid_to: null, created_at: AT, created_by: "service:1" });
      insert(db, "review", { via: "single", seq: seq + 10, id: `acme-r${String(seq + 10).padStart(4, "0")}`, target: `link/${id}`, verdict, decided_by: "person:1", decided_by_identity: "anna@example.org", decided_at: AT, reason: verdict === "confirm" ? null : "nicht dieselbe", new_version: null });
    };
    const A = "acme-e0002";
    const B = "acme-e0003";

    function chain(): { db: Db; close: () => void } {
      const live = freshLive(canaryWord());
      const db = live.scopes.open("acme");
      entity(db, 2, A, "Vorgänger Eins");
      entity(db, 3, B, "Vorgänger Zwei");
      merged(db, 2, A, B);
      merged(db, 3, B, ENTITY);
      return { db, close: () => { live.close(); } };
    }

    it("offers the predecessors first, preselected, with the links of each", () => {
      const { db, close } = chain();
      const { dependents, truncated } = dependentsOf(db, { kind: "entity", id: ENTITY });
      expect(dependents.slice(0, 2).map((d) => d.ref).sort()).toEqual([`entity/${A}`, `entity/${B}`]);
      expect(dependents.slice(0, 2).every((d) => d.kind === "entity" && d.preselected)).toBe(true);
      expect(dependents.map((d) => d.ref)).toEqual(expect.arrayContaining(["link/acme-l0002", "link/acme-l0003", `link/${LINK}`]));
      expect(new Set(dependents.map((d) => d.ref)).size).toBe(dependents.length);
      expect(truncated).toBe(0);
      close();
    });

    const entitiesOf = (db: Db, id: string): string[] => dependentsOf(db, { kind: "entity", id }).dependents.filter((d) => d.kind === "entity").map((d) => d.ref);

    it("leaves out a predecessor that already has a tombstone, and a merge no person confirmed, and keeps the rest", () => {
      const { db, close } = chain();
      tombstone(db, `entity/${B}`);
      expect(entitiesOf(db, ENTITY)).toEqual([`entity/${A}`]);
      entity(db, 4, "acme-e0004", "Nur Vorschlag");
      merged(db, 4, "acme-e0004", ENTITY, "reject");
      expect(entitiesOf(db, ENTITY)).toEqual([`entity/${A}`]);
      close();
    });

    it("offers every member of a loop A to B to the target to A", () => {
      const { db, close } = chain();
      merged(db, 4, ENTITY, A);
      expect(entitiesOf(db, ENTITY)).toEqual([`entity/${A}`, `entity/${B}`]);
      close();
    });

    it("offers both ends of an entity merged twice, whatever row came last", () => {
      const { db, close } = chain();
      entity(db, 4, "acme-e0004", "Zweiter Ausgang");
      merged(db, 4, A, "acme-e0004");
      expect(entitiesOf(db, ENTITY)).toEqual([`entity/${A}`, `entity/${B}`, "entity/acme-e0004"]);
      expect(entitiesOf(db, B)).toEqual([`entity/${A}`, "entity/acme-e0004", `entity/${ENTITY}`].sort());
      close();
    });

    it("offers the whole group for a target in the middle of the chain", () => {
      const { db, close } = chain();
      expect(entitiesOf(db, B)).toEqual([`entity/${ENTITY}`, `entity/${A}`]);
      close();
    });

    it("does not lose a predecessor to the limit of 49", () => {
      const { db, close } = chain();
      for (let seq = 10; seq < 80; seq++) {
        entity(db, seq, `acme-e${String(seq).padStart(4, "0")}`, `Nachbar ${String(seq)}`);
        insert(db, "link", { follows_proposal: 0, seq, id: `acme-l${String(seq).padStart(4, "0")}`, from_ref: `entity/${ENTITY}`, to_ref: `entity/acme-e${String(seq).padStart(4, "0")}`, type: "concerns", origin: "proposed", confidence: 0.7, reason: "Bezug", evidence: null, valid_from: AT, valid_to: null, created_at: AT, created_by: "service:1" });
      }
      const refs = dependentsOf(db, { kind: "entity", id: ENTITY }).dependents.map((d) => d.ref);
      expect(refs).toHaveLength(49);
      expect(refs).toEqual(expect.arrayContaining([`entity/${A}`, `entity/${B}`]));
      close();
    });

    it("offers no entity for a rule or a link", () => {
      const { db, close } = chain();
      expect(dependentsOf(db, { kind: "rule", id: RULE }).dependents.filter((d) => d.kind === "entity")).toEqual([]);
      expect(dependentsOf(db, { kind: "link", id: "acme-l0003" }).dependents.filter((d) => d.kind === "entity")).toEqual([]);
      close();
    });
  });

  it("counts covered rows and stamps a target; a new version changes the stamp", () => {
    const live = freshLive(canaryWord());
    const db = live.scopes.open("acme");
    const target = { kind: "rule" as const, id: RULE };
    expect(coveredRows(db, target)).toEqual({ rule_version: 2, decision: 1, trust_ask: 0 });
    const stamp = stampOf(db, target);
    expect(stamp).toMatchObject({ rows: 3, max_version: 2 });
    expect(stamp.max_decision).toBeGreaterThan(0);
    insert(db, "rule_version", nextRuleVersion(db, RULE, { status: "superseded", valid_until: "2026-04-01", changed_by: "person:1" }));
    expect(stampOf(db, target).max_version).toBe(3);
    expect(stampOf(db, { kind: "entity", id: ENTITY })).toMatchObject({ rows: 2, max_version: 1, max_decision: 1 });
    expect(stampOf(db, { kind: "link", id: LINK })).toMatchObject({ rows: 2, max_version: 0, max_decision: 2 });
    expect(stampOf(db, { kind: "source", id: MAIL }).max_version).toBe(2);
    live.close();
  });
});

describe("the indexer never brings a redacted rule back (4.3)", () => {
  it("names it nowhere, and discards a row with the marker's own hash and a batch held back over the redaction", async () => {
    const live = freshLive(canaryWord());
    const db = live.scopes.open("acme");
    const before = indexStats(db, SPEC).total;
    const held = missingVectors(db, SPEC, { force: true }).find((row) => row.seq === 1);
    expect(held).toBeDefined();
    await redact(deps(live), request([`rule/${RULE}`]));

    expect(missingVectors(db, SPEC).map((row) => row.seq)).not.toContain(1);
    expect(missingVectors(db, SPEC, { force: true }).map((row) => row.seq)).not.toContain(1);
    expect(nearest(db, SPEC, Float32Array.of(1, 0, 0, 0), 10, true).map((n) => n.ruleId)).not.toContain(RULE);
    expect(indexStats(db, SPEC).total).toBe(before - 1);
    expect(searchable(db, SPEC).total).toBe(before - 1);

    const row = { seq: 1, version: 2, model: SPEC.id, dims: SPEC.dims, vector: Float32Array.of(1, 0, 0, 0) };
    expect(writeVectors(db, [{ ...row, textSha256: MARKER_TEXT_HASH }], NOW)).toEqual({ written: 0, discarded: 1 });
    expect(writeVectors(db, [{ ...row, textSha256: textSha256(held?.text ?? "") }], NOW)).toEqual({ written: 0, discarded: 1 });
    expect(db.prepare("SELECT count(*) AS n FROM vec_rule WHERE seq = 1").get()).toEqual({ n: 0 });
    live.close();
  });

  it("a real indexer pass with a fake embedder writes no vector of the rule again", async () => {
    const live = freshLive(canaryWord());
    await redact(deps(live), request([`rule/${RULE}`]));
    const embedder = new FakeEmbedder();
    const indexer = startVectorIndexer({ handle: fakeHandle(embedder, FAKE_SPEC), scopes: ["acme"], exists: (s) => live.scopes.exists(s), open: (s) => live.scopes.open(s), now: () => NOW, log: jsonLogger(() => undefined), debounceMs: 1 });
    indexer.notify("acme");
    await vi.waitFor(() => {
      const status = indexer.status("acme");
      expect(status.running).toBe(false);
      expect(status.embedded).toBe(status.total);
    });
    await indexer.stop();
    const db = live.scopes.open("acme");
    expect(db.prepare("SELECT count(*) AS n FROM vec_rule WHERE seq = 1").get()).toEqual({ n: 0 });
    expect(embedder.calls.flatMap((call) => call.texts).filter((text) => text.includes(REDACTED_TEXT))).toEqual([]);
    expect(db.prepare("SELECT count(*) AS n FROM vec_rule WHERE seq = 2").get()).toEqual({ n: 1 });
    live.close();
  });
});

describe("post-commit purge", () => {
  it("deletes the scope's archives and only those, plaintext or encrypted, with their hashes", async () => {
    const exportDir = tempDir();
    const backup: Config["backup"] = { ...COPY, export_directory: exportDir };
    mkdirSync(join(exportDir, "acme"));
    mkdirSync(join(exportDir, "beta"));
    for (const name of ["acme-export-1.tar.gz", "acme-export-1.tar.gz.sha256", "acme-export-2.tar.gz.age", "other.txt"]) writeFileSync(join(exportDir, "acme", name), "x");
    writeFileSync(join(exportDir, "beta", "beta-export-1.tar.gz"), "x");
    const live = freshLive(canaryWord(), backup);
    const outcome = await redact(deps(live, backup), request([`link/${LINK}`]));
    expect(outcome.removed.exports).toBe(3);
    expect(readdirSync(join(exportDir, "acme"))).toEqual(["other.txt"]);
    expect(readdirSync(join(exportDir, "beta"))).toEqual(["beta-export-1.tar.gz"]);
    live.close();
  });

  it("a held checkpoint stays pending after five retries, and the retry of main finishes it", async () => {
    const word = canaryWord();
    const live = freshLive(word);
    const db = live.scopes.open("acme");
    const reader = openConnection(live.scopes.path("acme"), { mustExist: true });
    reader.exec("BEGIN");
    reader.prepare("SELECT count(*) FROM rule").get();
    const waits: number[] = [];
    const outcome = await redact({ ...deps(live), wait: (ms) => { waits.push(ms); return Promise.resolve(); } }, request(CANARY_TARGETS));
    expect(outcome.purge).toBe("pending");
    expect(waits).toEqual([200, 200, 200, 200, 200]);
    expect(db.pragma("busy_timeout", { simple: true })).toBe(5000);
    expect(live.ops.pendingPurgeScopes()).toEqual(["acme"]);
    reader.exec("COMMIT");
    reader.close();

    retryPendingPurges(live.replay, new BackupLock(), (scope) => live.scopes.open(scope));
    expect(live.ops.pendingPurgeScopes()).toEqual([]);
    expect(live.ops.purgeState("acme-t0001")).toBe("purged");
    expect(filesHolding(live.dataDir, word)).toEqual([]);
    live.close();
  });

  it("an export directory it cannot read keeps the purge pending", async () => {
    const exportDir = tempDir();
    writeFileSync(join(exportDir, "acme"), "a file where the scope's directory belongs");
    const backup: Config["backup"] = { ...COPY, export_directory: exportDir };
    const live = freshLive(canaryWord(), backup);
    const outcome = await redact(deps(live, backup), request([`link/${LINK}`]));
    expect(outcome.purge).toBe("pending");
    expect(live.ops.purgeState("acme-t0001")).toBe("pending");
    live.close();
  });

  it("the retry names a scope it cannot open in the log and goes on", () => {
    const live = freshLive(canaryWord());
    live.ops.journalRedactions([{ id: "ghost-t0001", scope: "ghost", seq: 1, target: `link/${LINK}`, category: "other", decidedBy: "person:1", decidedByIdentity: "a@example.org", redactedAt: NOW.toISOString(), rotateRequested: false }]);
    live.ops.setPurgeState(["ghost-t0001"], "pending");
    retryPendingPurges(live.replay, new BackupLock(), (scope) => live.scopes.open(scope));
    expect(live.logs.join("\n")).toContain("redaction-purge-retry-failed");
    live.close();
  });

  it("Litestream answers litestream after one attempt, also while a reader holds the checkpoint", async () => {
    const backup: Config["backup"] = { kind: "litestream", target: "s3://b/g", prefix: "g", deadman_url: "https://hc.example.org/x", retention_days: 30, max_plain_bytes: 2 ** 30 };
    const live = freshLive(canaryWord(), backup);
    const reader = openConnection(live.scopes.path("acme"), { mustExist: true });
    reader.exec("BEGIN");
    reader.prepare("SELECT count(*) FROM rule").get();
    const waits: number[] = [];
    const outcome = await redact({ ...deps(live, backup), wait: (ms) => { waits.push(ms); return Promise.resolve(); } }, request([`link/${LINK}`]));
    expect(outcome.purge).toBe("litestream");
    expect(waits).toEqual([]);
    expect(live.ops.purgeState("acme-t0001")).toBe("litestream");
    reader.exec("COMMIT");
    reader.close();
    live.close();
  });
});

describe("journal and replay (§7)", () => {
  it("a crash after the journal, before the scope commit, converges at the next open", async () => {
    const word = canaryWord();
    const live = freshLive(word);
    const crash = new Error("killed before the commit");
    await expect(redact(deps(live), request(CANARY_TARGETS, { audit: () => { throw crash; } }))).rejects.toBe(crash);
    expect(live.ops.purgeState("acme-t0001")).toBe("journaled");
    expect(live.scopes.lockReason("acme")).toBe("redaction-replay-failed");
    expect(() => live.scopes.open("acme")).toThrow(/redaction-replay-failed/);
    live.close();
    expect(filesHolding(live.dataDir, word).length).toBeGreaterThan(0);

    const next = liveStores(live.dataDir);
    const db = next.scopes.open("acme");
    expect((db.prepare("SELECT target FROM redaction ORDER BY seq").pluck().all() as string[])).toEqual(CANARY_TARGETS);
    expect(residue(db)).toEqual([]);
    expect(next.ops.openPurges("acme")).toEqual([]);
    expect(next.ops.purgeState("acme-t0006")).toBe("purged");
    expect(filesHolding(next.dataDir, word)).toEqual([]);
    next.close();
  });

  it("a crash after the scope commit, before the post-commit purge, finishes it at the next open", async () => {
    const word = canaryWord();
    const live = freshLive(word);
    await redact(deps(live), request([`link/${LINK}`]));
    live.ops.setPurgeState(["acme-t0001"], "journaled");
    live.close();
    const next = liveStores(live.dataDir);
    next.scopes.open("acme");
    expect(next.ops.purgeState("acme-t0001")).toBe("purged");
    next.close();
  });

  it("replaying twice is a no-op", async () => {
    const live = freshLive(canaryWord());
    await redact(deps(live), request(CANARY_TARGETS));
    live.close();
    const next = liveStores(live.dataDir);
    const db = next.scopes.open("acme");
    const rows = (): unknown[] => [
      db.prepare("SELECT * FROM redaction").all(),
      db.prepare("SELECT * FROM redaction_seal").all(),
      db.prepare("SELECT * FROM search_log").all(),
      db.prepare("SELECT * FROM rule_version").all(),
      next.ops.redactionJournal("acme"),
      next.ops.purgeState("acme-t0001"),
    ];
    const before = JSON.stringify(rows());
    const walBefore = db.pragma("wal_checkpoint(PASSIVE)");
    replayIntoLive(next.replay, "acme", db);
    expect(JSON.stringify(rows())).toBe(before);
    expect(db.pragma("wal_checkpoint(PASSIVE)")).toEqual(walBefore);
    expect(next.logs.filter((line) => line.includes("redaction-replayed"))).toEqual([]);
    next.close();
  });

  it("a restored older file gets its tombstones before it answers, in the original order, person and time", async () => {
    const word = canaryWord();
    const live = freshLive(word);
    const older = join(tempDir(), "older.sqlite");
    snapshotTo(live.scopes.open("acme"), older);
    await redact(deps(live), request(CANARY_TARGETS, { category: "confidential" }));
    live.close();
    const path = join(live.dataDir, "scopes", "acme.sqlite");
    for (const suffix of ["-wal", "-shm"]) rmSync(`${path}${suffix}`, { force: true });
    copyFileSync(older, path);
    expect(filesHolding(live.dataDir, word).length).toBeGreaterThan(0);

    const next = liveStores(live.dataDir);
    const db = next.scopes.open("acme");
    expect(filesHolding(next.dataDir, word)).toEqual([]);
    expect(db.prepare("SELECT seq, id, target, category, decided_by, redacted_at FROM redaction WHERE seq = 1").get()).toEqual({ seq: 1, id: "acme-t0001", target: CANARY_TARGETS[0], category: "confidential", decided_by: "person:1", redacted_at: NOW.toISOString() });
    expect(residue(db)).toEqual([]);
    for (const table of fts5Tables(db)) expect(vocabularyHits(db, table, word), table).toEqual([]);
    next.close();
  });

  it("a tombstone only in the file comes back into the journal: ops.sqlite rewound after the restore", async () => {
    const word = canaryWord();
    const live = freshLive(word);
    const opsCopy = join(tempDir(), "ops.sqlite");
    const ops = openConnection(join(live.dataDir, "ops.sqlite"), { mustExist: true });
    snapshotTo(ops, opsCopy);
    ops.close();
    await redact(deps(live), request([`rule/${RULE}`, `link/${LINK}`], { rotateKey: true }));
    expect(live.ops.redactionJournal("acme").map((e) => e.rotateRequested)).toEqual([true, true]);
    live.close();
    const opsPath = join(live.dataDir, "ops.sqlite");
    for (const suffix of ["-wal", "-shm"]) rmSync(`${opsPath}${suffix}`, { force: true });
    copyFileSync(opsCopy, opsPath);

    const next = liveStores(live.dataDir);
    expect(next.ops.redactionJournal("acme")).toEqual([]);
    next.scopes.open("acme");
    const journal = next.ops.redactionJournal("acme");
    expect(journal.map((e) => [e.id, e.seq, e.target, e.rotateRequested])).toEqual([["acme-t0001", 1, `rule/${RULE}`, false], ["acme-t0002", 2, `link/${LINK}`, false]]);
    expect(next.ops.purgeState("acme-t0001")).toBe("purged");
    expect(next.logs.join("\n")).toContain('"journaled":2');
    next.close();
  });

  it("a journal the file cannot take locks the scope with redaction-replay-failed", () => {
    const live = freshLive(canaryWord());
    live.close();
    const next = liveStores(live.dataDir);
    const clash: JournalEntry = { id: "beta-t0001", scope: "acme", seq: 1, target: `link/${LINK}`, category: "other", decidedBy: "person:1", decidedByIdentity: "a@example.org", redactedAt: NOW.toISOString(), rotateRequested: false };
    next.ops.journalRedactions([clash]);
    expect(() => next.scopes.open("acme")).toThrow(/redaction-replay-failed/);
    expect(next.scopes.lockReason("acme")).toBe("redaction-replay-failed");
    expect(next.logs.join("\n")).toContain('"code":"SQLITE_CONSTRAINT_TRIGGER"');
    next.close();
  });

  it("a tombstone may name a target the file does not hold: it blocks the target from being created", () => {
    const live = freshLive(canaryWord());
    live.close();
    const next = liveStores(live.dataDir);
    next.ops.journalRedactions([{ id: "acme-t0001", scope: "acme", seq: 1, target: "source/mail:<never-seen@example.org>", category: "capture-error", decidedBy: "person:1", decidedByIdentity: "a@example.org", redactedAt: NOW.toISOString(), rotateRequested: false }]);
    const db = next.scopes.open("acme");
    expect(residue(db)).toEqual([]);
    expect(() => insert(db, "source", jamieSource({ id: "mail:<never-seen@example.org>", kind: "mail", thread: "mail:<never-seen@example.org>" }))).toThrow("redacted");
    next.close();
  });
});

describe("a copy (§7)", () => {
  async function olderCopy(word: string): Promise<{ live: Live; copy: string; journal: JournalEntry[] }> {
    const live = freshLive(word);
    const copy = join(tempDir(), "copy.sqlite");
    snapshotTo(live.scopes.open("acme"), copy);
    await redact(deps(live), request(CANARY_TARGETS));
    return { live, copy, journal: live.ops.redactionJournal("acme") };
  }

  it("gets the tombstones, holds no canary, and leaves no -wal or -shm", async () => {
    const word = canaryWord();
    const { live, copy, journal } = await olderCopy(word);
    expect(filesHolding(join(copy, ".."), word).length).toBeGreaterThan(0);
    expect(replayIntoCopy(copy, journal, { lexical: DEFAULT_OPTIONS, dataDir: live.dataDir })).toEqual({ applied: 7, residue: [] });
    expect(filesHolding(join(copy, ".."), word)).toEqual([]);
    expect(existsSync(`${copy}-wal`)).toBe(false);
    expect(existsSync(`${copy}-shm`)).toBe(false);
    expect(replayIntoCopy(copy, journal, { lexical: DEFAULT_OPTIONS, dataDir: live.dataDir })).toEqual({ applied: 0, residue: [] });
    live.close();
  });

  it("with a no-op apply trigger is refused before the writing open, and stays unchanged", async () => {
    const word = canaryWord();
    const { live, copy, journal } = await olderCopy(word);
    const forged = openConnection(copy, { mustExist: true });
    forged.exec("DROP TRIGGER redaction_apply; CREATE TRIGGER redaction_apply AFTER INSERT ON redaction BEGIN SELECT 1; END;");
    forged.close();
    const before = readFileSync(copy);
    const check = tombstonesApplied(copy, journal, { lexical: DEFAULT_OPTIONS, dataDir: live.dataDir });
    expect(check).toMatchObject({ check: "schema-expected", ok: false });
    expect(check?.detail).toContain("schema-unexpected");
    expect(check?.detail).not.toContain(word);
    expect(readFileSync(copy).equals(before)).toBe(true);
    live.close();
  });

  it("names a broken file in the check instead of throwing", async () => {
    const { live, copy, journal } = await olderCopy(canaryWord());
    const forged = openConnection(copy, { mustExist: true });
    forged.exec("DROP VIEW redaction_open; DROP TABLE redaction_seal;");
    forged.close();
    expect(tombstonesApplied(copy, journal, { lexical: DEFAULT_OPTIONS, dataDir: live.dataDir })).toMatchObject({ check: "schema-expected", ok: false });
    writeFileSync(copy, "x".repeat(4096));
    expect(tombstonesApplied(copy, journal, { lexical: DEFAULT_OPTIONS, dataDir: live.dataDir })).toMatchObject({ check: "tombstones-applied", ok: false, detail: "SQLITE_NOTADB" });
    live.close();
  });

  it("names forged log text in the check instead of throwing", async () => {
    const { live, copy, journal } = await olderCopy(canaryWord());
    const forged = openConnection(copy, { mustExist: true });
    insert(forged, "search_log", { id: "forged", at: NOW.toISOString(), grant_id: "service:1", channel: "api", operation: "search", outcome: 200, cross_scope: 0, refs: "[]", terms: "not json", variants: "{}", stages: "[]", input_sha256: null });
    forged.close();
    expect(tombstonesApplied(copy, journal, { lexical: DEFAULT_OPTIONS, dataDir: live.dataDir })).toEqual({ check: "tombstones-applied", ok: false, detail: "SyntaxError" });
    live.close();
  });

  it("verify and probe pass on a copy older than the redaction: replayed, it equals live", async () => {
    const word = canaryWord();
    const { live, copy } = await olderCopy(word);
    const directory = tempDir();
    mkdirSync(join(directory, "scopes"));
    copyFileSync(copy, join(directory, "scopes", "acme.sqlite"));
    const keyDir = await keyedDirectory(live.ops, ["acme"]);
    await seal(join(directory, "scopes", "acme.sqlite"), live.ops, "acme");
    const opsFile = openConnection(join(live.dataDir, "ops.sqlite"), { mustExist: true });
    snapshotTo(opsFile, join(directory, "ops.sqlite"));
    opsFile.close();
    await seal(join(directory, "ops.sqlite"), live.ops, INSTANCE_KEY);
    const backup: Config["backup"] = { kind: "copy", directory, deadman_url: "https://hc.example.org/x", retention_days: 30, max_plain_bytes: 2 ** 30 };
    const backupDeps = { dataDir: live.dataDir, zone: "Europe/Berlin", backup, scopes: live.scopes, ops: live.ops, runner: () => ({ status: 1, stderr: "" }), snapshot: vacuumInto, now: () => NOW, lexical: DEFAULT_OPTIONS, keyDir };
    const verified = await verifyBackups(backupDeps, ["acme"]);
    const verifiedChecks = verified.scopes[0]?.sources[1]?.checks ?? [];
    expect(verifiedChecks.filter((c) => !c.ok)).toEqual([]);
    expect(verifiedChecks.map((c) => c.check)).toEqual(expect.arrayContaining(["tombstones-applied", "export-hashes"]));
    const probed = await probeBackups(backupDeps, ["acme"]);
    expect(probed.scopes[0]?.checks.filter((c) => !c.ok)).toEqual([]);
    expect(probed.scopes[0]?.checks.map((c) => c.check)).toEqual(expect.arrayContaining(["tombstones-applied", "export-hashes"]));
    expect(filesHolding(live.dataDir, word)).toEqual([]);
    live.close();
  });

  it("refuses a path inside <data dir>/scopes, so the CLI cannot write to a live file through it", () => {
    const live = freshLive(canaryWord());
    const refused = (path: string): unknown => {
      try {
        return replayIntoCopy(path, [], { lexical: DEFAULT_OPTIONS, dataDir: live.dataDir });
      } catch (error) {
        return error instanceof ReplayRefused ? error.code : error;
      }
    };
    expect(refused(live.scopes.path("acme"))).toBe("target-in-scopes-dir");
    expect(refused(join(live.dataDir, "scopes", "other.sqlite"))).toBe("target-in-scopes-dir");
    live.close();
  });

  it("restoreScope ends with a file that holds no canary and carries all tombstones before it is linked", async () => {
    const word = canaryWord();
    const { live, copy } = await olderCopy(word);
    const directory = tempDir();
    mkdirSync(join(directory, "scopes"));
    copyFileSync(copy, join(directory, "scopes", "acme.sqlite"));
    const keyDir = await keyedDirectory(live.ops, ["acme"]);
    await seal(join(directory, "scopes", "acme.sqlite"), live.ops, "acme");
    live.close();
    const to = join(tempDir(), "restored.sqlite");
    const report = await restoreScope({ identities: await keyDir.load("acme"), dataDir: live.dataDir, scope: "acme", from: "copy", to, backup: { kind: "copy", directory, deadman_url: "https://hc.example.org/x", retention_days: 30, max_plain_bytes: 2 ** 30 }, runner: () => ({ status: 1, stderr: "" }), lexical: DEFAULT_OPTIONS });
    expect(report.ok).toBe(true);
    expect(report.checks.map((c) => c.check)).toContain("tombstones-applied");
    expect(filesHolding(join(to, ".."), word)).toEqual([]);
    const db = openConnection(to, { mustExist: true });
    expect(db.prepare("SELECT count(*) AS n FROM redaction").get()).toEqual({ n: 7 });
    expect(residue(db)).toEqual([]);
    db.close();
    expect(report.journal).toEqual({ path: join(live.dataDir, "ops.sqlite"), entries: 7, applied: 7 });
  });
});
