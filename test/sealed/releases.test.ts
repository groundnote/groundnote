import { beforeAll, describe, expect, it } from "vitest";
import type { Db } from "../../src/db/connection.js";
import { canonicalJson, epochSha256 } from "../../src/sealed/chain.js";
import { EXPIRY_GRACE_MS } from "../../src/sealed/channel.js";
import {
  grantReleaseCount, markExpired, openRelease, operationReleaseCount, readRelease, releaseOfGrant, releasesBetween, servedBy, submitReport,
  submitOutcome, type ReleaseContext,
} from "../../src/sealed/releases.js";
import { verifySshSignature } from "../../src/sealed/ssh-signature.js";
import { KEYGEN, recipientEntry, signStatement, sshKey, tagRecipient, x25519Recipient, type SshTestKey } from "../helpers/sealed-keys.js";
import { addEntity, emptyScope } from "../support/redaction.js";
import { ageBlob, blob, entry, sealedInsert, sealedVersion, SIGNATURE, FINGERPRINT, SEALED_AT, seedOperations, sha256, subject } from "../support/sealed.js";
import { CallerStore } from "../../src/sealed/caller-store.js";
import { jsonLogger } from "../../src/log.js";
import { opsInMemory, testJournals } from "../support/journals.js";

// The only writer of the release tables (architecture.md §16.14 4g, §16.17 4g-1). Keys are made by ssh-keygen in a tmpdir;
// holders, grants and values are invented.

const OUTCOME = "groundnote-sealed-outcome";
const REPORT = "groundnote-sealed-delivery";
const OP = "op-abcdef123456";
const A = "h-aaaaaaaa";
const B = "h-bbbbbbbb";
const NOW = new Date("2026-11-10T10:01:00Z");
const CTX: ReleaseContext = { instance: "inst-a", scope: "acme", keygen: KEYGEN, verify: verifySshSignature, handedTo: () => undefined, callers: new CallerStore(30_000), journals: testJournals() };
/** A's journal head: three lines (16.18 4i-4a). */
const HEAD = { state_id: "5".repeat(32), journal_lines: 3, journal_sha256: "3".repeat(64), journal_prev: "2".repeat(64) };
const CONTENT = ageBlob("erfundener Wert");
const BLOB = sha256(CONTENT);

let keyA: SshTestKey;
let keyB: SshTestKey;
let authA: SshTestKey;
let recovery: string;
beforeAll(async () => {
  keyA = sshKey("ed25519");
  keyB = sshKey("ecdsa");
  authA = sshKey("ed25519");
  recovery = await x25519Recipient();
});

/** Scope `acme` with a standard epoch 1 naming always-on A and interactive B, one value version and one operation. */
function scope(): Db {
  const db = emptyScope();
  addEntity(db, 1, null);
  const set = {
    v: 1, instance: "inst-a", scope: "acme", tier: "standard", epoch: 1, strict_epoch: 1, created_at: SEALED_AT,
    recipients: [recipientEntry("always-on", tagRecipient(), keyA.publicKey, A), recipientEntry("interactive", tagRecipient(), keyB.publicKey, B), recipientEntry("recovery", recovery)],
  };
  // A parseable strict epoch: `openRelease` reads the stored chain to refuse a blob of a voided epoch (4g-2).
  const strict = {
    v: 1, instance: "inst-a", scope: "acme", tier: "strict", epoch: 1, created_at: SEALED_AT, kind_floors: {},
    recipients: [recipientEntry("interactive", tagRecipient(), keyB.publicKey, B), recipientEntry("recovery", recovery)],
    signers: [{ key: keyA.publicKey, role: "online" }, { key: keyB.publicKey, role: "recovery" }],
  };
  sealedInsert(db, "sealed_recipient_set", { tier: "strict", epoch: 1, statement: canonicalJson(strict), signature: SIGNATURE, signer_fingerprint: FINGERPRINT, received_at: SEALED_AT });
  sealedInsert(db, "sealed_recipient_set", { tier: "standard", epoch: 1, statement: canonicalJson(set), signature: SIGNATURE, signer_fingerprint: FINGERPRINT, received_at: SEALED_AT });
  sealedInsert(db, "sealed_entry", entry(1));
  sealedInsert(db, "sealed_version", sealedVersion("acme-s0001", 1));
  sealedInsert(db, "sealed_version_subject", subject("acme-s0001", 1, 1));
  sealedInsert(db, "sealed_blob", blob("acme-s0001", 1, 1, CONTENT));
  seedOperations(db);
  return db;
}

function open(db: Db, sink = "endpoint:tax-office", grant = "service:3", now = new Date("2026-11-10T10:00:00Z")): string {
  return openRelease(db, { op: OP, ref: "groundnote:sealed/acme/s0001", entryId: "acme-s0001", n: 1, sink, requesterGrant: grant, now, expiresAt: new Date(now.getTime() + 5 * 60 * 1000) }).id;
}

function outcome(release: string, change: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    v: 1, instance: "inst-a", scope: "acme", holder: A, release_id: release, op: OP, ref: "groundnote:sealed/acme/s0001@1", blob_sha256: BLOB,
    outcome: "released", reason: null, sink: "endpoint:tax-office", decided_at: "2026-11-10T10:00:30Z", ...HEAD, ...change,
  };
}

function report(release: string, change: Record<string, unknown> = {}): Record<string, unknown> {
  return { v: 1, instance: "inst-a", scope: "acme", holder: A, release_id: release, op: OP, sink: "endpoint:tax-office", delivered_at: "2026-11-10T10:00:40Z", ...change };
}

describe("releases: requests and readers", () => {
  it("stores the ref as asked beside the version, the served blob and its epoch, and reads it back per grant", () => {
    const db = scope();
    const id = open(db);
    expect(id).toMatch(/^rel-[a-z0-9]{12}$/);
    expect(readRelease(db, id)).toMatchObject({ ref: "groundnote:sealed/acme/s0001", entryId: "acme-s0001", n: 1, blobSha256: BLOB, epoch: 1, outcome: null, report: null });
    expect(releaseOfGrant(db, id, "service:3")?.id).toBe(id);
    expect(releaseOfGrant(db, id, "service:4")).toBeUndefined();
    expect(readRelease(db, "rel-zzzzzzzzzzzz")).toBeUndefined();
  });

  it("counts released plus open requests of the operation and a grant's requests in 24 hours", async () => {
    const db = scope();
    const released = open(db);
    const denied = open(db);
    open(db);
    const old = open(db, "endpoint:tax-office", "service:3", new Date("2026-11-09T09:00:00Z"));
    expect(markExpired(db, old, NOW).ok).toBe(true);
    expect((await submitOutcome(db, CTX, A, signStatement(keyA, OUTCOME, outcome(released)), NOW)).ok).toBe(true);
    expect((await submitOutcome(db, CTX, A, signStatement(keyA, OUTCOME, outcome(denied, { outcome: "denied", reason: "cap" })), NOW)).ok).toBe(true);
    expect(operationReleaseCount(db, OP)).toBe(2);
    expect(grantReleaseCount(db, "service:3", NOW)).toBe(3);
    expect(grantReleaseCount(db, "service:4", NOW)).toBe(0);
    expect(releasesBetween(db, new Date("2026-11-10T00:00:00Z"), new Date("2026-11-11T00:00:00Z")).map((r) => r.outcome?.outcome ?? null).sort()).toEqual(["denied", "released", null].sort());
  });

  it("refuses to open a request for a blob of an epoch a stored rebase voided (condition of 4g-1 for 4g-2)", () => {
    const db = scope();
    const one = (db.prepare("SELECT statement FROM sealed_recipient_set WHERE tier = 'standard' AND epoch = 1").get() as { statement: string }).statement;
    const rebase = { ...(JSON.parse(one) as Record<string, unknown>), epoch: 2, created_at: "2026-11-10T09:30:00Z", supersedes: { base: 0, base_sha256: null, voided: [epochSha256(one)] } };
    sealedInsert(db, "sealed_recipient_set", { tier: "standard", epoch: 2, statement: canonicalJson(rebase), signature: SIGNATURE, signer_fingerprint: FINGERPRINT, received_at: SEALED_AT });
    expect(servedBy(db, "acme-s0001", 1)).toEqual({ voided: true, alwaysOn: false });
    expect(() => open(db)).toThrow("voided epoch");
    expect(db.prepare("SELECT count(*) AS n FROM sealed_release").get()).toEqual({ n: 0 });
  });

  it("marks expired unsigned only after the grace, and once", () => {
    const db = scope();
    const id = open(db);
    const expires = Date.parse("2026-11-10T10:05:00Z");
    expect(markExpired(db, id, new Date(expires + EXPIRY_GRACE_MS - 1))).toEqual({ ok: false, code: "release-not-expired" });
    expect(markExpired(db, id, new Date(expires + EXPIRY_GRACE_MS))).toEqual({ ok: true });
    expect(readRelease(db, id)?.outcome).toEqual({ outcome: "expired", reason: null, holder: null, decidedAt: new Date(expires + EXPIRY_GRACE_MS).toISOString() });
    expect(markExpired(db, id, new Date(expires + EXPIRY_GRACE_MS))).toEqual({ ok: false, code: "sealed-outcome-exists" });
    expect(markExpired(db, "rel-zzzzzzzzzzzz", NOW)).toEqual({ ok: false, code: "sealed-release-unknown" });
  });
});

describe("releases: the holder's outcome", () => {
  it("takes A's outcome signed with A's signing key once; the same bytes again store nothing", async () => {
    const db = scope();
    const id = open(db);
    const signed = signStatement(keyA, OUTCOME, outcome(id));
    expect(await submitOutcome(db, CTX, A, signed, NOW)).toEqual({ ok: true, stored: true });
    expect(await submitOutcome(db, CTX, A, signed, NOW)).toEqual({ ok: true, stored: false });
    expect(readRelease(db, id)?.outcome).toEqual({ outcome: "released", reason: null, holder: A, decidedAt: "2026-11-10T10:00:30Z" });
    expect(await submitOutcome(db, CTX, A, signStatement(keyA, OUTCOME, outcome(id, { outcome: "denied", reason: "user-denied" })), NOW)).toEqual({ ok: false, code: "sealed-outcome-exists" });
    const row = db.prepare("SELECT statement, holder_sig FROM sealed_release_outcome WHERE release_id = ?").get(id) as { statement: string; holder_sig: string };
    expect(row).toEqual({ statement: Buffer.from(signed.bytes).toString("utf8"), holder_sig: signed.signature });
  });

  describe("the journal head it carries (16.18 4i-4a, S1/R1, R11, d4, d6)", () => {
    function rig() {
      const ops = opsInMemory();
      const logs: string[] = [];
      const ctx: ReleaseContext = { ...CTX, journals: testJournals(jsonLogger((line) => logs.push(line)), ops) };
      const stored = () => ops.prepare("SELECT outcome_lines AS lines, outcome_sha256 AS sha256, behind_at IS NOT NULL AS behind FROM sealed_holder_journal").all();
      return { db: scope(), ctx, stored, logs };
    }

    it("refuses a head that stepped back with its own code, stores nothing and raises the alarm", async () => {
      const r = rig();
      expect(await submitOutcome(r.db, r.ctx, A, signStatement(keyA, OUTCOME, outcome(open(r.db))), NOW)).toEqual({ ok: true, stored: true });
      const id = open(r.db);
      const back = signStatement(keyA, OUTCOME, outcome(id, { journal_lines: 2, journal_sha256: "2".repeat(64), journal_prev: "1".repeat(64) }));
      expect(await submitOutcome(r.db, r.ctx, A, back, NOW)).toEqual({ ok: false, code: "sealed-outcome-journal-behind" });
      expect(readRelease(r.db, id)?.outcome).toBeNull();
      expect(r.logs.filter((line) => line.includes("sealed-holder-journal-behind"))).toHaveLength(1);
      const sameLength = signStatement(keyA, OUTCOME, outcome(open(r.db), { journal_sha256: "9".repeat(64) }));
      expect(await submitOutcome(r.db, r.ctx, A, sameLength, NOW)).toEqual({ ok: false, code: "sealed-outcome-journal-behind" });
    });

    it("at one line more checks prev against the stored last line (R11)", async () => {
      const r = rig();
      await submitOutcome(r.db, r.ctx, A, signStatement(keyA, OUTCOME, outcome(open(r.db))), NOW);
      const wrong = signStatement(keyA, OUTCOME, outcome(open(r.db), { journal_lines: 4, journal_sha256: "4".repeat(64), journal_prev: "8".repeat(64) }));
      expect(await submitOutcome(r.db, r.ctx, A, wrong, NOW)).toEqual({ ok: false, code: "sealed-outcome-journal-behind" });
      const fresh = rig();
      await submitOutcome(fresh.db, fresh.ctx, A, signStatement(keyA, OUTCOME, outcome(open(fresh.db))), NOW);
      const right = signStatement(keyA, OUTCOME, outcome(open(fresh.db), { journal_lines: 4, journal_sha256: "4".repeat(64), journal_prev: "3".repeat(64) }));
      expect(await submitOutcome(fresh.db, fresh.ctx, A, right, NOW)).toEqual({ ok: true, stored: true });
      expect(fresh.stored()).toEqual([{ lines: 4, sha256: "4".repeat(64), behind: 0 }]);
    });

    it("answers the same bytes of a stored outcome as a repeat before any check of the length", async () => {
      const r = rig();
      const id = open(r.db);
      const signed = signStatement(keyA, OUTCOME, outcome(id));
      expect(await submitOutcome(r.db, r.ctx, A, signed, NOW)).toEqual({ ok: true, stored: true });
      expect(r.ctx.journals.check(A, { ...HEAD, journal_lines: 7, journal_sha256: "7".repeat(64) }, "outcome", NOW)).toBe("ok");
      expect(await submitOutcome(r.db, r.ctx, A, signed, NOW)).toEqual({ ok: true, stored: false });
      expect(r.stored()).toEqual([{ lines: 7, sha256: "7".repeat(64), behind: 0 }]);
    });

    it("checks the head only once the signature holds, and advances it before the insert (d6)", async () => {
      const r = rig();
      const forged = signStatement(authA, OUTCOME, outcome(open(r.db), { journal_lines: 9, journal_sha256: "9".repeat(64) }));
      expect(await submitOutcome(r.db, r.ctx, A, forged, NOW)).toEqual({ ok: false, code: "sealed-not-a-signer" });
      expect(r.stored()).toEqual([]);
      const id = open(r.db);
      const full = new CallerStore(30_000, { perGrant: 0 });
      const caller = { ...r.ctx, callers: full };
      const callerId = open(r.db, "caller");
      expect(await submitOutcome(r.db, caller, A, signStatement(keyA, OUTCOME, outcome(callerId, { sink: "caller" })), NOW, new Uint8Array([1]))).toEqual({ ok: false, code: "caller-store-full" });
      expect(r.stored()).toEqual([{ lines: 3, sha256: "3".repeat(64), behind: 0 }]);
      expect(await submitOutcome(r.db, r.ctx, A, signStatement(keyA, OUTCOME, outcome(id)), NOW)).toEqual({ ok: true, stored: true });
    });
  });

  it("refuses an outcome of A over B's channel, one naming B signed by A, one signed with a key the epoch does not name (unknown key; the stored auth_key case is in test/http/keyholder-releases.test.ts), and one over another blob", async () => {
    const db = scope();
    const id = open(db);
    expect(await submitOutcome(db, CTX, B, signStatement(keyA, OUTCOME, outcome(id)), NOW)).toEqual({ ok: false, code: "sealed-outcome-holder" });
    expect(await submitOutcome(db, { ...CTX, handedTo: () => B }, B, signStatement(keyA, OUTCOME, outcome(id, { holder: B })), NOW)).toEqual({ ok: false, code: "sealed-not-a-signer" });
    expect(await submitOutcome(db, CTX, A, signStatement(authA, OUTCOME, outcome(id)), NOW)).toEqual({ ok: false, code: "sealed-not-a-signer" });
    expect(await submitOutcome(db, CTX, A, signStatement(keyA, OUTCOME, outcome(id, { blob_sha256: "f".repeat(64) })), NOW)).toEqual({ ok: false, code: "sealed-outcome-mismatch" });
    expect(readRelease(db, id)?.outcome).toBeNull();
  });

  it("binds the outcome to the hand-over: never handed to B, B's own signed outcome is refused; handed to B, A's is", async () => {
    const db = scope();
    const id = open(db);
    const byB = signStatement(keyB, OUTCOME, outcome(id, { holder: B }));
    expect(await submitOutcome(db, CTX, B, byB, NOW)).toEqual({ ok: false, code: "sealed-outcome-holder" });
    expect(await submitOutcome(db, { ...CTX, handedTo: () => B }, A, signStatement(keyA, OUTCOME, outcome(id)), NOW)).toEqual({ ok: false, code: "sealed-outcome-holder" });
    expect(readRelease(db, id)?.outcome).toBeNull();
    expect(await submitOutcome(db, { ...CTX, handedTo: () => A }, A, signStatement(keyA, OUTCOME, outcome(id)), NOW)).toEqual({ ok: true, stored: true });
  });

  it("refuses outcome and report of the epoch's holder once a stored rebase voided the epoch after the request", async () => {
    const db = scope();
    const released = open(db, "endpoint:tax-office");
    expect((await submitOutcome(db, CTX, A, signStatement(keyA, OUTCOME, outcome(released)), NOW)).ok).toBe(true);
    const id = open(db);
    const one = (db.prepare("SELECT statement FROM sealed_recipient_set WHERE tier = 'standard' AND epoch = 1").get() as { statement: string }).statement;
    const rebase = { ...(JSON.parse(one) as Record<string, unknown>), epoch: 2, created_at: "2026-11-10T09:30:00Z", supersedes: { base: 0, base_sha256: null, voided: [epochSha256(one)] } };
    sealedInsert(db, "sealed_recipient_set", { tier: "standard", epoch: 2, statement: canonicalJson(rebase), signature: SIGNATURE, signer_fingerprint: FINGERPRINT, received_at: SEALED_AT });
    expect(await submitOutcome(db, CTX, A, signStatement(keyA, OUTCOME, outcome(id)), NOW)).toEqual({ ok: false, code: "sealed-outcome-holder" });
    expect(await submitOutcome(db, { ...CTX, handedTo: () => A }, A, signStatement(keyA, OUTCOME, outcome(id)), NOW)).toEqual({ ok: false, code: "sealed-outcome-holder" });
    expect(await submitReport(db, CTX, A, signStatement(keyA, REPORT, report(released)), NOW)).toEqual({ ok: false, code: "sealed-report-holder" });
    expect(readRelease(db, id)?.outcome).toBeNull();
    expect(readRelease(db, released)?.report).toBeNull();
  });

  it("refuses another operation, version, sink, scope, instance, an unknown release, a holder outside the epoch and a future time", async () => {
    const db = scope();
    const id = open(db);
    const stranger = sshKey("ed25519");
    const cases: [string, SshTestKey, Record<string, unknown>, string][] = [
      [A, keyA, { op: "op-zzzzzzzzzzzz" }, "sealed-outcome-mismatch"],
      [A, keyA, { ref: "groundnote:sealed/acme/s0001@2" }, "sealed-outcome-mismatch"],
      [A, keyA, { sink: "caller" }, "sealed-outcome-mismatch"],
      [A, keyA, { scope: "beta" }, "sealed-wrong-scope"],
      [A, keyA, { instance: "inst-b" }, "sealed-wrong-instance"],
      [A, keyA, { release_id: "rel-zzzzzzzzzzzz" }, "sealed-outcome-unknown"],
      ["h-cccccccc", stranger, { holder: "h-cccccccc" }, "sealed-outcome-holder"],
      [A, keyA, { decided_at: "2026-11-10T10:07:00Z" }, "sealed-statement-future"],
      [A, keyA, { outcome: "expired" }, "sealed-statement-invalid"],
    ];
    for (const [holder, key, change, code] of cases) {
      expect(await submitOutcome(db, CTX, holder, signStatement(key, OUTCOME, outcome(id, change)), NOW), JSON.stringify(change)).toEqual({ ok: false, code });
    }
    expect(readRelease(db, id)?.outcome).toBeNull();
  });

  it("an outcome after the expiry is refused", async () => {
    const db = scope();
    const id = open(db);
    expect(markExpired(db, id, new Date("2026-11-10T10:10:00Z")).ok).toBe(true);
    expect(await submitOutcome(db, CTX, A, signStatement(keyA, OUTCOME, outcome(id)), NOW)).toEqual({ ok: false, code: "sealed-outcome-exists" });
  });
});

describe("releases: the holder's report", () => {
  it("refuses a report before released, then takes it once from the holder that released", async () => {
    const db = scope();
    const id = open(db);
    const signed = signStatement(keyA, REPORT, report(id));
    expect(await submitReport(db, CTX, A, signed, NOW)).toEqual({ ok: false, code: "sealed-report-not-released" });
    expect((await submitOutcome(db, CTX, A, signStatement(keyA, OUTCOME, outcome(id)), NOW)).ok).toBe(true);
    expect(await submitReport(db, CTX, B, signStatement(keyB, REPORT, report(id, { holder: B })), NOW)).toEqual({ ok: false, code: "sealed-report-not-released" });
    expect(await submitReport(db, CTX, A, signStatement(authA, REPORT, report(id)), NOW)).toEqual({ ok: false, code: "sealed-not-a-signer" });
    expect(await submitReport(db, CTX, A, signed, NOW)).toEqual({ ok: true, stored: true });
    expect(await submitReport(db, CTX, A, signed, NOW)).toEqual({ ok: true, stored: false });
    expect(await submitReport(db, CTX, A, signStatement(keyA, REPORT, report(id, { delivered_at: "2026-11-10T10:00:50Z" })), NOW)).toEqual({ ok: false, code: "sealed-report-exists" });
    expect(readRelease(db, id)?.report).toEqual({ holder: A, at: "2026-11-10T10:00:40Z" });
  });

  it("refuses a report after a denial, for a sink other than an endpoint, and one naming another holder or operation", async () => {
    const db = scope();
    const denied = open(db);
    expect((await submitOutcome(db, CTX, A, signStatement(keyA, OUTCOME, outcome(denied, { outcome: "denied", reason: "pre-check" })), NOW)).ok).toBe(true);
    expect(await submitReport(db, CTX, A, signStatement(keyA, REPORT, report(denied)), NOW)).toEqual({ ok: false, code: "sealed-report-not-released" });
    const caller = open(db, "caller");
    expect((await submitOutcome(db, CTX, A, signStatement(keyA, OUTCOME, outcome(caller, { sink: "caller" })), NOW, Buffer.from("ERFUNDEN-5", "utf8"))).ok).toBe(true);
    expect(await submitReport(db, CTX, A, signStatement(keyA, REPORT, report(caller, { sink: "caller" })), NOW)).toEqual({ ok: false, code: "sealed-report-sink" });
    expect(await submitReport(db, CTX, A, signStatement(keyA, REPORT, report(caller, { holder: B })), NOW)).toEqual({ ok: false, code: "sealed-report-holder" });
    expect(await submitReport(db, CTX, A, signStatement(keyA, REPORT, report(caller, { op: "op-zzzzzzzzzzzz" })), NOW)).toEqual({ ok: false, code: "sealed-report-mismatch" });
  });
});
