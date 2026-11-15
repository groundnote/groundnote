import { describe, expect, it, vi, type Mock } from "vitest";
import { checkIntegrity, type IntegrityFetch, type IntegrityInput, type ServedPins } from "../../src/holder/integrity.js";
import { canonicalJson, epochSha256, type PinnedEpoch } from "../../src/sealed/chain.js";
import type { ManifestContext } from "../../src/sealed/manifest.js";
import { verifySshSignature } from "../../src/sealed/ssh-signature.js";
import type { IntegrityReport, IntegrityValues, ManifestSignature, SealedManifest, StrictRecipientSet } from "../../src/sealed/statements.js";
import { KEYGEN, sshKey, sshSign, type SshTestKey } from "../helpers/sealed-keys.js";
import { REPORT_VALUES } from "../support/integrity.js";
import { chainKeys, strictSet, type ChainKeys } from "../support/sealed-chain.js";

// The holder's check of the integrity manifest (architecture.md §16.16, 4f-1e-1); keys from ssh-keygen, data invented.

const NAMESPACE = "groundnote-sealed-manifest";
const AT = "2026-11-15T10:00:00Z";
const NOW = new Date("2026-11-15T10:01:00Z");
const H = (char: string): string => char.repeat(64);

const pin = <S extends StrictRecipientSet>(set: S): PinnedEpoch<S> => ({ set, sha256: epochSha256(canonicalJson(set)) });
const entry = (p: PinnedEpoch): SealedManifest["epochs"][number] => ({ scope: p.set.scope, tier: "strict", epoch: p.set.epoch, sha256: p.sha256 });
const sign = (key: SshTestKey, manifest: SealedManifest, scope: string): ManifestSignature => ({ scope, signature: sshSign(key, NAMESPACE, Buffer.from(canonicalJson(manifest), "utf8")) });
const answer = (manifest: SealedManifest | null, signatures: ManifestSignature[], report: IntegrityReport | null = { v: 1, at: AT, values: REPORT_VALUES }): IntegrityFetch => ({
  kind: "answer",
  status: 200,
  body: { instance: "inst-a", report, manifest: manifest === null ? null : { statement: canonicalJson(manifest), signatures } },
});

interface World {
  a: ChainKeys;
  b: ChainKeys;
  acme: PinnedEpoch<StrictRecipientSet>;
  beta: PinnedEpoch<StrictRecipientSet>;
  manifest: SealedManifest;
  served: ServedPins[];
}

async function world(): Promise<World> {
  const a = await chainKeys();
  const b = await chainKeys();
  const acme = pin(strictSet(a, 1));
  const beta = pin({ ...strictSet(b, 1), scope: "beta" });
  const manifest: SealedManifest = { v: 1, instance: "inst-a", seq: 3, at: AT, values: REPORT_VALUES, epochs: [entry(acme), entry(beta)] };
  return { a, b, acme, beta, manifest, served: [{ scope: "acme", strict: [acme], standard: [] }, { scope: "beta", strict: [beta], standard: [] }] };
}

const context = (): ManifestContext & { verify: Mock<typeof verifySshSignature> } => ({ keygen: KEYGEN, instance: "inst-a", now: NOW, verify: vi.fn(verifySshSignature) });
const run = (w: World, fetched: IntegrityFetch, rest: Partial<IntegrityInput> = {}): ReturnType<typeof checkIntegrity> =>
  checkIntegrity({ ctx: context(), fetched, last: null, served: w.served, holderKeys: [], ...rest });
const signedBoth = (w: World, manifest: SealedManifest = w.manifest): ManifestSignature[] => [sign(w.a.online, manifest, "acme"), sign(w.b.recovery, manifest, "beta")];

describe("checkIntegrity (16.16 4f-1e-1)", () => {
  it("answers ok for every served scope equal, signed and the values equal, and repeat for the same bytes again", async () => {
    const w = await world();
    const outcome = await run(w, answer(w.manifest, signedBoth(w)));
    if (outcome.result !== "ok") throw new Error("expected ok");
    expect(outcome).toMatchObject({ manifest: { seq: 3, at: AT }, repeat: false });
    expect(outcome.manifest.sha256).toBe(epochSha256(canonicalJson(w.manifest)));
    expect(await run(w, answer(w.manifest, signedBoth(w)), { last: { seq: 3, sha256: outcome.manifest.sha256 } })).toMatchObject({ result: "ok", repeat: true });
  });

  it.each<[string, (values: IntegrityValues) => IntegrityValues, string]>([
    ["an image digest", (v) => ({ ...v, image: { ...v.image, id: `sha256:${H("e")}` } }), "image"],
    ["a key file of authorized_keys", (v) => ({ ...v, accounts: { ...v.accounts, login: [{ account: "root", uid: 0, gid: 0, shell: "/bin/bash", principals: [], key_files: [{ path: "/root/.ssh/authorized_keys", owner: "root", mode: "0600", keys: [`SHA256:${"B".repeat(43)}`] }] }] } }), "accounts"],
    ["the docker members", (v) => ({ ...v, docker_group: ["mallory"] }), "docker_group"],
  ])("refuses another value (%s) as values with the field only", async (_name, change, field) => {
    const w = await world();
    const report: IntegrityReport = { v: 1, at: AT, values: change(REPORT_VALUES) };
    const outcome = await run(w, answer(w.manifest, signedBoth(w), report));
    expect(outcome).toEqual({ result: "deviation", code: "sealed-manifest-mismatch", reason: "values", fields: [field] });
    expect(JSON.stringify(outcome)).not.toMatch(/mallory|authorized_keys|e{64}/);
  });

  it("refuses a lower seq and the same seq with other bytes before any signature, also when both are signed", async () => {
    const w = await world();
    const first = await run(w, answer(w.manifest, signedBoth(w)));
    if (first.result !== "ok") throw new Error("expected ok");
    const last = { seq: 3, sha256: first.manifest.sha256 };
    const other: SealedManifest = { ...w.manifest, at: "2026-11-15T10:00:30Z" };
    const ctx = context();
    expect(await checkIntegrity({ ctx, fetched: answer(other, signedBoth(w, other)), last, served: w.served, holderKeys: [] })).toEqual({ result: "deviation", code: "sealed-manifest-seq", reason: null, fields: [] });
    const lower: SealedManifest = { ...w.manifest, seq: 2 };
    expect(await checkIntegrity({ ctx, fetched: answer(lower, signedBoth(w, lower)), last, served: w.served, holderKeys: [] })).toMatchObject({ code: "sealed-manifest-seq" });
    expect(ctx.verify).not.toHaveBeenCalled();
  });

  it("finds a fork of a pinned epoch before any signature is checked", async () => {
    const w = await world();
    const forked: SealedManifest = { ...w.manifest, epochs: [{ ...entry(w.acme), sha256: H("0") }, entry(w.beta)] };
    const ctx = context();
    expect(await checkIntegrity({ ctx, fetched: answer(forked, signedBoth(w, forked)), last: null, served: w.served, holderKeys: [] })).toEqual({ result: "deviation", code: "sealed-manifest-mismatch", reason: "epoch", fields: [] });
    expect(ctx.verify).not.toHaveBeenCalled();
  });

  describe("a pinned higher epoch (behind, b1, R14)", () => {
    const behind = async (signers: (w: World) => StrictRecipientSet["signers"]): Promise<World> => {
      const w = await world();
      const second = pin({ ...strictSet(w.a, 2), signers: signers(w) });
      return { ...w, served: [{ scope: "acme", strict: [w.acme, second], standard: [] }, { scope: "beta", strict: [w.beta], standard: [] }] };
    };

    it("answers wait for a valid signature by a signer still named, and writes nothing", async () => {
      const w = await behind((x) => x.acme.set.signers);
      expect(await run(w, answer(w.manifest, signedBoth(w)))).toEqual({ result: "wait", scopes: ["acme"] });
    });

    it("answers wait without a stop for a signer removed since, or no signature", async () => {
      const w = await behind((x) => [{ key: sshKey("ecdsa").publicKey, role: "online" }, { key: x.a.recovery.publicKey, role: "recovery" }]);
      expect(await run(w, answer(w.manifest, signedBoth(w)))).toEqual({ result: "wait", scopes: ["acme"] });
      expect(await run(w, answer(w.manifest, [sign(w.b.recovery, w.manifest, "beta")]))).toEqual({ result: "wait", scopes: ["acme"] });
    });

    it("stops for a signature invalid against the epoch the manifest names", async () => {
      const w = await behind((x) => x.acme.set.signers);
      const wrong = [sign(sshKey("ed25519"), w.manifest, "acme"), sign(w.b.recovery, w.manifest, "beta")];
      expect(await run(w, answer(w.manifest, wrong))).toEqual({ result: "deviation", code: "sealed-manifest-scope-signature", reason: "sealed-not-a-signer", fields: [] });
    });
  });

  it("answers wait for an ahead scope without checking its signature, for a scope not named and for a holder that serves none", async () => {
    const w = await world();
    const ahead: SealedManifest = { ...w.manifest, seq: 9, epochs: [{ ...entry(w.acme), epoch: 2, sha256: H("1") }, entry(w.beta)] };
    const ctx = context();
    expect(await checkIntegrity({ ctx, fetched: answer(ahead, [sign(w.b.recovery, ahead, "beta")]), last: null, served: w.served, holderKeys: [] })).toEqual({ result: "wait", scopes: ["acme"] });
    expect(ctx.verify).toHaveBeenCalledTimes(1);
    const onlyBeta: SealedManifest = { ...w.manifest, epochs: [entry(w.beta)] };
    expect(await run(w, answer(onlyBeta, [sign(w.b.recovery, onlyBeta, "beta")]))).toEqual({ result: "wait", scopes: ["acme"] });
    const other = pin({ ...strictSet(w.a, 1), scope: "gamma" });
    const none: SealedManifest = { ...w.manifest, epochs: [entry(other)] };
    expect(await run(w, answer(none, [sign(w.a.online, none, "gamma")]))).toEqual({ result: "wait", scopes: ["acme", "beta"] });
    expect(await run(w, answer(null, []), { served: [] })).toEqual({ result: "wait", scopes: [] });
  });

  it("refuses an unsigned manifest, a wrongly signed one and one signed for only one served scope", async () => {
    const w = await world();
    expect(await run(w, answer(w.manifest, []))).toEqual({ result: "deviation", code: "sealed-manifest-scope-signature", reason: "missing", fields: [] });
    const byHolder = [sign(w.a.interactiveKey, w.manifest, "acme"), sign(w.b.recovery, w.manifest, "beta")];
    expect(await run(w, answer(w.manifest, byHolder))).toMatchObject({ code: "sealed-manifest-scope-signature", reason: "sealed-not-a-signer" });
    expect(await run(w, answer(w.manifest, [sign(w.a.online, w.manifest, "acme")]))).toMatchObject({ code: "sealed-manifest-scope-signature", reason: "missing" });
  });

  it.each<[string, IntegrityFetch, unknown]>([
    ["a 500", { kind: "answer", status: 500, body: { error: "internal" } }, { code: "sealed-manifest-mismatch", reason: "answer" }],
    ["a 404", { kind: "answer", status: 404, body: null }, { code: "sealed-manifest-mismatch", reason: "answer" }],
    ["a 200 of another form", { kind: "answer", status: 200, body: { instance: "inst-a", report: null } }, { code: "sealed-manifest-mismatch", reason: "answer" }],
    ["a 200 of another instance", { kind: "answer", status: 200, body: { instance: "inst-b", report: null, manifest: null } }, { code: "sealed-manifest-mismatch", reason: "answer" }],
    ["a 503 with an unknown reason", { kind: "answer", status: 503, body: { error: "sealed-manifest-report-missing", reason: "elsewhere" } }, { code: "sealed-manifest-mismatch", reason: "answer" }],
    ["a missing report", { kind: "answer", status: 503, body: { error: "sealed-manifest-report-missing", reason: "absent" } }, { code: "sealed-manifest-report-missing", reason: "absent" }],
  ])("refuses %s (S4)", async (_name, fetched, expected) => {
    expect(await run(await world(), fetched)).toMatchObject({ result: "deviation", ...(expected as object) });
  });

  it("is quiet only for a transport error", async () => {
    expect(await run(await world(), { kind: "transport" })).toEqual({ result: "failed" });
  });

  it("refuses no manifest, no report, a manifest of another instance and a stale or early report", async () => {
    const w = await world();
    expect(await run(w, answer(null, []))).toMatchObject({ code: "sealed-manifest-scope-signature", reason: "none" });
    expect(await run(w, answer(w.manifest, signedBoth(w), null))).toMatchObject({ code: "sealed-manifest-mismatch", reason: "answer" });
    const foreign: SealedManifest = { ...w.manifest, instance: "inst-b" };
    expect(await run(w, answer(foreign, signedBoth(w, foreign)))).toMatchObject({ code: "sealed-manifest-mismatch", reason: "instance" });
    const old: IntegrityReport = { v: 1, at: "2026-11-15T09:15:59Z", values: REPORT_VALUES };
    expect(await run(w, answer(w.manifest, signedBoth(w), old))).toMatchObject({ code: "sealed-manifest-report-missing", reason: "stale" });
    const early: IntegrityReport = { v: 1, at: "2026-11-15T10:06:01Z", values: REPORT_VALUES };
    expect(await run(w, answer(w.manifest, signedBoth(w), early))).toMatchObject({ code: "sealed-manifest-report-missing", reason: "stale" });
  });
});
