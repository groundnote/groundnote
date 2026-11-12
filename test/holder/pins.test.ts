import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { HolderError } from "../../src/holder/config.js";
import { applyChains, type ChainsAnswer, type ChannelEpoch } from "../../src/holder/pins.js";
import { openState, type OpenedState } from "../../src/holder/state.js";
import { resume } from "../../src/holder/stop.js";
import { canonicalJson, epochSha256 } from "../../src/sealed/chain.js";
import type { RecipientSet } from "../../src/sealed/statements.js";
import { KEYGEN, signStatement, type SshTestKey } from "../helpers/sealed-keys.js";
import { tempDir } from "../support/db.js";
import { chainKeys, standardSet, strictSet, type ChainKeys } from "../support/sealed-chain.js";

// Pins on the always-on holder (architecture.md §16.5, §16.14 4d-2, P4). ed25519 and ECDSA test keys and X25519 test
// identities from tmpdirs; every value is invented.

const NOW = new Date("2026-11-12T10:00:00.000Z");
const UID = process.getuid?.() ?? -1;
const CTX = { keygen: KEYGEN, instance: "inst-a" };
let keys: ChainKeys;
let holder: string;

beforeAll(async () => {
  keys = await chainKeys();
  holder = keys.alwaysOn.kind === "always-on" ? keys.alwaysOn.holder : "";
});

function open(): OpenedState {
  return openState({ dir: join(tempDir("holder-pins-"), "state"), instance: "inst-a", now: NOW, uid: UID });
}

function epochOf(set: RecipientSet, signer: SshTestKey, confirmed = false): ChannelEpoch {
  const signed = signStatement(signer, "groundnote-sealed-set", set);
  const confirmations = [];
  if (confirmed) {
    const confirm = { v: 1, instance: "inst-a", scope: set.scope, tier: set.tier, epoch: set.epoch, set_sha256: epochSha256(canonicalJson(set)), holder: keys.interactive.holder, at: "2026-11-10T10:00:00Z" };
    const pin = signStatement(keys.interactiveKey, "groundnote-sealed-pin", confirm);
    confirmations.push({ holder: keys.interactive.holder, statement: Buffer.from(pin.bytes).toString("utf8"), signature: pin.signature, received_at: "2026-11-10T10:01:00Z" });
  }
  return { tier: set.tier, epoch: set.epoch, statement: Buffer.from(signed.bytes).toString("utf8"), signature: signed.signature, received_at: "2026-11-10T10:01:00Z", voided_by: null, confirmations };
}

function answer(epochs: ChannelEpoch[], scope = "acme"): ChainsAnswer {
  return { scopes: [{ scope, epochs }] };
}

const agree = (): void => undefined;

async function bootstrapped(): Promise<OpenedState> {
  const state = open();
  const report = await applyChains({ ctx: CTX, holder, state, answer: answer([epochOf(strictSet(keys, 1), keys.online)]), firstUse: { scope: "acme", compare: agree } });
  expect(report.pinned).toEqual([{ scope: "acme", tier: "strict", epoch: 1, ground: "first-use-confirmed" }]);
  return state;
}

describe("pins of the always-on holder (P4)", () => {
  it("a bootstrap is pinned only through first use; run alone reports it and pins nothing", async () => {
    const state = open();
    const report = await applyChains({ ctx: CTX, holder, state, answer: answer([epochOf(strictSet(keys, 1), keys.online)]) });
    expect(report).toEqual({ pinned: [], alarms: [], first_use: ["acme"] });
    expect(state.servedScopes()).toEqual([]);
    state.release();
  });

  it("a first use whose comparison fails pins nothing", async () => {
    const state = open();
    const refuse = (): void => {
      throw new HolderError("sealed-first-use-mismatch", "invented mismatch");
    };
    await expect(applyChains({ ctx: CTX, holder, state, answer: answer([epochOf(strictSet(keys, 1), keys.online)]), firstUse: { scope: "acme", compare: refuse } })).rejects.toThrow("sealed-first-use-mismatch");
    expect(state.servedScopes()).toEqual([]);
    state.release();
  });

  it("an online signer's epoch is pinned only with an interactive holder's confirmation", async () => {
    const state = await bootstrapped();
    const waiting = await applyChains({ ctx: CTX, holder, state, answer: answer([epochOf(strictSet(keys, 1), keys.online), epochOf(standardSet(keys, 1, 1), keys.online)]) });
    expect(waiting.pinned).toEqual([]);
    expect(state.pinStore("acme").pinned().standard).toBeUndefined();
    const confirmed = await applyChains({ ctx: CTX, holder, state, answer: answer([epochOf(strictSet(keys, 1), keys.online), epochOf(standardSet(keys, 1, 1), keys.online, true)]) });
    expect(confirmed.pinned).toEqual([{ scope: "acme", tier: "standard", epoch: 1, ground: "holder-confirmed" }]);
    state.release();
  });

  it("a recovery signer's epoch is pinned at once", async () => {
    const state = await bootstrapped();
    const report = await applyChains({ ctx: CTX, holder, state, answer: answer([epochOf(strictSet(keys, 1), keys.online), epochOf(strictSet(keys, 2), keys.recovery)]) });
    expect(report.pinned).toEqual([{ scope: "acme", tier: "strict", epoch: 2, ground: "recovery-signer" }]);
    state.release();
  });

  it("a fork raises sealed-chain-fork and keeps the pin", async () => {
    const state = await bootstrapped();
    const before = state.pinStore("acme").pinned().strict?.sha256;
    const forked = epochOf({ ...strictSet(keys, 1), created_at: "2026-11-11T10:00:00Z" }, keys.online);
    const report = await applyChains({ ctx: CTX, holder, state, answer: answer([forked]) });
    expect(report.alarms).toEqual([{ code: "sealed-chain-fork", scope: "acme", tier: "strict", epoch: 1 }]);
    expect(state.pinStore("acme").pinned().strict?.sha256).toBe(before);
    state.release();
  });

  it("scope binding: an epoch of acme served as another scope is refused", async () => {
    const state = open();
    const report = await applyChains({ ctx: CTX, holder, state, answer: answer([epochOf(strictSet(keys, 1), keys.online)], "other"), firstUse: { scope: "other", compare: agree } });
    expect(report.alarms).toEqual([{ code: "sealed-wrong-scope", scope: "other", tier: "strict", epoch: 1 }]);
    expect(state.servedScopes()).toEqual([]);
    state.release();
  });

  it("out of a fresh state with a served scope, resume refuses with sealed-holder-fresh-unlisted (lists arrive with 4h)", async () => {
    const state = await bootstrapped();
    state.release();
    await expect(resume({ dir: state.dir, instance: "inst-a", now: NOW, uid: UID })).rejects.toThrow("sealed-holder-fresh-unlisted");
    const again = openState({ dir: state.dir, instance: "inst-a", now: NOW, uid: UID });
    expect(again.current().fresh).toBe(true);
    expect(again.servedScopes()).toEqual(["acme"]);
    again.release();
  });
});
