import { join } from "node:path";
import { expect } from "vitest";
import { signingKeyPort, startDirect, type DirectListener, type SignPort } from "../../src/holder/direct.js";
import { applyChains, type ChannelEpoch } from "../../src/holder/pins.js";
import { HeldRevocations, verifyBySshKeygen, type VerifyPort } from "../../src/holder/revocations.js";
import { openState, type OpenedState, type SignedLine } from "../../src/holder/state.js";
import type { ResumeInput } from "../../src/holder/stop.js";
import { DIRECT_PATHS, type DirectKind } from "../../src/sealed/direct.js";
import type { RecipientSet } from "../../src/sealed/statements.js";
import { KEYGEN, signStatement, sshKey, type SshTestKey } from "../helpers/sealed-keys.js";
import { tempDir } from "../support/db.js";
import { chainKeys, strictSet, type ChainKeys } from "../support/sealed-chain.js";

// The direct path and the holder's revocations (architecture.md §16.14 4h): a holder state with scopes `acme` (signers of
// `keys`) and `beta` (signers of `other`) pinned, a listener on 127.0.0.1 with counted spawn doubles. Keys are made by
// ssh-keygen in a tmpdir; every value is invented.

export const NOW = new Date("2026-11-17T10:00:00.000Z");
export const AT = "2026-11-17T09:59:00.000Z";
const UID = process.getuid?.() ?? -1;
const HOST = { machine: "machine-a", boot: "boot-now", local: "a".repeat(64) };

export interface Bench {
  keys: ChainKeys;
  other: ChainKeys;
  holder: string;
  /** The holder's `signing_key`, which signs receipts and states. */
  signing: SshTestKey;
  dir: string;
}

export function epochOf(set: RecipientSet, signer: SshTestKey): ChannelEpoch {
  const signed = signStatement(signer, "groundnote-sealed-set", set);
  return { tier: set.tier, epoch: set.epoch, statement: Buffer.from(signed.bytes).toString("utf8"), signature: signed.signature, received_at: "2026-11-10T10:01:00Z", voided_by: null, confirmations: [] };
}

export function stateInput(bench: Pick<Bench, "dir" | "holder">, now = NOW): ResumeInput {
  return { dir: bench.dir, instance: "inst-a", holder: bench.holder, now, uid: UID, host: HOST, keygen: () => KEYGEN };
}

/** A released state with `acme` and `beta` bootstrapped through first use. */
export async function bench(): Promise<Bench> {
  const keys = await chainKeys();
  const other = await chainKeys();
  const holder = keys.alwaysOn.kind === "always-on" ? keys.alwaysOn.holder : "";
  const dir = join(tempDir("holder-direct-"), "state");
  const state = openState(stateInput({ dir, holder }));
  const ctx = { keygen: KEYGEN, instance: "inst-a" };
  const agree = (): void => undefined;
  await applyChains({ ctx, holder, state, answer: { scopes: [{ scope: "acme", epochs: [epochOf(strictSet(keys, 1), keys.online)] }] }, firstUse: { scope: "acme", compare: agree } });
  await applyChains({ ctx, holder, state, answer: { scopes: [{ scope: "beta", epochs: [epochOf({ ...strictSet(other, 1), scope: "beta" }, other.online)] }] }, firstUse: { scope: "beta", compare: agree } });
  expect(state.servedScopes()).toEqual(["acme", "beta"]);
  state.release();
  return { keys, other, holder, signing: sshKey(), dir };
}

export interface Counted {
  verify: VerifyPort;
  sign: SignPort;
  count: { verify: number; sign: number };
  /** Holds every verification until `open` is called: the places stay taken (U6). */
  stall(): { open: () => void };
  /** While true, every verification ends as an `ssh-keygen` killed at its time limit, without a verdict. */
  timeouts: { on: boolean };
}

/** The real `ssh-keygen` behind doubles that count each spawn. */
export function counted(signing: SshTestKey): Counted {
  const count = { verify: 0, sign: 0 };
  const real = signingKeyPort({ keygen: KEYGEN, signingKey: signing.path, signEnv: { HOME: tempDir("holder-direct-home-") } });
  let gate: Promise<void> = Promise.resolve();
  const timeouts = { on: false };
  return {
    count,
    timeouts,
    verify: async (...args) => {
      count.verify += 1;
      await gate;
      return timeouts.on ? "timeout" : verifyBySshKeygen(...args);
    },
    sign: (namespace, bytes) => {
      count.sign += 1;
      return real(namespace, bytes);
    },
    stall: () => {
      let open = (): void => undefined;
      gate = new Promise((done) => {
        open = done;
      });
      return {
        open: () => {
          open();
        },
      };
    },
  };
}

export interface Running {
  state: OpenedState;
  held: HeldRevocations;
  listener: DirectListener;
  post(kind: DirectKind, body: unknown): Promise<{ status: number; body: unknown }>;
  stop(): Promise<void>;
}

/** Opens the state as `run` does and binds the listener to 127.0.0.1 on a free port. */
export async function running(b: Bench, ports: Pick<Counted, "verify" | "sign">): Promise<Running> {
  const state = openState(stateInput(b));
  const held = new HeldRevocations(state);
  const listener = await startDirect({ instance: "inst-a", holder: b.holder, keygen: KEYGEN, state, held, now: () => NOW, log: { info: () => undefined, error: () => undefined }, ...ports }, { host: "127.0.0.1", port: 0 });
  return {
    state,
    held,
    listener,
    post: async (kind, body) => {
      const res = await fetch(`http://127.0.0.1:${String(listener.port)}${DIRECT_PATHS[kind]}`, { method: "POST", headers: { "content-type": "application/json" }, body: typeof body === "string" ? body : JSON.stringify(body) });
      const text = await res.text();
      return { status: res.status, body: text === "" ? null : (JSON.parse(text) as unknown) };
    },
    stop: async () => {
      await listener.close();
      await state.writer.run(() => undefined);
      state.release();
    },
  };
}

export function signed(signer: SshTestKey, namespace: string, statement: Record<string, unknown>): SignedLine {
  const out = signStatement(signer, namespace, statement);
  return { statement: Buffer.from(out.bytes).toString("utf8"), signature: out.signature };
}

let opSeq = 0;
/** A `revoke-op` of scope `acme` by its online signer unless `over` says otherwise; each call a new operation. */
export function revocation(signer: SshTestKey, over: Record<string, unknown> = {}): SignedLine {
  opSeq += 1;
  return signed(signer, "groundnote-sealed-revoke", { v: 1, instance: "inst-a", scope: "acme", action: "revoke-op", target: `op-${String(opSeq).padStart(12, "0")}`, at: AT, ...over });
}

export function revocationList(signer: SshTestKey, fields: { holder: string; state_id: string; revoke_sha256: string[]; scope?: string }): SignedLine {
  return signed(signer, "groundnote-sealed-revocation-list", { v: 1, instance: "inst-a", scope: fields.scope ?? "acme", holder: fields.holder, state_id: fields.state_id, revoke_sha256: [...fields.revoke_sha256].sort(), at: AT });
}
