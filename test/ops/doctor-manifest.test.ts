import { beforeAll, describe, expect, it } from "vitest";
import type { SealedConfig } from "../../src/config/sealed.js";
import type { Db } from "../../src/db/connection.js";
import { checkSealedManifest, MANIFEST_UNKNOWN_SHAPE, type ManifestHolders, type SealedManifestFacts } from "../../src/ops/doctor/manifest-checks.js";
import { ChainAnswer } from "../../src/ops/cli-sealed.js";
import { canonicalJson, epochSha256 } from "../../src/sealed/chain.js";
import { listEpochs, sealingHead, submitEpoch } from "../../src/sealed/chain-store.js";
import { headEpochs } from "../../src/sealed/manifest-store.js";
import { sshFingerprint } from "../../src/sealed/ssh-signature.js";
import type { ManifestEpoch, RecipientSet, SealedManifest, StrictRecipientSet } from "../../src/sealed/statements.js";
import { recipientEntry, signStatement, tagRecipient, x25519Recipient } from "../helpers/sealed-keys.js";
import { CHAIN_CTX, chainKeys, pinEpoch, standardSet, strictSet, type ChainKeys } from "../support/sealed-chain.js";
import { REPORT_VALUES, report } from "../support/integrity.js";
import { emptyScope } from "../support/redaction.js";

// doctor `sealed-manifest` (architecture.md §16.16, 4f-1c-2) over chains stored by the real chain store. Keys are made by
// ssh-keygen in a tmpdir; every value is invented.

const AT = "2026-11-10T10:00:00Z";
const SEALED: SealedConfig = {
  scopes: { acme: { tier: "strict", detection: "off" } },
  kinds: {},
  subject_types: ["person", "organisation"],
  max_document_bytes: 20_971_520,
  purposes: {},
  release: { operation_max_days: 7, auto_wait_s: 20, delivery_ttl_s: 30 },
  channel: { listen: { host: "127.0.0.1", port: 8443 } },
  integrity: { report_dir: "/srv/integrity" },
};
const READ = { ok: true as const, report: report(AT) };

let keys: ChainKeys;

beforeAll(async () => {
  keys = await chainKeys();
});

async function pinned(...sets: RecipientSet[]): Promise<Db> {
  const db = emptyScope();
  for (const set of sets) await pinEpoch(db, keys, set);
  return db;
}

/** Stores the epoch signed by the online signer without a pin confirmation: it waits above the sealing head. */
async function waiting(db: Db, set: StrictRecipientSet): Promise<void> {
  const result = await submitEpoch({ db, ctx: CHAIN_CTX, scopeTier: "standard", signed: signStatement(keys.online, "groundnote-sealed-set", set), now: new Date("2026-11-10T10:01:00Z") });
  expect(result.ok).toBe(true);
}

const active = (id: string): { id: string; status: "active"; auth_key_fingerprint: string } => ({ id, status: "active", auth_key_fingerprint: `SHA256:invented-${id}` });

function answerOf(db: Db): ChainAnswer {
  const head = sealingHead(db);
  return ChainAnswer.parse({ instance: "inst-a", scope: "acme", tier: "strict", epochs: listEpochs(db), sealing_head: { strict: head.strict?.set.epoch ?? null, standard: head.standard?.set.epoch ?? null } });
}

function manifestOf(db: Db, change: Partial<SealedManifest> = {}): string {
  const epochs: ManifestEpoch[] = headEpochs(new Map([["acme", sealingHead(db)]]));
  return canonicalJson({ v: 1, instance: "inst-a", seq: 3, at: AT, values: REPORT_VALUES, epochs, ...change });
}

function facts(db: Db, change: Partial<SealedManifestFacts> = {}, statement: string | null = manifestOf(db)): SealedManifestFacts {
  const manifest = statement === null ? null : { seq: 3, statement, statement_sha256: "0".repeat(64), submitted_at: AT, signatures: [{ scope: "acme", signature: "invented" }] };
  return {
    host: true,
    config: { instance: "inst-a", sealed: SEALED },
    chains: [{ scope: "acme", tier: "strict", chain: { ok: true, answer: answerOf(db) } }],
    manifest: { ok: true, answer: { manifest } },
    holders: { ok: true, holders: [] },
    read: READ,
    ...change,
  };
}

function holders(...list: { id: string; status: "active" | "revoked"; auth_key_fingerprint: string }[]): ManifestHolders {
  return { ok: true, holders: list };
}

describe("doctor sealed-manifest", () => {
  it("skips away from the host, without sealed.channel and while the service does not answer", async () => {
    const db = await pinned(strictSet(keys, 1));
    expect(checkSealedManifest({ ...facts(db), host: false })).toMatchObject({ status: "skip" });
    expect(checkSealedManifest({ ...facts(db), config: { instance: "inst-a", sealed: { ...SEALED, channel: undefined } } })).toMatchObject({ status: "skip", message: "no sealed.channel in groundnote.json, so no holder asks for the manifest" });
    expect(checkSealedManifest({ ...facts(db), manifest: null })).toMatchObject({ status: "skip", message: "the service did not answer (see ops-socket)" });
  });

  it("is ok when the newest manifest matches the report and the stored heads", async () => {
    const db = await pinned(strictSet(keys, 1));
    expect(checkSealedManifest(facts(db))).toMatchObject({ status: "ok", message: "the newest manifest (seq 3) matches the report and the stored heads", remedy: null });
  });

  it("warns while no manifest is stored, naming how one is made", async () => {
    const finding = checkSealedManifest(facts(await pinned(strictSet(keys, 1)), {}, null));
    expect(finding).toMatchObject({ status: "warn", message: "sealed.channel is set, but no integrity manifest is stored, so the gate of every holder stays closed" });
    expect(finding.remedy).toContain("groundnote sealed manifest draft");
    expect(finding.remedy).toContain("groundnote sealed manifest submit");
    expect(finding.remedy).not.toContain("/ops/sealed/manifest");
    expect(finding.remedy).toContain("check the full content");
  });

  it("fails when the report differs from the manifest, naming the fields and never a value", async () => {
    const db = await pinned(strictSet(keys, 1));
    const changed = { ...READ, report: { ...READ.report, values: { ...REPORT_VALUES, docker_group: ["invented-account"] } } };
    const finding = checkSealedManifest(facts(db, { read: changed }));
    expect(finding).toMatchObject({ status: "fail", message: "the report differs from the newest manifest (seq 3) in docker_group, so every holder stops at its next check" });
    expect(`${finding.message} ${String(finding.remedy)}`).not.toContain("invented-account");
  });

  it("fails when the manifest names other epochs than the stored heads", async () => {
    const db = await pinned(strictSet(keys, 1), { ...strictSet(keys, 2) });
    const older = manifestOf(db, { epochs: [{ scope: "acme", tier: "strict", epoch: 1, sha256: "a".repeat(64) }] });
    const finding = checkSealedManifest(facts(db, {}, older));
    expect(finding).toMatchObject({ status: "fail", message: "the newest manifest (seq 3) names other epochs than the stored heads of acme, so no holder accepts it" });
  });

  it("names a refused or unreadable answer of the manifest route by its code", async () => {
    const db = await pinned(strictSet(keys, 1));
    const unknown = checkSealedManifest(facts(db, { manifest: { ok: false, code: MANIFEST_UNKNOWN_SHAPE } }));
    expect(unknown).toMatchObject({ status: "fail", message: "the service gave no integrity manifest (manifest-answer-unknown)" });
    expect(unknown.remedy).toContain("CLI of the service's version");
  });

  it("warns without a report and names that 4f-1 needs Docker (b7)", async () => {
    const db = await pinned(strictSet(keys, 1));
    const finding = checkSealedManifest(facts(db, { read: { ok: false, code: "sealed-manifest-report-missing", reason: "absent" } }));
    expect(finding.status).toBe("warn");
    expect(finding.message).toContain("no integrity report to compare the manifest with (reason absent, see sealed-integrity-report); without Docker on the host there is none");
    expect(finding.remedy).toContain("docker inspect");
  });

  it("names every signer of the strict head whose key is also a holder's auth_key or signing_key (R5)", async () => {
    const signsToo = recipientEntry("interactive", tagRecipient(), keys.recovery.publicKey);
    const db = await pinned({ ...strictSet(keys, 1), recipients: [keys.interactive, signsToo, keys.recoveryHolder] });
    const online = sshFingerprint(keys.online.publicKey);
    const recovery = sshFingerprint(keys.recovery.publicKey);
    const finding = checkSealedManifest(facts(db, { holders: holders({ id: "h-online-too", status: "revoked", auth_key_fingerprint: online }) }));
    expect(finding.status).toBe("warn");
    expect(finding.message).toContain(`acme: online signer ${online} of strict epoch 1 is also the auth_key of key holder h-online-too, so no manifest counts its signature`);
    expect(finding.message).toContain(`acme: recovery signer ${recovery} of strict epoch 1 is also the signing_key of key holder ${signsToo.holder}, so no manifest counts its signature`);
    expect(finding.remedy).toContain("groundnote sealed chain draft acme --tier strict");
  });

  it("warns for a holder not revoked that only a superseded epoch names, with the revocation as the fix (S1)", async () => {
    const dropped = recipientEntry("recovery", await x25519Recipient());
    const db = await pinned({ ...strictSet(keys, 1), recipients: [keys.interactive, keys.recoveryHolder, dropped] }, strictSet(keys, 2));
    const current = keys.interactive.holder;
    const list = holders(
      { id: dropped.holder, status: "active", auth_key_fingerprint: "SHA256:invented-a" },
      { id: current, status: "active", auth_key_fingerprint: "SHA256:invented-b" },
      { id: "h-revoked", status: "revoked", auth_key_fingerprint: "SHA256:invented-c" },
    );
    const finding = checkSealedManifest(facts(db, { holders: list }));
    expect(finding).toMatchObject({
      status: "warn",
      message: `key holder ${dropped.holder} is not revoked and only superseded epochs name it, no current head: the channel still serves it the host's integrity report`,
      remedy: `revoke it with \`groundnote keyholder disable ${dropped.holder}\`; taking it out of the sets does not stop the report, only the revocation does`,
    });
    const revoked = checkSealedManifest(facts(db, { holders: holders({ id: dropped.holder, status: "revoked", auth_key_fingerprint: "SHA256:invented-a" }) }));
    expect(revoked.status).toBe("ok");
  });

  it("warns for a holder that only a voided epoch names, though that epoch lies above the sealing head (S1)", async () => {
    const voidedOnly = recipientEntry("recovery", await x25519Recipient());
    const db = await pinned(strictSet(keys, 1));
    const second = { ...strictSet(keys, 2), recipients: [keys.interactive, keys.recoveryHolder, voidedOnly] };
    await waiting(db, second);
    const supersedes = { base: 1, base_sha256: epochSha256(canonicalJson(strictSet(keys, 1))), voided: [epochSha256(canonicalJson(second))] };
    await waiting(db, { ...strictSet(keys, 3), supersedes });
    const finding = checkSealedManifest(facts(db, { holders: holders(active(voidedOnly.holder), active(keys.interactive.holder)) }));
    expect(finding).toMatchObject({ status: "warn", message: `key holder ${voidedOnly.holder} is not revoked and only superseded epochs name it, no current head: the channel still serves it the host's integrity report` });
  });

  it("does not warn for a holder only an epoch waiting above the sealing head names, nor for one in the current standard head (S1)", async () => {
    const waitingOnly = recipientEntry("recovery", await x25519Recipient());
    const db = await pinned(strictSet(keys, 1), standardSet(keys, 1, 1));
    await waiting(db, { ...strictSet(keys, 2), recipients: [keys.interactive, keys.recoveryHolder, waitingOnly] });
    expect(sealingHead(db).strict?.set.epoch).toBe(1);
    const finding = checkSealedManifest(facts(db, { holders: holders(active(waitingOnly.holder), active(keys.alwaysOn.holder)) }));
    expect(finding).toMatchObject({ status: "ok", remedy: null });
  });

  it("names a signer whose key is the signing_key of a recipient of the standard head (R5)", async () => {
    const alwaysOn = recipientEntry("always-on", tagRecipient(), keys.recovery.publicKey);
    const db = await pinned(strictSet(keys, 1), { ...standardSet(keys, 1, 1), recipients: [keys.interactive, alwaysOn, keys.recoveryHolder] });
    const finding = checkSealedManifest(facts(db));
    expect(finding).toMatchObject({ status: "warn", message: `acme: recovery signer ${sshFingerprint(keys.recovery.publicKey)} of strict epoch 1 is also the signing_key of key holder ${alwaysOn.holder}, so no manifest counts its signature` });
  });

  it("leaves out the epoch, signer and holder lines while a chain is unusable", async () => {
    const dropped = recipientEntry("recovery", await x25519Recipient());
    const db = await pinned({ ...strictSet(keys, 1), recipients: [keys.interactive, keys.recoveryHolder, dropped] }, strictSet(keys, 2));
    const list = holders(active(dropped.holder), { id: "h-online-too", status: "active", auth_key_fingerprint: sshFingerprint(keys.online.publicKey) });
    const finding = checkSealedManifest(facts(db, { holders: list, chains: [{ scope: "acme", tier: "strict", chain: { ok: false, code: "scope-unknown" } }] }, manifestOf(db, { epochs: [{ scope: "acme", tier: "strict", epoch: 1, sha256: "a".repeat(64) }] })));
    expect(finding).toMatchObject({ status: "ok", message: "the newest manifest (seq 3) matches the report; its epochs are not compared while a chain is unusable (see sealed-recipients)", remedy: null });
  });

  it("fails for a stored manifest that does not parse, with the restore as the fix", async () => {
    const finding = checkSealedManifest(facts(await pinned(strictSet(keys, 1)), {}, "{}"));
    expect(finding.status).toBe("fail");
    expect(finding.message).toMatch(/^the newest manifest \(seq 3\) does not parse \(sealed-[a-z-]+\)$/);
    expect(finding.remedy).toContain("groundnote restore");
  });
});
