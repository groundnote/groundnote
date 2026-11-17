import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { signingKeyPort, startDirect, type DirectListener } from "../../src/holder/direct.js";
import { applyChains, type ChannelEpoch } from "../../src/holder/pins.js";
import { HeldRevocations, signedSha256, verifyBySshKeygen } from "../../src/holder/revocations.js";
import { openState, type OpenedState } from "../../src/holder/state.js";
import { resetState, resume, type ResumeInput } from "../../src/holder/stop.js";
import { canonicalJson, epochSha256 } from "../../src/sealed/chain.js";
import type { Recipient, RecipientSet, StandardRecipientSet, StrictRecipientSet } from "../../src/sealed/statements.js";
import { KEYGEN, recipientEntry, signStatement, sshKey, tagRecipient, x25519Recipient, type SshTestKey } from "../helpers/sealed-keys.js";
import { run, URL_BASE } from "./support/cli-harness.js";

// The round trip of the direct path (architecture.md §16.14 4h, B2, U1, V6): two real holder listeners of
// `src/holder/direct.ts` on loopback, each with its own `state_dir` and real `ssh-keygen`, against the real signer CLI
// (`sealed op revoke`, `sealed revocations status|resend`) whose `direct.json` points at them; only the host is a double.
// The interactive holder stands in for its local socket of PR 6, so `status` can be clean. Keys and ids are invented.

const AT = "2026-11-10T10:00:00Z";
const UID = process.getuid?.() ?? -1;
const HOST = { machine: "machine-a", boot: "boot-now", local: "a".repeat(64) };

type HolderEntry = Extract<Recipient, { kind: "interactive" | "always-on" }>;

interface Node {
  entry: HolderEntry;
  key: SshTestKey;
  dir: string;
  home: string;
  url: string;
  live: { state: OpenedState; listener: DirectListener } | null;
  errors: string[];
}

interface Signer {
  home: string;
  pins: string;
  dir: string;
}

let online: SshTestKey;
let recovery: SshTestKey;
let recoveryHolder: Extract<Recipient, { kind: "recovery" }>;
let interactiveKey: SshTestKey;
let alwaysOnKey: SshTestKey;
let interactive: Extract<Recipient, { kind: "interactive" }>;
let alwaysOn: Extract<Recipient, { kind: "always-on" }>;

beforeAll(async () => {
  online = sshKey("ecdsa");
  recovery = sshKey("ed25519");
  recoveryHolder = recipientEntry("recovery", await x25519Recipient());
  interactiveKey = sshKey("ed25519");
  alwaysOnKey = sshKey("ed25519");
  interactive = recipientEntry("interactive", tagRecipient(), interactiveKey.publicKey);
  alwaysOn = recipientEntry("always-on", tagRecipient(), alwaysOnKey.publicKey);
});

function strictSet(): StrictRecipientSet {
  return { v: 1, instance: "inst-a", scope: "acme", tier: "strict", epoch: 1, created_at: AT, recipients: [interactive, recoveryHolder], signers: [{ key: online.publicKey, role: "online" }, { key: recovery.publicKey, role: "recovery" }], kind_floors: {} };
}

function standardSet(): StandardRecipientSet {
  return { v: 1, instance: "inst-a", scope: "acme", tier: "standard", epoch: 1, strict_epoch: 1, created_at: AT, recipients: [interactive, alwaysOn, recoveryHolder] };
}

let root = "";
let nodes: Node[] = [];

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "gn-direct-roundtrip-"));
  nodes = [];
});

afterEach(async () => {
  for (const node of nodes) await down(node);
  rmSync(root, { recursive: true, force: true });
});

function stateInput(node: Node): ResumeInput {
  return { dir: node.dir, instance: "inst-a", holder: node.entry.holder, now: new Date(), uid: UID, host: HOST, keygen: () => KEYGEN };
}

/** A holder state with the strict epoch of `acme` pinned through first use, as `keyholder run` leaves it. */
async function holderNode(name: string, entry: HolderEntry, key: SshTestKey): Promise<Node> {
  const home = join(root, `${name}-home`);
  mkdirSync(home, { mode: 0o700 });
  const node: Node = { entry, key, dir: join(root, `${name}-state`), home, url: "", live: null, errors: [] };
  const state = openState(stateInput(node));
  const set = strictSet();
  const signed = signStatement(online, "groundnote-sealed-set", set);
  const epoch: ChannelEpoch = { tier: set.tier, epoch: set.epoch, statement: Buffer.from(signed.bytes).toString("utf8"), signature: signed.signature, received_at: "2026-11-10T10:01:00Z", voided_by: null, confirmations: [] };
  await applyChains({ ctx: { keygen: KEYGEN, instance: "inst-a" }, holder: entry.holder, state, answer: { scopes: [{ scope: "acme", epochs: [epoch] }] }, firstUse: { scope: "acme", compare: () => undefined } });
  expect(state.servedScopes()).toEqual(["acme"]);
  state.release();
  nodes.push(node);
  return node;
}

/** Opens the state and binds the real listener as `run` does, with the real `ssh-keygen` for verify and sign. */
async function up(node: Node): Promise<void> {
  const state = openState(stateInput(node));
  const sign = signingKeyPort({ keygen: KEYGEN, signingKey: node.key.path, signEnv: { HOME: node.home } });
  const log = {
    info: () => undefined,
    error: (code: string) => {
      node.errors.push(code);
    },
  };
  const listener = await startDirect({ instance: "inst-a", holder: node.entry.holder, keygen: KEYGEN, state, held: new HeldRevocations(state), now: () => new Date(), log, verify: verifyBySshKeygen, sign }, { host: "127.0.0.1", port: 0 });
  node.live = { state, listener };
  node.url = `http://127.0.0.1:${String(listener.port)}`;
}

/** Closes the listener and gives the lock back; the address stays in `direct.json`, so the holder is unreachable. */
async function down(node: Node): Promise<void> {
  if (node.live === null) return;
  await node.live.listener.close();
  await node.live.state.writer.run(() => undefined);
  node.live.state.release();
  node.live = null;
}

function stateId(node: Node): string {
  if (node.live === null) throw new Error("holder is down");
  return node.live.state.current().state_id;
}

/** `keyholder reset-state` while the holder is down, then up again on a new port. */
async function resetAndUp(s: Signer, node: Node): Promise<string> {
  await down(node);
  const reset = await resetState(stateInput(node));
  await up(node);
  addresses(s);
  expect(stateId(node)).toBe(reset.state_id);
  return reset.state_id;
}

function addresses(s: Signer): void {
  writeFileSync(join(s.home, ".config", "groundnote", "sealed-signer", "inst-a", "direct.json"), JSON.stringify({ v: 1, holders: nodes.map((n) => ({ holder: n.entry.holder, url: n.url })) }), { mode: 0o600 });
}

/** The signer tool's state and a pin store with the strict and the standard epoch, as `sealed chain pin` leaves them. */
function signer(): Signer {
  const home = join(root, "signer-home");
  const dir = join(home, ".config", "groundnote", "sealed-signer", "inst-a", "acme");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const s = { home, pins: join(root, "pins"), dir };
  const pinDir = join(s.pins, "inst-a", "acme");
  mkdirSync(pinDir, { recursive: true, mode: 0o700 });
  for (const set of [strictSet(), standardSet()] as RecipientSet[]) writeFileSync(join(pinDir, `${set.tier}.jsonl`), `${JSON.stringify({ tier: set.tier, epoch: set.epoch, sha256: epochSha256(canonicalJson(set)), set })}\n`, { mode: 0o600 });
  addresses(s);
  return s;
}

async function bench(): Promise<{ s: Signer; i: Node; a: Node }> {
  const i = await holderNode("interactive", interactive, interactiveKey);
  const a = await holderNode("always-on", alwaysOn, alwaysOnKey);
  await up(i);
  await up(a);
  return { s: signer(), i, a };
}

const scoped = (s: Signer): string[] => ["--scope", "acme", "--instance", "inst-a", "--pin-dir", s.pins];

/** The host's revoke route answers 201; every holder address goes to the real loopback listener. */
const host: typeof fetch = (input, init) => {
  const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
  if (url.origin === new URL(URL_BASE).origin) return Promise.resolve(Response.json({ op: "op-000000000001" }, { status: 201 }));
  return globalThis.fetch(input, init);
};

function revoke(s: Signer, op: string) {
  return run(["sealed", "op", "revoke", op, ...scoped(s), "--key", online.path, "--json"], { fetch: host, home: s.home });
}

interface Report {
  receipts_missing: string[];
  holders: { holder: string; state_id: string | null; probe: string; missing: string[]; list_receipted: boolean }[];
}

async function status(s: Signer): Promise<{ code: number; err: string; report: Report }> {
  const r = await run(["sealed", "revocations", "status", ...scoped(s), "--json"], { env: {}, fetch: globalThis.fetch, home: s.home });
  return { code: r.code, err: r.err, report: JSON.parse(r.out) as Report };
}

function resend(s: Signer, node: Node) {
  return run(["sealed", "revocations", "resend", "--holder", node.entry.holder, ...scoped(s), "--key", online.path, "--json"], { env: {}, fetch: globalThis.fetch, home: s.home });
}

/** The SHA-256 of every revocation the signer tool kept. */
function signed(s: Signer): string[] {
  return readFileSync(join(s.dir, "revocations.jsonl"), "utf8").trim().split("\n").map((line) => signedSha256((JSON.parse(line) as { statement: string }).statement));
}

/** The SHA-256 of every revocation the holder holds in its `revocations.jsonl`. */
function held(node: Node): string[] {
  return readFileSync(join(node.dir, "revocations.jsonl"), "utf8").split("\n").filter((line) => line !== "").map((line) => signedSha256((JSON.parse(line) as { statement: string }).statement));
}

function kept(s: Signer): { for: string; holder: string; state_id: string }[] {
  const path = join(s.dir, "receipts.jsonl");
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8").trim().split("\n").map((line) => {
    const entry = JSON.parse(line) as { for: string; statement: string };
    const receipt = JSON.parse(entry.statement) as { holder: string; state_id: string };
    return { for: entry.for, holder: receipt.holder, state_id: receipt.state_id };
  });
}

const byHolder = <T extends { holder: string }>(list: T[]): T[] => [...list].sort((x, y) => (x.holder < y.holder ? -1 : 1));

async function resumeRefused(node: Node): Promise<void> {
  await down(node);
  await expect(resume(stateInput(node))).rejects.toMatchObject({ code: "sealed-holder-fresh-unlisted" });
}

describe("the direct path, holder listener against the signer CLI", () => {
  it("1. revoke: both holders hold it, the receipts are kept for their states, status is clean", async () => {
    const { s, i, a } = await bench();
    const r = await revoke(s, "op-000000000001");
    expect([r.code, (JSON.parse(r.out) as { receipts_missing: string[] }).receipts_missing]).toEqual([0, []]);
    expect(r.err).toContain(`receipted over the direct path by ${byHolder([i.entry, a.entry]).map((e) => e.holder).join(", ")}`);
    expect(r.err).not.toContain("WARNING");
    const [hash] = signed(s);
    expect(held(a)).toEqual([hash]);
    expect(held(i)).toEqual([hash]);
    expect(kept(s)).toEqual(expect.arrayContaining([{ for: "revoke", holder: a.entry.holder, state_id: stateId(a) }, { for: "revoke", holder: i.entry.holder, state_id: stateId(i) }]));
    expect(kept(s)).toHaveLength(2);
    const st = await status(s);
    expect([st.code, st.report.receipts_missing, st.report.holders.map((h) => [h.holder, h.probe, h.missing.length])]).toEqual([0, [], byHolder([i, a].map((n) => ({ holder: n.entry.holder }))).map((h) => [h.holder, "ok", 0])]);
    expect([...i.errors, ...a.errors]).toEqual([]);
  });

  it("2. the always-on holder unreachable: revoke warns with it and the holder stop, status exits 1 naming it", async () => {
    const { s, i, a } = await bench();
    await down(a);
    const r = await revoke(s, "op-000000000002");
    expect([r.code, (JSON.parse(r.out) as { receipts_missing: string[] }).receipts_missing]).toEqual([0, [a.entry.holder]]);
    expect(r.err).toContain(`receipted over the direct path by ${i.entry.holder}\n`);
    expect(r.err).toContain(`WARNING sealed-revoke-unreceipted: no valid receipt for its current state from ${a.entry.holder} (unreachable)`);
    expect(r.err).toContain("groundnote keyholder stop");
    expect(held(a)).toEqual([]);
    const st = await status(s);
    expect([st.code, st.report.receipts_missing]).toEqual([1, [a.entry.holder]]);
    expect(st.report.holders.find((h) => h.holder === a.entry.holder)).toEqual({ holder: a.entry.holder, state_id: null, probe: "unreachable", missing: signed(s), list_receipted: false });
    expect(st.err).toContain(`${a.entry.holder} (unreachable)`);
    expect(st.err).toContain("groundnote keyholder stop");

    await up(a);
    addresses(s);
    const back = await status(s);
    expect([back.code, back.report.holders.find((h) => h.holder === a.entry.holder)?.probe]).toEqual([1, "ok"]);
    expect((await resend(s, a)).code).toBe(0);
    expect(held(a)).toEqual(signed(s));
    expect((await status(s)).code).toBe(0);
  });

  it("3. reset-state: status names the holder missing for every revocation; resume refuses until the resend's list is held", async () => {
    const { s, i, a } = await bench();
    expect((await revoke(s, "op-000000000003")).code).toBe(0);
    expect((await revoke(s, "op-000000000004")).code).toBe(0);
    const before = stateId(a);
    expect((await status(s)).code).toBe(0);

    const fresh = await resetAndUp(s, a);
    expect(fresh).not.toBe(before);
    const st = await status(s);
    expect([st.code, st.report.receipts_missing]).toEqual([1, [a.entry.holder]]);
    expect(st.report.holders.find((h) => h.holder === a.entry.holder)).toEqual({ holder: a.entry.holder, state_id: fresh, probe: "ok", missing: signed(s), list_receipted: false });
    expect(st.report.holders.find((h) => h.holder === i.entry.holder)).toMatchObject({ probe: "ok", missing: [] });
    expect(st.err).toContain(`${a.entry.holder} (no-receipt)`);

    await resumeRefused(a);
    await up(a);
    addresses(s);
    const sent = await resend(s, a);
    expect([sent.code, JSON.parse(sent.out)]).toEqual([0, expect.objectContaining({ holder: a.entry.holder, state_id: fresh, revocations: 2 })]);
    expect(existsSync(join(a.dir, "lists", `${fresh}.acme.json`))).toBe(true);
    const after = await status(s);
    expect([after.code, after.report.receipts_missing, after.report.holders.find((h) => h.holder === a.entry.holder)?.list_receipted]).toEqual([0, [], true]);

    await down(a);
    expect(await resume(stateInput(a))).toMatchObject({ fresh_lifted: true });
    await up(a);
    expect(a.live?.state.current()).toMatchObject({ state_id: fresh, fresh: false });
    expect([...i.errors, ...a.errors]).toEqual([]);
  });

  it("4. a resend that is not delivered leaves resume refusing; an old list for another state_id lifts nothing", async () => {
    const { s, a } = await bench();
    expect((await revoke(s, "op-000000000005")).code).toBe(0);
    await down(a);
    await resetState(stateInput(a));
    const lost = await resend(s, a);
    expect(lost.code).toBe(1);
    expect(lost.err).toMatch(/^sealed-revoke-unreceipted: .*\(unreachable\)/m);
    await resumeRefused(a);

    await up(a);
    addresses(s);
    const listed = stateId(a);
    expect((await resend(s, a)).code).toBe(0);
    expect(existsSync(join(a.dir, "lists", `${listed}.acme.json`))).toBe(true);
    const next = await resetAndUp(s, a);
    expect(next).not.toBe(listed);
    const st = await status(s);
    expect([st.code, st.report.holders.find((h) => h.holder === a.entry.holder)?.list_receipted]).toEqual([1, false]);
    await resumeRefused(a);
  });
});
