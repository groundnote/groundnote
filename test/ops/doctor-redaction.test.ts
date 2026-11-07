import { describe, expect, it } from "vitest";
import {
  checkAgeCli,
  checkBackupEncrypted,
  checkKeyDirectory,
  checkRedactionBackup,
  checkRedactionComplete,
  checkRedactionJournal,
  checkRedactionPurge,
  checkScopeKeys,
  checkSecureDelete,
  type BackupFile,
  type RedactionScope,
  type ScopeKeyFact,
} from "../../src/ops/doctor/checks-redaction.js";
import type { FileFacts } from "../../src/ops/doctor/checks.js";
import { Finding, type RedactionFacts } from "../../src/ops/schemas.js";

const NOW = new Date("2026-11-05T12:00:00.000Z");
const MINUTE = 60 * 1000;
const DAY = 24 * 60 * MINUTE;
const UID = 501;
const ago = (ms: number): string => new Date(NOW.getTime() - ms).toISOString();
const status = (f: Finding): string => Finding.parse(f).status;
const facts = (path: string, kind: FileFacts["kind"], mode: number, extra: Partial<FileFacts> = {}): FileFacts => ({ path, kind, mode, uid: UID, size: 0, mtimeMs: NOW.getTime(), ...extra });

const CLEAN: RedactionFacts = { tombstones: 2, journal_only: [], file_only: [], states: { journaled: 0, pending: 0, litestream: 0, purged: 2 }, oldest_open_at: null, oldest_foreign_scrub_at: null, export_strays: 0, residue: [], fts_secure_delete_missing: [] };
const scope = (redaction: Partial<RedactionFacts> = {}): RedactionScope => ({ scope: "acme", lockReason: null, redaction: { ...CLEAN, ...redaction } });
const LOCKED: RedactionScope = { scope: "beta", lockReason: "quick-check-failed", redaction: undefined };
const OLDER: RedactionScope = { scope: "acme", lockReason: null, redaction: undefined };
const on = (scopes: readonly RedactionScope[] | null) => ({ host: true, scopes });

/** The shared head of the four service checks. */
const HEADS: readonly [string, (input: { host: boolean; scopes: readonly RedactionScope[] | null }) => Finding][] = [
  ["secure-delete", (input) => checkSecureDelete({ ...input, handles: [] })],
  ["redaction-journal", checkRedactionJournal],
  ["redaction-purge", (input) => checkRedactionPurge({ ...input, now: NOW })],
  ["redaction-complete", checkRedactionComplete],
];

describe("the service checks share their head", () => {
  it.each(HEADS)("%s: skip without a host, without an answer and from an older service; a locked scope fails with its reason", (id, check) => {
    expect(status(check({ host: false, scopes: [] }))).toBe("skip");
    expect(status(check(on(null)))).toBe("skip");
    expect(status(check(on([OLDER])))).toBe("skip");
    const locked = check(on([scope(), LOCKED]));
    expect(locked).toMatchObject({ id, status: "fail", message: "beta: locked (quick-check-failed)" });
    expect(locked.remedy).not.toBeNull();
    expect(status(check(on([{ ...LOCKED, lockReason: "Run THIS: rm -rf" }])))).toBe("fail");
    expect(check(on([{ ...LOCKED, lockReason: "Run THIS: rm -rf" }])).message).toBe("beta: locked (unexpected value)");
  });
});

describe("secure-delete", () => {
  const handles = [{ file: "ops.sqlite", secure_delete: 1, temp_store: 2 }, { file: "scopes/acme.sqlite", secure_delete: 1, temp_store: 2 }];

  it("ok when every handle and every FTS5 table is set", () => {
    expect(status(checkSecureDelete({ ...on([scope()]), handles }))).toBe("ok");
  });

  it("fails a handle without secure_delete, without temp_store memory, and a table without the option", () => {
    expect(checkSecureDelete({ ...on([scope()]), handles: [{ file: "ops.sqlite", secure_delete: 0, temp_store: 2 }] })).toMatchObject({ status: "fail", message: "ops.sqlite: secure_delete = 0, temp_store = 2" });
    expect(status(checkSecureDelete({ ...on([scope()]), handles: [{ file: "ops.sqlite", secure_delete: 1, temp_store: 0 }] }))).toBe("fail");
    expect(checkSecureDelete({ ...on([scope({ fts_secure_delete_missing: ["rule_fts"] })]), handles })).toMatchObject({ status: "fail", message: "acme: rule_fts without the option secure-delete" });
  });

  it("skips when the service reports no handles", () => {
    expect(status(checkSecureDelete({ ...on([scope()]), handles: undefined }))).toBe("skip");
  });
});

describe("redaction-journal", () => {
  it("ok when both sides agree, and counts the tombstones", () => {
    expect(checkRedactionJournal(on([scope()]))).toMatchObject({ status: "ok", message: "2 tombstones agree with the journal" });
  });

  it("fails an entry on one side only, by count and without a ref", () => {
    const finding = checkRedactionJournal(on([scope({ journal_only: ["t1"], file_only: ["t2", "t3"] })]));
    expect(finding).toMatchObject({ status: "fail", message: "acme: 1 entries only in the journal, 2 tombstones only in the file" });
  });
});

describe("redaction-purge", () => {
  const purge = (redaction: Partial<RedactionFacts>): Finding => checkRedactionPurge({ ...on([scope(redaction)]), now: NOW });
  const states = (open: Partial<RedactionFacts["states"]>): RedactionFacts["states"] => ({ journaled: 0, pending: 0, litestream: 0, purged: 0, ...open });

  it("ok when every purge finished", () => {
    expect(status(purge({}))).toBe("ok");
  });

  it("warns for young open purges and for litestream, with the reseed as remedy", () => {
    expect(status(purge({ oldest_foreign_scrub_at: ago(59 * MINUTE) }))).toBe("ok");
    expect(status(purge({ oldest_foreign_scrub_at: ago(61 * MINUTE) }))).toBe("warn");
    expect(status(purge({ states: states({ pending: 1 }), oldest_open_at: ago(59 * MINUTE) }))).toBe("warn");
    expect(status(purge({ states: states({ journaled: 1 }), oldest_open_at: ago(MINUTE) }))).toBe("warn");
    const litestream = purge({ states: states({ litestream: 3 }) });
    expect(litestream).toMatchObject({ status: "warn", message: "acme: 3 tombstones wait for the reseed" });
    expect(litestream.remedy).toContain("groundnote backup reseeded --scope");
  });

  it("fails open purges older than one hour, and an open purge without a readable time", () => {
    expect(status(purge({ states: states({ pending: 1 }), oldest_open_at: ago(61 * MINUTE) }))).toBe("fail");
    const strays = purge({ states: states({ pending: 1 }), oldest_open_at: ago(61 * MINUTE), export_strays: 2 });
    expect(strays.status).toBe("fail");
    expect(strays.message).toContain("acme: 2 files in the export folder named like an archive");
    expect(strays.remedy).toContain("check them by hand and delete them");
    const young = purge({ states: states({ pending: 1 }), oldest_open_at: ago(MINUTE), export_strays: 1 });
    expect(young.status).toBe("warn");
    expect(young.remedy).toContain("check them by hand and delete them");
    expect(status(purge({ tombstones: 0, states: states({}), export_strays: 1 })), "a scope without a tombstone has nothing to lose there").toBe("ok");
    expect(purge({ states: states({ purged: 2 }), export_strays: 1 }).status, "placed after the purge: it can still hold what went").toBe("warn");
    expect(status(purge({ states: states({ journaled: 1 }), oldest_open_at: ago(61 * MINUTE) }))).toBe("fail");
    expect(status(purge({ states: states({ journaled: 1 }), oldest_open_at: null }))).toBe("fail");
  });
});

describe("redaction-complete", () => {
  it("ok without a residue", () => {
    expect(status(checkRedactionComplete(on([scope()])))).toBe("ok");
  });

  it("fails a residue, named by target and table; a foreign text becomes `unexpected value`", () => {
    expect(checkRedactionComplete(on([scope({ residue: [{ target: "rule/acme-0001", where: "rule_version.statement" }] })]))).toMatchObject({ status: "fail", message: "acme: rule/acme-0001 in rule_version.statement" });
    const foreign = checkRedactionComplete(on([scope({ residue: [{ target: "a secret statement", where: "$(evil)" }] })]));
    expect(foreign.message).toBe("acme: unexpected value in unexpected value");
  });
});

describe("redaction-backup (docs/redaction.md 7.1)", () => {
  const backup = (newestRedactionAt: string | null | undefined, lastBackupAt: string | null, kind: "copy" | "litestream" | undefined = "copy"): Finding =>
    checkRedactionBackup({ host: true, now: NOW, kind, scopes: [{ scope: "acme", newestRedactionAt, lastBackupAt }] });

  it("ok without a redaction, and when the copy is as new as the redaction", () => {
    expect(status(backup(null, null))).toBe("ok");
    expect(status(backup(ago(DAY), ago(DAY)))).toBe("ok");
    expect(status(backup(ago(DAY), ago(MINUTE)))).toBe("ok");
  });

  it("warns within 15 minutes, fails after them, and a later good run clears it", () => {
    expect(status(backup(ago(14 * MINUTE), ago(DAY)))).toBe("warn");
    expect(status(backup(ago(14 * MINUTE), null))).toBe("warn");
    const late = backup(ago(16 * MINUTE), ago(DAY));
    expect(late.status).toBe("fail");
    expect(late.remedy).toContain("groundnote backup run");
    expect(status(backup(ago(16 * MINUTE), null))).toBe("fail");
    expect(status(backup(ago(16 * MINUTE), ago(MINUTE)))).toBe("ok");
  });

  it("skips litestream, no host, no answer and an older service", () => {
    expect(backup(ago(DAY), null, "litestream")).toMatchObject({ status: "skip", message: "litestream: reported by redaction-purge" });
    expect(status(checkRedactionBackup({ host: false, now: NOW, kind: "copy", scopes: [] }))).toBe("skip");
    expect(status(checkRedactionBackup({ host: true, now: NOW, kind: "copy", scopes: null }))).toBe("skip");
    expect(status(backup(undefined, null))).toBe("skip");
  });
});

describe("key-dir", () => {
  const base = { host: true, euid: UID, value: "/keys", unmounted: false, stat: facts("/keys", "dir", 0o700), entries: [facts("/keys/scopes", "dir", 0o700), facts("/keys/scopes/acme", "dir", 0o500), facts("/keys/scopes/acme/k1.key", "file", 0o600), facts("/keys/instance", "dir", 0o700), facts("/keys/instance/k2.key", "file", 0o400)], overlap: null };

  it("ok for 0700 or 0500 directories and 0600 or 0400 files", () => {
    expect(status(checkKeyDirectory(base))).toBe("ok");
    expect(status(checkKeyDirectory({ ...base, stat: facts("/keys", "dir", 0o500) }))).toBe("ok");
  });

  it.each([
    ["unset", { value: undefined }, "is not set"],
    ["relative", { value: "keys" }, "not absolute"],
    ["missing", { stat: null }, "does not exist"],
    ["a symlink", { stat: facts("/keys", "symlink", 0o777) }, "is a symlink"],
    ["a file", { stat: facts("/keys", "file", 0o600) }, "is not a directory"],
    ["foreign", { stat: facts("/keys", "dir", 0o700, { uid: 0 }) }, "is owned by uid 0"],
    ["open", { stat: facts("/keys", "dir", 0o750) }, "has mode 0750"],
    ["overlapping", { overlap: "/data" }, "overlaps /data"],
    ["without a mount", { unmounted: true }, "lies on the same device as /"],
    ["with a readable file", { entries: [facts("/keys/instance/k.key", "file", 0o640)] }, "has mode 0640"],
    ["with a foreign file", { entries: [facts("/keys/instance/k.key", "file", 0o600, { uid: 0 })] }, "is owned by uid 0"],
    ["with a symlink inside", { entries: [facts("/keys/instance/k.key", "symlink", 0o777)] }, "is a symlink"],
  ])("fails %s", (_label, change, text) => {
    const finding = checkKeyDirectory({ ...base, ...change });
    expect(finding.status).toBe("fail");
    expect(finding.message).toContain(text);
    expect(finding.remedy).not.toBeNull();
  });

  it("skips without a host", () => {
    expect(status(checkKeyDirectory({ ...base, host: false }))).toBe("skip");
  });
});

describe("scope-keys", () => {
  const key = (scope: string, extra: Partial<ScopeKeyFact> = {}): ScopeKeyFact => ({ scope, keyId: "k0123456789ab", createdAt: ago(10 * DAY), rotatedAt: null, discardedAt: null, rotationRequested: false, identity: "ok", ...extra });
  const base = { host: true, now: NOW, rotationDays: 365, retentionDays: 30, owners: ["@instance", "acme"], keys: [key("@instance"), key("acme")] };

  it("ok with a good current key per owner", () => {
    expect(status(checkScopeKeys(base))).toBe("ok");
  });

  it("warns for an open rotation request and a rotated key past the retention", () => {
    const requested = checkScopeKeys({ ...base, keys: [key("@instance"), key("acme", { rotationRequested: true })] });
    expect(requested).toMatchObject({ status: "warn", message: "acme: a redaction asked for the rotation of k0123456789ab" });
    expect(requested.remedy).toContain("groundnote key rotate --scope acme");
    const old = key("acme", { keyId: "k00000000000a", rotatedAt: ago(31 * DAY) });
    const discardable = checkScopeKeys({ ...base, keys: [...base.keys, old] });
    expect(discardable).toMatchObject({ status: "warn", message: "acme: the rotated key k00000000000a may be discarded" });
    expect(discardable.remedy).toContain("groundnote key discard --scope acme --key k00000000000a --confirm k00000000000a");
    expect(status(checkScopeKeys({ ...base, keys: [...base.keys, key("acme", { keyId: "k00000000000a", rotatedAt: ago(29 * DAY) })] }))).toBe("ok");
  });

  it("warns when the identity file of a discarded key is still there, and not when it is gone", () => {
    const stillThere = key("acme", { keyId: "k00000000000a", rotatedAt: ago(40 * DAY), discardedAt: ago(DAY) });
    expect(status(checkScopeKeys({ ...base, keys: [...base.keys, stillThere] }))).toBe("warn");
    expect(status(checkScopeKeys({ ...base, keys: [...base.keys, { ...stillThere, identity: "missing" }] }))).toBe("ok");
  });

  it("fails a missing current key, with the command for its owner", () => {
    const noScope = checkScopeKeys({ ...base, keys: [key("@instance")] });
    expect(noScope).toMatchObject({ status: "fail", message: "acme: no current key" });
    expect(noScope.remedy).toContain("groundnote key create --scope acme");
    expect(checkScopeKeys({ ...base, keys: [key("acme")] }).remedy).toContain("groundnote key create --instance");
    expect(status(checkScopeKeys({ ...base, keys: [key("@instance"), key("acme", { rotatedAt: ago(DAY) })] }))).toBe("fail");
  });

  it.each([
    ["missing", "is missing"],
    ["unparsable", "holds no age identity"],
    ["mismatched", "yields another recipient"],
    ["no-key-dir", "cannot be checked"],
  ] as const)("fails an identity file %s, also of a rotated key that is not discarded", (identity, text) => {
    expect(checkScopeKeys({ ...base, keys: [key("@instance"), key("acme", { identity })] }).message).toContain(text);
    const rotated = checkScopeKeys({ ...base, keys: [...base.keys, key("acme", { keyId: "k00000000000a", rotatedAt: ago(DAY), identity })] });
    expect(rotated.status).toBe("fail");
    expect(rotated.message).toContain("k00000000000a");
  });

  it("fails a rotation overdue past keys.rotation_days", () => {
    const overdue = checkScopeKeys({ ...base, keys: [key("@instance"), key("acme", { createdAt: ago(366 * DAY) })] });
    expect(overdue).toMatchObject({ status: "fail", message: "acme: key k0123456789ab is 366 days old (limit 365)" });
    expect(overdue.remedy).toContain("groundnote key rotate --scope acme");
    expect(status(checkScopeKeys({ ...base, keys: [key("@instance"), key("acme", { createdAt: ago(364 * DAY) })] }))).toBe("ok");
  });

  it("skips without a host, without an answer and from an older service", () => {
    expect(status(checkScopeKeys({ ...base, host: false }))).toBe("skip");
    expect(status(checkScopeKeys({ ...base, owners: null, keys: null }))).toBe("skip");
    expect(status(checkScopeKeys({ ...base, keys: undefined }))).toBe("skip");
  });
});

describe("backup-encrypted", () => {
  const AGE = Buffer.from("age-encryption.org/v1\n-> X25519");
  const file = (path: string, head: Buffer | null, mode = 0o600, where: BackupFile["where"] = "backup"): BackupFile => ({ ...facts(path, "file", mode), where, head });
  const directory = { path: "/copies", stat: facts("/copies", "dir", 0o700) };
  const base = { host: true, kind: "copy" as const, bucketAttestedAt: null, directory, unmounted: [] as string[], files: [{ ...facts("/copies/scopes", "dir", 0o700), where: "backup" as const, head: null }, file("/copies/ops.sqlite.age", AGE), file("/copies/ops.sqlite.age.sha256", Buffer.from("abc  ops.sqlite.age\n")), file("/exports/acme/a.tar.gz.age", AGE, 0o644, "export")] };

  it("ok for age files, private copies and nothing else; a copy not yet run is no plaintext", () => {
    expect(checkBackupEncrypted(base)).toMatchObject({ status: "ok", message: expect.stringContaining("2 copies and archives") as unknown });
    expect(status(checkBackupEncrypted({ ...base, directory: { path: "/copies", stat: null }, files: [] }))).toBe("ok");
  });

  it("fails a plaintext copy, by content whatever its name says", () => {
    const sqlite = Buffer.from("SQLite format 3\0more");
    const old = checkBackupEncrypted({ ...base, files: [file("/copies/scopes/acme.sqlite", sqlite)] });
    expect(old).toMatchObject({ status: "fail", message: "/copies/scopes/acme.sqlite is a plaintext SQLite file" });
    expect(old.remedy).toContain("groundnote backup run");
    expect(status(checkBackupEncrypted({ ...base, files: [file("/copies/scopes/acme.sqlite.age", sqlite)] }))).toBe("fail");
  });

  it("fails a plaintext .tar.gz in the export folder and names the remedy for old archives", () => {
    const gzip = Buffer.from([0x1f, 0x8b, 8, 0]);
    const old = checkBackupEncrypted({ ...base, files: [file("/exports/acme/acme-export.tar.gz", gzip, 0o644, "export")] });
    expect(old).toMatchObject({ status: "fail", message: "/exports/acme/acme-export.tar.gz is a plaintext gzip archive" });
    expect(old.remedy).toContain("from before the encryption");
    expect(old.remedy).toContain("delete it");
  });

  it("fails an .age name without the age header, an empty one and an unreadable file", () => {
    expect(checkBackupEncrypted({ ...base, files: [file("/copies/ops.sqlite.age", Buffer.from("garbage"))] }).message).toContain("does not start with the age header");
    expect(status(checkBackupEncrypted({ ...base, files: [file("/copies/ops.sqlite.age", Buffer.alloc(0))] }))).toBe("fail");
    expect(checkBackupEncrypted({ ...base, files: [file("/copies/ops.sqlite.age", null)] }).message).toContain("cannot be read");
    expect(checkBackupEncrypted({ ...base, files: [{ ...facts("/copies/x.age", "symlink", 0o777), where: "backup", head: null }] }).message).toContain("is a symlink");
  });

  it("fails an identity at the start of a file and after the comments of age-keygen, and shows no key", () => {
    const secret = "AGE-SECRET-KEY-1ABCDEF";
    const finding = checkBackupEncrypted({ ...base, files: [file("/exports/k", Buffer.from(secret), 0o600, "export"), file("/copies/k.txt", Buffer.from(`# created\n# public key: age1x\n${secret}`))] });
    expect(finding.status).toBe("fail");
    expect(finding.message).toContain("/exports/k holds an age identity; /copies/k.txt holds an age identity");
    expect(JSON.stringify(finding)).not.toContain(secret);
    expect(finding.remedy).toContain("groundnote key rotate");
  });

  it("fails wrong modes in backup.directory; the export folder is not held to them", () => {
    expect(checkBackupEncrypted({ ...base, directory: { path: "/copies", stat: facts("/copies", "dir", 0o755) } }).message).toContain("/copies has mode 0755, not 0700");
    expect(checkBackupEncrypted({ ...base, files: [file("/copies/ops.sqlite.age", AGE, 0o640)] }).message).toContain("has mode 0640, not 0600");
    expect(checkBackupEncrypted({ ...base, files: [{ ...facts("/copies/scopes", "dir", 0o755), where: "backup", head: null }] }).message).toContain("has mode 0755, not 0700");
    expect(status(checkBackupEncrypted({ ...base, files: [file("/exports/a.tar.gz.age", AGE, 0o644, "export")] }))).toBe("ok");
  });

  it("litestream: warns with the attestation, fails without it, and fails a plaintext archive either way", () => {
    const litestream = { host: true, kind: "litestream" as const, bucketAttestedAt: "2026-11-01", directory: null, unmounted: [] as string[], files: [] };
    expect(checkBackupEncrypted(litestream)).toMatchObject({ status: "warn", message: expect.stringContaining("2026-11-01") as unknown });
    expect(status(checkBackupEncrypted({ ...litestream, bucketAttestedAt: null }))).toBe("fail");
    expect(status(checkBackupEncrypted({ ...litestream, files: [file("/exports/old.tar.gz", Buffer.from([0x1f, 0x8b]), 0o600, "export")] }))).toBe("fail");
  });

  it("fails a folder without a mount, also with litestream, and names the volume as remedy", () => {
    const finding = checkBackupEncrypted({ ...base, unmounted: ["/copies"] });
    expect(finding).toMatchObject({ status: "fail", message: "/copies lies on the same device as /: nothing is mounted there" });
    expect(finding.remedy).toContain("mount a volume");
    expect(status(checkBackupEncrypted({ host: true, kind: "litestream", bucketAttestedAt: "2026-11-01", directory: null, files: [], unmounted: ["/exports"] }))).toBe("fail");
  });

  it("skips without a host", () => {
    expect(status(checkBackupEncrypted({ ...base, host: false }))).toBe("skip");
  });
});

describe("age-cli", () => {
  it("ok with age or rage, warn without both for copy, skip for litestream and without a host", () => {
    expect(checkAgeCli({ host: true, kind: "copy", found: ["age"] })).toMatchObject({ status: "ok", message: "age on PATH", remedy: null });
    expect(status(checkAgeCli({ host: true, kind: "copy", found: ["age", "rage"] }))).toBe("ok");
    const missing = checkAgeCli({ host: true, kind: "copy", found: [] });
    expect(missing.status).toBe("warn");
    expect(missing.message).toContain("the service works without them");
    expect(missing.remedy).toContain("install age");
    expect(status(checkAgeCli({ host: true, kind: "litestream", found: [] }))).toBe("skip");
    expect(status(checkAgeCli({ host: false, kind: "copy", found: ["age"] }))).toBe("skip");
  });
});
