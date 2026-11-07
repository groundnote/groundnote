import Database from "better-sqlite3";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Config } from "../../src/config/file.js";
import { redact, type RedactDeps } from "../../src/redaction/redact.js";
import { generateKey } from "../../src/keys/age.js";
import { jsonLogger } from "../../src/log.js";
import { checkRedactionBackup, checkRedactionComplete, checkRedactionJournal, checkRedactionPurge, checkSecureDelete, type RedactionScope } from "../../src/ops/doctor/checks-redaction.js";
import { OpsStatus } from "../../src/ops/schemas.js";
import { DEFAULT_OPTIONS } from "../../src/search/lexical/options.js";
import { canaryWord, RULE, seedCanary } from "../support/canary.js";
import { closeStores, NOW, openStores, tempDir, type Stores } from "../support/db.js";
import { FIXTURE_NOW, opsFixture, type OpsFixture } from "../support/ops.js";

const LATER = new Date(NOW.getTime() + 60 * 60 * 1000);
const LITESTREAM: Config["backup"] = { kind: "litestream", target: "s3://bucket/groundnote", prefix: "example", deadman_url: "https://hc.example.org/ping/abc", retention_days: 30, max_plain_bytes: 2 ** 30 };
const COPY: Config["backup"] = { kind: "copy", directory: "/nonexistent", deadman_url: "https://hc.example.org/x", retention_days: 30, max_plain_bytes: 2 ** 30 };

const open: Stores[] = [];
afterEach(() => {
  for (const stores of open.splice(0)) closeStores(stores);
});

function seeded(word = canaryWord(), backup: Config["backup"] = COPY): { f: OpsFixture; word: string; backup: Config["backup"] } {
  const stores = openStores(tempDir());
  open.push(stores);
  stores.scopes.create("acme");
  seedCanary(stores.scopes.open("acme"), word);
  stores.scopes.recordWrite("acme");
  return { f: opsFixture({ stores, backup }), word, backup };
}

async function redacted(f: OpsFixture, backup: Config["backup"], rotateKey = false): Promise<void> {
  const deps: RedactDeps = { ops: f.stores.ops, scopes: f.stores.scopes, lexical: DEFAULT_OPTIONS, backup, log: jsonLogger(() => undefined, () => LATER), now: () => LATER };
  await redact(deps, { scope: "acme", targets: [`rule/${RULE}`], category: "erasure-request", rotateKey, decidedBy: "person:1", decidedByIdentity: "anna@example.org", channel: "approval", audit: () => undefined });
}

async function statusOf(f: OpsFixture): Promise<{ status: OpsStatus; text: string }> {
  const response = await f.get("/ops/status");
  expect(response.status).toBe(200);
  const text = await response.text();
  return { status: OpsStatus.parse(JSON.parse(text)), text };
}

const asScopes = (status: OpsStatus): RedactionScope[] => status.scopes.filter((s) => s.created || s.locked).map((s) => ({ scope: s.scope, lockReason: s.lock_reason, redaction: s.redaction }));

describe("GET /ops/status: the facts of slice R6, from the real stores", () => {
  it("counts what a purge left in the export folder, for redaction-purge", async () => {
    const exports = realpathSync(tempDir("groundnote-export-"));
    mkdirSync(join(exports, "acme"));
    writeFileSync(join(exports, "acme", "acme-export-x.tar.gz.bak"), "x");
    const { f } = seeded(undefined, { ...COPY, export_directory: exports });
    const { status } = await statusOf(f);
    expect(status.scopes.find((s) => s.scope === "acme")?.redaction?.export_strays).toBe(1);
  });

  it("reports the live pragmas of every handle and every FTS5 table with the option", async () => {
    const { f } = seeded();
    const { status } = await statusOf(f);
    expect(status.storage?.handles).toEqual([{ file: "ops.sqlite", secure_delete: 1, temp_store: 2 }, { file: "scopes/acme.sqlite", secure_delete: 1, temp_store: 2 }]);
    expect(status.scopes.find((s) => s.scope === "acme")?.redaction).toEqual({ tombstones: 0, journal_only: [], file_only: [], states: { journaled: 0, pending: 0, litestream: 0, purged: 0 }, oldest_open_at: null, oldest_foreign_scrub_at: null, export_strays: 0, residue: [], fts_secure_delete_missing: [] });
    expect(status.scopes.find((s) => s.scope === "beta")?.redaction).toBeUndefined();
    expect(checkSecureDelete({ host: true, scopes: asScopes(status), handles: status.storage?.handles }).status).toBe("ok");
  });

  it("names a table that lost its FTS5 option", async () => {
    const { f } = seeded();
    f.stores.scopes.open("acme").exec("INSERT INTO rule_fts(rule_fts, rank) VALUES('secure-delete', 0)");
    const { status } = await statusOf(f);
    const finding = checkSecureDelete({ host: true, scopes: asScopes(status), handles: status.storage?.handles });
    expect(finding).toMatchObject({ status: "fail", message: "acme: rule_fts without the option secure-delete" });
  });

  it("after a redaction: journal and file agree, the purge finished, no residue, no content in the answer", async () => {
    const { f, word, backup } = seeded();
    await redacted(f, backup);
    const { status, text } = await statusOf(f);
    const scopes = asScopes(status);
    expect(checkRedactionJournal({ host: true, scopes })).toMatchObject({ status: "ok", message: "1 tombstones agree with the journal" });
    expect(checkRedactionPurge({ host: true, scopes, now: LATER }).status).toBe("ok");
    expect(checkRedactionPurge({ host: true, scopes, now: LATER, exportAway: "/exports" }).status, "nothing open, nothing to say").toBe("ok");
    expect(checkRedactionComplete({ host: true, scopes }).status).toBe("ok");
    expect(text).not.toContain(word);
  });

  it("redaction-backup turns red for the redaction and clears with a later good run", async () => {
    const { f, backup } = seeded();
    await redacted(f, backup);
    const facts = async (): Promise<{ scope: string; newestRedactionAt: string | null | undefined; lastBackupAt: string | null }[]> =>
      (await statusOf(f)).status.scopes.filter((s) => s.created).map((s) => ({ scope: s.scope, newestRedactionAt: s.newest_redaction_at, lastBackupAt: s.last_backup_at }));
    const inADay = new Date(LATER.getTime() + 24 * 60 * 60 * 1000);
    expect(checkRedactionBackup({ host: true, now: LATER, kind: "copy", scopes: await facts() }).status).toBe("warn");
    expect(checkRedactionBackup({ host: true, now: inADay, kind: "copy", scopes: await facts() }).status).toBe("fail");
    f.stores.ops.recordBackup("acme", inADay.toISOString(), { keyId: "k0123456789ab", sha256: "0".repeat(64) });
    expect(checkRedactionBackup({ host: true, now: inADay, kind: "copy", scopes: await facts() }).status).toBe("ok");
  });

  it("names a residue by target and place, never by content", async () => {
    const { f, word, backup } = seeded();
    await redacted(f, backup);
    const db = f.stores.scopes.open("acme");
    const { seq } = db.prepare("SELECT seq FROM rule WHERE id = ?").get(RULE) as { seq: number };
    db.prepare("INSERT INTO rule_fts(rowid, keywords, statement, relations, quote) VALUES (?, '', ?, '', '')").run(seq, word);
    const { status, text } = await statusOf(f);
    expect(status.scopes.find((s) => s.scope === "acme")?.redaction?.residue).toEqual([{ target: `rule/${RULE}`, where: "rule_fts" }]);
    expect(checkRedactionComplete({ host: true, scopes: asScopes(status) })).toMatchObject({ status: "fail", message: `acme: rule/${RULE} in rule_fts` });
    expect(text).not.toContain(word);
  });

  it("reports entries on one side only, as the check reads them", async () => {
    const { f } = seeded();
    f.stores.ops.journalRedactions([{ id: "t-journal", scope: "acme", seq: 1, target: `rule/${RULE}`, category: "erasure-request", decidedBy: "person:1", decidedByIdentity: "anna@example.org", redactedAt: NOW.toISOString(), rotateRequested: false }]);
    const { status } = await statusOf(f);
    expect(status.scopes.find((s) => s.scope === "acme")?.redaction).toMatchObject({ journal_only: ["t-journal"], file_only: [], states: { journaled: 1 }, oldest_open_at: NOW.toISOString() });
    expect(checkRedactionJournal({ host: true, scopes: asScopes(status) }).status).toBe("fail");
    expect(checkRedactionPurge({ host: true, scopes: asScopes(status), now: FIXTURE_NOW }).status).toBe("warn");
    const away = checkRedactionPurge({ host: true, scopes: asScopes(status), now: FIXTURE_NOW, exportAway: "/exports" });
    expect(away.message).toContain("export folder /exports is missing or not mounted");
    expect(away.remedy).toContain("bring the export volume back");
  });

  it("a locked scope reports its reason and no facts", async () => {
    const { f } = seeded();
    f.stores.scopes.lockAfterFailedRedaction("acme");
    const { status } = await statusOf(f);
    const scope = status.scopes.find((s) => s.scope === "acme");
    expect(scope).toMatchObject({ locked: true, lock_reason: "redaction-replay-failed" });
    expect(scope?.redaction).toBeUndefined();
    expect(checkRedactionComplete({ host: true, scopes: asScopes(status) })).toMatchObject({ status: "fail", message: "acme: locked (redaction-replay-failed)" });
  });

  it("reports registered keys without an identity, and a rotation request until the rotation", async () => {
    const { f, backup } = seeded();
    const first = await generateKey();
    f.stores.ops.createKey({ scope: "acme", keyId: first.keyId, recipient: first.recipient });
    await redacted(f, backup, true);
    const before = await statusOf(f);
    expect(before.status.keys).toEqual([{ scope: "acme", key_id: first.keyId, recipient: first.recipient, created_at: NOW.toISOString(), rotated_at: null, discarded_at: null, rotation_requested: true }]);
    expect(before.text).not.toContain("AGE-SECRET-KEY-1");
    const clock = f.stores.ops as unknown as { now: () => Date };
    clock.now = () => new Date(LATER.getTime() + 1000);
    const second = await generateKey();
    f.stores.ops.rotateKey({ scope: "acme", keyId: second.keyId, recipient: second.recipient });
    const after = await statusOf(f);
    expect(after.status.keys?.map((k) => [k.key_id, k.rotated_at !== null, k.rotation_requested])).toEqual([[first.keyId, true, false], [second.keyId, false, false]]);
  });

  it("reports the key of the newest proof", async () => {
    const { f } = seeded();
    f.stores.ops.recordBackup("acme", NOW.toISOString(), { keyId: "k0123456789ab", sha256: "0".repeat(64) });
    f.stores.ops.recordProven("acme", { keyId: "k0123456789ab", at: NOW.toISOString() });
    expect((await statusOf(f)).status.scopes.find((s) => s.scope === "acme")?.proven_key_id).toBe("k0123456789ab");
  });
});

describe("POST /ops/backup/reseeded (docs/redaction.md 4.5)", () => {
  it("moves the scope's litestream states to purged, and the check clears", async () => {
    const { f, backup } = seeded(undefined, LITESTREAM);
    await redacted(f, backup);
    const before = await statusOf(f);
    expect(checkRedactionPurge({ host: true, scopes: asScopes(before.status), now: LATER })).toMatchObject({ status: "warn", message: "acme: 1 tombstones wait for the reseed" });
    const response = await f.post("/ops/backup/reseeded", { scope: "acme" });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ scope: "acme", purged: 1 });
    const after = await statusOf(f);
    expect(checkRedactionPurge({ host: true, scopes: asScopes(after.status), now: LATER }).status).toBe("ok");
  });

  it("answers 409 litestream-running while a reader holds the file back, and keeps the state", async () => {
    const { f, backup } = seeded(undefined, LITESTREAM);
    await redacted(f, backup);
    const db = f.stores.scopes.open("acme");
    const reader = new Database(join(f.stores.dataDir, "scopes", "acme.sqlite"));
    reader.exec("BEGIN");
    reader.prepare("SELECT count(*) FROM redaction").get();
    db.exec("INSERT INTO rule_fts(rule_fts, rank) VALUES('secure-delete', 1)");
    const response = await f.post("/ops/backup/reseeded", { scope: "acme" });
    reader.exec("ROLLBACK");
    reader.close();
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: "litestream-running" });
    const { status } = await statusOf(f);
    expect(status.scopes.find((s) => s.scope === "acme")?.redaction?.states.litestream).toBe(1);
  });

  it("refuses an unknown scope and a body of another shape", async () => {
    const { f } = seeded();
    expect((await f.post("/ops/backup/reseeded", { scope: "beta" })).status).toBe(400);
    expect((await f.post("/ops/backup/reseeded", { scope: "acme", extra: 1 })).status).toBe(400);
    expect((await f.post("/ops/backup/reseeded", {})).status).toBe(400);
    expect((await f.post("/ops/backup/reseeded", { scope: "acme" }, "wrong")).status).toBe(401);
  });
});
