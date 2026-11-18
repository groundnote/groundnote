import { beforeAll, describe, expect, it } from "vitest";
import { checkChain, datedHash, linkedHashes, VerifiedMaps, type ServedMap } from "../../src/holder/maps.js";
import { canonicalJson, epochSha256 } from "../../src/sealed/chain.js";
import { RESEAL_MAP } from "../../src/sealed/channel.js";
import type { PinStore } from "../../src/sealed/pin-store.js";
import type { StandardRecipientSet } from "../../src/sealed/statements.js";
import { KEYGEN, recipientEntry, signStatement, sshKey, tagRecipient, type SshTestKey } from "../helpers/sealed-keys.js";
import { chainKeys, standardSet, type ChainKeys } from "../support/sealed-chain.js";

// The chain of re-seal maps the holder is served (architecture.md §16.6 Q13, §16.19 4j-2): invented hashes, holders and
// keys made by ssh-keygen in a tmpdir; nothing is decrypted here.

const VERSION = { instance: "inst-a", scope: "acme", sid: "s0001", n: 1 };
const H1 = "1".repeat(64);
const H2 = "2".repeat(64);
const H3 = "3".repeat(64);
const MISSING_KEYGEN = "/nonexistent/ssh-keygen";

let keys: ChainKeys;
let signing: SshTestKey;
let auth: SshTestKey;
let holder: string;
let store: Pick<PinStore, "history">;

beforeAll(async () => {
  const base = await chainKeys();
  signing = sshKey("ed25519");
  auth = sshKey("ed25519");
  keys = { ...base, alwaysOn: recipientEntry("always-on", tagRecipient(), signing.publicKey) };
  holder = keys.alwaysOn.holder;
  const set: StandardRecipientSet = standardSet(keys, 1, 1);
  store = { history: (tier) => (tier === "standard" ? [{ set, sha256: epochSha256(canonicalJson(set)) }] : []) };
});

function map(old: string, next: string, over: Record<string, unknown> = {}, signer: SshTestKey = signing): ServedMap {
  const statement = { v: 1, instance: "inst-a", scope: "acme", holder, run: "rs-abcdef123456", sid: "s0001", n: 1, old_sha256: old, new_sha256: next, at: "2026-11-12T10:00:00.000Z", ...over };
  const signed = signStatement(signer, RESEAL_MAP, statement);
  return { statement: Buffer.from(signed.bytes).toString("utf8"), signature: signed.signature };
}

const check = (served: string, maps: readonly ServedMap[], keygen = KEYGEN, verified?: VerifiedMaps): ReturnType<typeof checkChain> =>
  checkChain({ keygen, store, version: VERSION, served, maps, ...(verified === undefined ? {} : { verified }) });

describe("the chain of maps (16.19 4j-2)", () => {
  it("no map links only the served hash; maps link generation 1 to the served hash in order", async () => {
    expect(await check(H1, [])).toEqual({ ok: true, hashes: [H1] });
    expect(await check(H3, [map(H1, H2), map(H2, H3)])).toEqual({ ok: true, hashes: [H1, H2, H3] });
  });

  it("a gap, a chain ending before the served hash and a map of another version, scope or instance are refused before any process", async () => {
    const cases: ServedMap[][] = [
      [map(H1, H2), map(H1, H3)],
      [map(H1, H2)],
      [map(H1, H3, { sid: "s0002" })],
      [map(H1, H3, { n: 2 })],
      [map(H1, H3, { scope: "beta" })],
      [map(H1, H3, { instance: "inst-b" })],
    ];
    // A keygen that cannot start would answer `retry`: each `false` came before any spawn.
    for (const maps of cases) expect(await check(H3, maps, MISSING_KEYGEN), JSON.stringify(maps.map((one) => JSON.parse(one.statement) as unknown))).toEqual({ ok: false });
    expect(linkedHashes(VERSION, H3, [map(H1, H2)])).toBeNull();
  });

  it("a map signed with another key than the always-on holder's signing_key (an auth_key) is refused", async () => {
    expect(await check(H2, [map(H1, H2, {}, auth)])).toEqual({ ok: false });
  });

  it("a map of a holder that is no always-on holder of a pinned standard epoch is refused, also signed with its own key", async () => {
    expect(await check(H2, [map(H1, H2, { holder: keys.interactive.holder }, keys.interactiveKey)], MISSING_KEYGEN)).toEqual({ ok: false });
  });

  it("a verified map is kept, so the same chain again spawns nothing; without the memory it is checked again", async () => {
    const verified = new VerifiedMaps();
    const maps = [map(H1, H2)];
    expect(await check(H2, maps, KEYGEN, verified)).toMatchObject({ ok: true });
    expect(await check(H2, maps, MISSING_KEYGEN, verified)).toEqual({ ok: true, hashes: [H1, H2] });
    expect(await check(H2, maps, MISSING_KEYGEN)).toEqual({ ok: "retry" });
  });

  it("the dates are compared with the hash the statement names only where the chain leads from it", () => {
    const dates = (sha: string): { statement: string } => ({ statement: canonicalJson({ v: 1, instance: "inst-a", scope: "acme", sid: "s0001", n: 1, blob_sha256: sha, strict_epoch: 1, valid_until: "2030-01-31", document_date: null, at: "2026-11-12T10:00:00.000Z" }) });
    expect(datedHash(dates(H1), H2, [H1, H2])).toBe(H1);
    expect(datedHash(dates(H3), H2, [H1, H2])).toBe(H2);
    expect(datedHash(null, H2, [H1, H2])).toBe(H2);
  });
});
