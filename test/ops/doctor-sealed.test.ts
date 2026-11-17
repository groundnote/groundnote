import { beforeAll, describe, expect, it } from "vitest";
import type { SealedConfig } from "../../src/config/sealed.js";
import type { Db } from "../../src/db/connection.js";
import { checkSealedRecipients, HOLDERS_UNKNOWN_SHAPE, UNKNOWN_SHAPE, type SealedRecipientsFacts } from "../../src/ops/doctor/sealed-checks.js";
import { failure } from "../../src/ops/cli-http.js";
import { ChainAnswer } from "../../src/ops/cli-sealed.js";
import { canonicalJson, epochSha256, type SealedContext, type Tier } from "../../src/sealed/chain.js";
import { listEpochs, sealingHead, submitEpoch, submitPinConfirm } from "../../src/sealed/chain-store.js";
import type { Recipient, StrictRecipientSet } from "../../src/sealed/statements.js";
import { KEYGEN, recipientEntry, signStatement, sshKey, tagRecipient, x25519Recipient, type SshTestKey } from "../helpers/sealed-keys.js";
import { emptyScope } from "../support/redaction.js";

// doctor `sealed-recipients` (D426) over chains stored by the real chain store. Keys are made by ssh-keygen in a tmpdir;
// every value is invented.

const SET = "groundnote-sealed-set";
const ctx: SealedContext = { keygen: KEYGEN, instance: "inst-a", scope: "acme" };
const AT = "2026-11-10T10:00:00Z";
const NOW = new Date("2026-11-10T10:01:00Z");
const SEALED: SealedConfig = { scopes: { acme: { tier: "strict", detection: "off" } }, kinds: { "tax-id": { form: "value", min_tier: "strict" }, "date-of-birth": { form: "value" } }, subject_types: ["person", "organisation"], max_document_bytes: 20_971_520, purposes: {}, release: { operation_max_days: 7, auto_wait_s: 20, delivery_ttl_s: 30 } };

let online: SshTestKey;
let recovery: SshTestKey;
let holderKey: SshTestKey;
let interactive: Recipient;
let recoveryHolder: Recipient;

beforeAll(async () => {
  online = sshKey("ecdsa");
  recovery = sshKey("ed25519");
  holderKey = sshKey("ecdsa");
  interactive = recipientEntry("interactive", tagRecipient(), holderKey.publicKey);
  recoveryHolder = recipientEntry("recovery", await x25519Recipient());
});

function strictSet(epoch: number, change: Partial<StrictRecipientSet> = {}): StrictRecipientSet {
  return {
    v: 1, instance: "inst-a", scope: "acme", tier: "strict", epoch, created_at: AT,
    recipients: [interactive, recoveryHolder],
    signers: [{ key: online.publicKey, role: "online" }, { key: recovery.publicKey, role: "recovery" }],
    kind_floors: { "tax-id": "strict" },
    ...change,
  };
}

async function submit(db: Db, set: StrictRecipientSet, scopeTier: Tier = "strict"): Promise<void> {
  expect(await submitEpoch({ db, ctx, scopeTier, signed: signStatement(online, SET, set), now: NOW })).toMatchObject({ ok: true });
}

/** Strict epoch 1, confirmed by its own interactive holder after the first-use comparison: it has pin evidence. */
async function confirmed(): Promise<Db> {
  const db = emptyScope();
  await submit(db, strictSet(1));
  const confirm = { v: 1, instance: "inst-a", scope: "acme", tier: "strict", epoch: 1, set_sha256: epochSha256(canonicalJson(strictSet(1))), holder: interactive.holder, at: AT };
  expect(await submitPinConfirm({ db, ctx, tier: "strict", epoch: 1, signed: signStatement(holderKey, "groundnote-sealed-pin", confirm), now: NOW })).toMatchObject({ ok: true });
  return db;
}

/** What `GET /ops/sealed/acme/chain` answers for `db`. */
function answerOf(db: Db, tier: Tier = "strict"): ChainAnswer {
  const head = sealingHead(db);
  return ChainAnswer.parse({ instance: "inst-a", scope: "acme", tier, epochs: listEpochs(db), sealing_head: { strict: head.strict?.set.epoch ?? null, standard: head.standard?.set.epoch ?? null } });
}

function facts(answer: ChainAnswer | null, sealed: SealedConfig = SEALED, change: Partial<SealedRecipientsFacts> = {}): SealedRecipientsFacts {
  return { host: true, config: { instance: "inst-a", sealed }, keygen: KEYGEN, chains: [{ scope: "acme", tier: sealed.scopes.acme?.tier ?? "strict", chain: answer === null ? { ok: false, code: "scope-unknown" } : { ok: true, answer } }], holders: null, ...change };
}

describe("doctor sealed-recipients", () => {
  it("skips without the sealed block, away from the host and while the service does not answer", async () => {
    expect(await checkSealedRecipients({ host: true, config: { instance: "inst-a" }, keygen: KEYGEN, chains: null, holders: null })).toMatchObject({ status: "skip", message: "no sealed block in groundnote.json" });
    expect(await checkSealedRecipients({ ...facts(null), host: false })).toMatchObject({ status: "skip" });
    expect(await checkSealedRecipients({ ...facts(null), chains: null })).toMatchObject({ status: "skip", message: "the service did not answer (see ops-socket)" });
  });

  it("is ok for a clean chain whose epoch has pin evidence", async () => {
    expect(await checkSealedRecipients(facts(answerOf(await confirmed())))).toMatchObject({ status: "ok", remedy: null });
  });

  it("warns for a chain without a sealing head, naming the confirmation as the fix", async () => {
    const db = emptyScope();
    await submit(db, strictSet(1));
    const finding = await checkSealedRecipients(facts(answerOf(db)));
    expect(finding).toMatchObject({ status: "warn", message: "acme: no strict epoch has pin evidence, so nothing can be sealed to the strict chain" });
    expect(finding.remedy).toContain("SealedPinConfirm");
  });

  it("fails when min_tier and the signed kind_floors differ", async () => {
    const sealed: SealedConfig = { ...SEALED, kinds: { ...SEALED.kinds, "id-card-no": { form: "value", min_tier: "strict" } } };
    const finding = await checkSealedRecipients(facts(answerOf(await confirmed()), sealed));
    expect(finding).toMatchObject({ status: "fail", message: "acme: kind_floors of strict epoch 1 differ from sealed.kinds (min_tier strict without a floor: id-card-no)" });
    expect(finding.remedy).toContain("groundnote sealed chain draft acme --tier strict");
  });

  it("fails for a signed floor the config no longer floors", async () => {
    const sealed: SealedConfig = { ...SEALED, kinds: { "tax-id": { form: "value" } } };
    const finding = await checkSealedRecipients(facts(answerOf(await confirmed()), sealed));
    expect(finding).toMatchObject({ status: "fail", message: "acme: kind_floors of strict epoch 1 differ from sealed.kinds (floor without min_tier strict: tax-id)" });
  });

  it("fails for tier strict with a stored standard chain, which is never removed", async () => {
    const db = await confirmed();
    const alwaysOn = recipientEntry("always-on", tagRecipient(), sshKey("ed25519").publicKey);
    const standard = { v: 1, instance: "inst-a", scope: "acme", tier: "standard", epoch: 1, strict_epoch: 1, created_at: AT, recipients: [interactive, alwaysOn, recoveryHolder] };
    expect(await submitEpoch({ db, ctx, scopeTier: "standard", signed: signStatement(online, SET, standard), now: NOW })).toMatchObject({ ok: true });
    const finding = await checkSealedRecipients(facts(answerOf(db)));
    expect(finding).toMatchObject({ status: "fail" });
    expect(finding.message).toContain("acme: tier strict, but a standard chain is stored");
    expect(finding.remedy).toContain("set sealed.scopes.acme.tier to standard; a stored chain is never removed");
  });

  it("fails when the scope's tier differs from the stored chains", async () => {
    const sealed: SealedConfig = { ...SEALED, scopes: { acme: { tier: "standard", detection: "off" } } };
    const finding = await checkSealedRecipients(facts(answerOf(await confirmed(), "standard"), sealed));
    expect(finding).toMatchObject({ status: "fail", message: "acme: tier standard, but no standard chain is stored" });
    expect(finding.remedy).toContain("--tier standard");
  });

  it("fails for a sealed scope without a strict chain and for one the service gave no chain for", async () => {
    expect(await checkSealedRecipients(facts(answerOf(emptyScope())))).toMatchObject({ status: "fail", message: "acme: sealed, but no strict chain is stored" });
    expect(await checkSealedRecipients(facts(null))).toMatchObject({ status: "fail", message: "acme: the service gave no chain (scope-unknown)", remedy: "create the scope with `groundnote scope create acme`" });
  });

  it("names the fix that fits the code the service refused the chain with", async () => {
    const refused = async (code: string): Promise<string | null> => (await checkSealedRecipients({ ...facts(null), chains: [{ scope: "acme", tier: "strict", chain: { ok: false, code } }] })).remedy;
    expect(await refused("sealed-scope-off")).toContain("restart it with this groundnote.json");
    expect(await refused("sealed-off")).toContain("restart it with this groundnote.json");
    expect(await refused("internal")).toContain("groundnote restore");
    expect(await refused(UNKNOWN_SHAPE)).toContain("run the CLI of the service's version");
    expect(await refused("ops-unreachable")).toContain("groundnote sealed chain show acme");
    const odd = await checkSealedRecipients({ ...facts(null), chains: [{ scope: "acme", tier: "strict", chain: { ok: false, code: "x y; rm" } }] });
    expect(odd.message).toBe("acme: the service gave no chain (unexpected value)");
  });

  it("a 5xx without an error body names the service log, not the CLI version, and differs from an unreadable answer (R7)", async () => {
    const crashed = failure(500, undefined).code;
    expect(crashed).not.toBe(UNKNOWN_SHAPE);
    const finding = await checkSealedRecipients({ ...facts(null), chains: [{ scope: "acme", tier: "strict", chain: { ok: false, code: crashed } }] });
    expect(finding.remedy).toContain("read the service log");
    expect(finding.remedy).not.toContain("CLI of the service's version");
  });

  it("warns for a registered, not revoked holder that no epoch that counts names, with its fix (D426)", async () => {
    const answer = answerOf(await confirmed());
    const holder = (id: string, status: "active" | "revoked" = "active") => ({ id, kind: "interactive", status });
    const listed = (holders: ReturnType<typeof holder>[]) => checkSealedRecipients(facts(answer, SEALED, { holders: { ok: true, holders } }));
    expect(await listed([holder(interactive.holder), holder("h-revoked1", "revoked")])).toMatchObject({ status: "ok" });
    const stray = await listed([holder(interactive.holder), holder("h-strayaa1")]);
    expect(stray).toMatchObject({ status: "warn", message: "key holder h-strayaa1 is registered, but the sealing head of no sealed chain names it" });
    expect(stray.remedy).toContain("groundnote keyholder disable h-strayaa1");
    expect(stray.remedy).toContain("groundnote sealed chain draft <scope>");
    const unknownScope = await checkSealedRecipients({ ...facts(null), holders: { ok: true, holders: [holder("h-strayaa1")] } });
    expect(unknownScope.message).not.toContain("h-strayaa1");
    const refused = await checkSealedRecipients(facts(answer, SEALED, { holders: { ok: false, code: "sealed-off" } }));
    expect(refused).toMatchObject({ status: "warn", message: "the service gave no key holder list (sealed-off)" });
    const unreadable = await checkSealedRecipients(facts(answer, SEALED, { holders: { ok: false, code: HOLDERS_UNKNOWN_SHAPE } }));
    expect(unreadable.remedy).toContain("run the CLI of the service's version");
  });

  it("compares with the epoch at the sealing head: a waiting epoch neither names a holder it adds nor drops one (S4)", async () => {
    const successor = recipientEntry("interactive", tagRecipient(), sshKey("ecdsa").publicKey);
    const holders = [interactive.holder, successor.holder].map((id) => ({ id, kind: "interactive", status: "active" as const }));
    const atHead = async (waiting: StrictRecipientSet): Promise<string> => {
      const db = await confirmed();
      expect(await submitEpoch({ db, ctx, scopeTier: "strict", signed: signStatement(recovery, SET, waiting), now: NOW })).toMatchObject({ ok: true });
      const answer = { ...answerOf(db), sealing_head: { strict: 1, standard: null } };
      return (await checkSealedRecipients(facts(answer, SEALED, { holders: { ok: true, holders } }))).message;
    };
    const adds = await atHead(strictSet(2, { recipients: [interactive, successor, recoveryHolder] }));
    expect(adds).toContain(`key holder ${successor.holder} is registered, but the sealing head of no sealed chain names it`);
    expect(adds).not.toContain(`key holder ${interactive.holder}`);
    const drops = await atHead(strictSet(2, { recipients: [successor, recoveryHolder] }));
    expect(drops).not.toContain(`key holder ${interactive.holder}`);
    expect(drops).toContain(`key holder ${successor.holder} is registered`);
  });

  it("names at most 20 unnamed holders one by one and counts the rest (S2)", async () => {
    const holders = Array.from({ length: 23 }, (_, i) => ({ id: `h-many${String(i).padStart(4, "0")}`, kind: "interactive", status: "active" as const }));
    const finding = await checkSealedRecipients(facts(answerOf(await confirmed()), SEALED, { holders: { ok: true, holders } }));
    expect(finding.message.match(/key holder h-many\d{4} is registered/g)).toHaveLength(20);
    expect(finding.message).toContain("… and 3 more key holders that the sealing head of no sealed chain names");
  });

  it("fails when an epoch does not pass the check from epoch 1", async () => {
    const db = await confirmed();
    await submit(db, strictSet(2, { created_at: "2026-11-10T10:00:30Z" }));
    const answer = answerOf(db);
    const [one, two] = answer.epochs;
    if (one === undefined || two === undefined) throw new Error("two epochs expected");
    two.signature = one.signature;
    const finding = await checkSealedRecipients(facts(answer));
    expect(finding.status).toBe("fail");
    expect(finding.message).toMatch(/^acme: strict epoch 2 fails the check from epoch 1 \(sealed-/);
    expect(finding.remedy).toContain("--rebase");
    expect(finding.remedy).toContain("(`sealed-void-pinned`) only a restore of the scope from the newest good backup removes (`groundnote restore`)");
  });

  it("binds every statement to the instance of groundnote.json, not to the service's answer", async () => {
    const answer = answerOf(await confirmed());
    const finding = await checkSealedRecipients(facts({ ...answer, instance: "inst-b" }));
    expect(finding).toMatchObject({ status: "fail", message: "acme: the service answers for instance inst-b, groundnote.json names inst-a" });
    expect(finding.remedy).toContain("GROUNDNOTE_CONFIG");
    const config = await checkSealedRecipients({ ...facts(answer), config: { instance: "inst-b", sealed: SEALED } });
    expect(config).toMatchObject({ status: "fail", message: "acme: the service answers for instance inst-a, groundnote.json names inst-b" });
  });

  it("fails when the service runs the scope with another tier than groundnote.json says", async () => {
    const finding = await checkSealedRecipients(facts(answerOf(await confirmed(), "standard")));
    expect(finding).toMatchObject({ status: "fail", message: "acme: the service runs tier standard, groundnote.json says strict", remedy: "restart the service with this groundnote.json" });
  });

  it("fails when the service lists an epoch under another tier or number than its signed statement", async () => {
    for (const change of [{ tier: "standard" as const }, { epoch: 2 }]) {
      const answer = answerOf(await confirmed());
      const [one] = answer.epochs;
      if (one === undefined) throw new Error("one epoch expected");
      Object.assign(one, change);
      const finding = await checkSealedRecipients(facts(answer));
      expect(finding.status, JSON.stringify(change)).toBe("fail");
      expect(finding.message).toContain(`${one.tier} epoch ${String(one.epoch)} holds a signed strict epoch 1`);
    }
  });

  it("checks the effective chain: an epoch a rebase voided does not count", async () => {
    const db = await confirmed();
    const two = strictSet(2, { created_at: "2026-11-10T10:00:30Z" });
    await submit(db, two);
    const supersedes = { base: 1, base_sha256: epochSha256(canonicalJson(strictSet(1))), voided: [epochSha256(canonicalJson(two))] };
    await submit(db, strictSet(3, { supersedes }));
    const answer = answerOf(db);
    expect(answer.epochs.map((e) => e.voided_by)).toEqual([null, 3, null]);
    expect(await checkSealedRecipients(facts(answer))).toMatchObject({ status: "ok" });
  });

  it("a standard epoch whose strict epoch a rebase voided does not count", async () => {
    const db = emptyScope();
    const alwaysOn = recipientEntry("always-on", tagRecipient(), sshKey("ed25519").publicKey);
    await submit(db, strictSet(1), "standard");
    const standard = { v: 1, instance: "inst-a", scope: "acme", tier: "standard", epoch: 1, strict_epoch: 1, created_at: AT, recipients: [interactive, alwaysOn, recoveryHolder] };
    expect(await submitEpoch({ db, ctx, scopeTier: "standard", signed: signStatement(online, SET, standard), now: NOW })).toMatchObject({ ok: true });
    const fresh = strictSet(2, { created_at: "2026-11-10T10:00:30Z", supersedes: { base: 0, base_sha256: null, voided: [epochSha256(canonicalJson(strictSet(1)))] } });
    expect(await submitEpoch({ db, ctx, scopeTier: "standard", signed: signStatement(recovery, SET, fresh), now: NOW })).toMatchObject({ ok: true });
    const answer = answerOf(db, "standard");
    expect(answer.epochs.map((e) => [e.tier, e.voided_by])).toEqual([["strict", 2], ["strict", null], ["standard", null]]);
    const sealed: SealedConfig = { ...SEALED, scopes: { acme: { tier: "standard", detection: "off" } } };
    const finding = await checkSealedRecipients(facts(answer, sealed));
    expect(finding.status).toBe("fail");
    expect(finding.message).toContain("acme: tier standard, but no standard epoch counts");
    expect(finding.remedy).toContain("groundnote sealed chain draft acme --tier standard --rebase 0");

    // The named fix leads to pin evidence: the strict bootstrap confirmed, a standard rebase on 0 confirmed by its holder.
    const confirm = (tier: Tier, epoch: number, set: object) => signStatement(holderKey, "groundnote-sealed-pin", { v: 1, instance: "inst-a", scope: "acme", tier, epoch, set_sha256: epochSha256(canonicalJson(set)), holder: interactive.holder, at: "2026-11-10T10:00:45Z" });
    expect(await submitPinConfirm({ db, ctx, tier: "strict", epoch: 2, signed: confirm("strict", 2, fresh), now: NOW })).toMatchObject({ ok: true });
    const rebased = { ...standard, epoch: 2, strict_epoch: 2, supersedes: { base: 0, base_sha256: null, voided: [epochSha256(canonicalJson(standard))] } };
    expect(await submitEpoch({ db, ctx, scopeTier: "standard", signed: signStatement(online, SET, rebased), now: NOW })).toMatchObject({ ok: true });
    expect(await submitPinConfirm({ db, ctx, tier: "standard", epoch: 2, signed: confirm("standard", 2, rebased), now: NOW })).toMatchObject({ ok: true });
    expect(await checkSealedRecipients(facts(answerOf(db, "standard"), sealed))).toMatchObject({ status: "ok" });
  });

  it("fails without an executable ssh-keygen and names the path", async () => {
    const missing = "/nonexistent/ssh-keygen";
    const finding = await checkSealedRecipients(facts(answerOf(await confirmed()), SEALED, { keygen: missing }));
    expect(finding).toMatchObject({ status: "fail", message: `no executable ssh-keygen at ${missing}; no chain can be checked` });
    expect(finding.remedy).toContain("install OpenSSH");
    expect(await checkSealedRecipients({ ...facts(null), keygen: missing, chains: null })).toMatchObject({ status: "fail" });
  });
});
