import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { canonicalJson, epochSha256 } from "../../src/sealed/chain.js";
import type { Recipient, RecipientSet, StandardRecipientSet, StrictRecipientSet } from "../../src/sealed/statements.js";
import { recipientEntry, signStatement, sshKey, tagRecipient, x25519Recipient, type SshTestKey } from "../helpers/sealed-keys.js";
import { tempDir } from "../support/db.js";
import { run, URL_BASE } from "./support/cli-harness.js";

// `groundnote sealed revocations status|resend` and the direct part of `sealed op revoke` (architecture.md §16.14 4h)
// against small test holders on loopback that sign with real ssh-keygen keys. Keys, ids and operations are invented.

const SIGNER = "groundnote-sealed-revoke";
const AT = "2026-11-10T10:00:00Z";

let online: SshTestKey;
let recovery: SshTestKey;
let recoveryHolder: Extract<Recipient, { kind: "recovery" }>;

beforeAll(async () => {
  online = sshKey("ecdsa");
  recovery = sshKey("ed25519");
  recoveryHolder = recipientEntry("recovery", await x25519Recipient());
});

const servers: Server[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) await new Promise((done) => server.close(done));
});

const sha256 = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");

/** What a test makes a holder answer instead of the truth; `key: "auth"` signs with its auth key, never its signing_key. */
interface Tamper {
  receipt?: Record<string, unknown>;
  state?: Record<string, unknown>;
  key?: "auth";
  refuse?: { status: number; error: string };
}

interface TestHolder {
  entry: Extract<Recipient, { kind: "interactive" | "always-on" }>;
  signing: SshTestKey;
  auth: SshTestKey;
  url: string;
  state: { id: string };
  got: { path: string; statement: string }[];
  tamper: Tamper;
  server: Server;
}

function answer(h: TestHolder, path: string, body: Record<string, unknown>): { status: number; json: unknown } {
  if (h.tamper.refuse !== undefined) return { status: h.tamper.refuse.status, json: { error: h.tamper.refuse.error } };
  const key = h.tamper.key === "auth" ? h.auth : h.signing;
  const at = new Date().toISOString();
  if (path === "/direct/v1/probe") {
    const state = { v: 1, instance: body.instance, scope: body.scope, holder: h.entry.holder, state_id: h.state.id, nonce: body.nonce, at, ...h.tamper.state };
    const signed = signStatement(key, "groundnote-sealed-holder-state", state);
    return { status: 200, json: { statement: Buffer.from(signed.bytes).toString("utf8"), signature: signed.signature } };
  }
  const statement = String(body.statement);
  h.got.push({ path, statement });
  const parsed = JSON.parse(statement) as { instance: string; scope: string; state_id?: string };
  if (path === "/direct/v1/list" && parsed.state_id !== h.state.id) return { status: 409, json: { error: "sealed-revocation-list-state" } };
  const receipt = { v: 1, instance: parsed.instance, scope: parsed.scope, holder: h.entry.holder, revoke_sha256: sha256(statement), state_id: h.state.id, at, ...h.tamper.receipt };
  const signed = signStatement(key, "groundnote-sealed-revoke-receipt", receipt);
  return { status: 200, json: { statement: Buffer.from(signed.bytes).toString("utf8"), signature: signed.signature } };
}

/** A holder's direct listener as the signer tool sees it: three POST paths, every answer signed with ssh-keygen. */
async function testHolder(kind: "interactive" | "always-on"): Promise<TestHolder> {
  const signing = sshKey();
  const h = { entry: recipientEntry(kind, tagRecipient(), signing.publicKey), signing, auth: sshKey(), url: "", state: { id: "a".repeat(32) }, got: [], tamper: {} } as unknown as TestHolder;
  h.server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const { status, json } = answer(h, req.url ?? "", JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>);
      res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(json));
    });
  });
  await new Promise<void>((done) => h.server.listen(0, "127.0.0.1", done));
  servers.push(h.server);
  const address = h.server.address();
  h.url = `http://127.0.0.1:${String(typeof address === "object" && address !== null ? address.port : 0)}`;
  return h;
}

function strictSet(a: TestHolder): StrictRecipientSet {
  return { v: 1, instance: "inst-a", scope: "acme", tier: "strict", epoch: 1, created_at: AT, recipients: [a.entry, recoveryHolder], signers: [{ key: online.publicKey, role: "online" }, { key: recovery.publicKey, role: "recovery" }], kind_floors: {} };
}

function standardSet(a: TestHolder, b: TestHolder): StandardRecipientSet {
  return { v: 1, instance: "inst-a", scope: "acme", tier: "standard", epoch: 1, strict_epoch: 1, created_at: AT, recipients: [a.entry, b.entry, recoveryHolder] };
}

interface Signer {
  home: string;
  pins: string;
  dir: string;
}

/** A pin store as `sealed chain pin` leaves it, rewritten for each call. */
function pinSets(s: Signer, sets: RecipientSet[]): void {
  const dir = join(s.pins, "inst-a", "acme");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (const tier of ["strict", "standard"] as const) {
    const own = sets.filter((set) => set.tier === tier);
    if (own.length > 0) writeFileSync(join(dir, `${tier}.jsonl`), own.map((set) => `${JSON.stringify({ tier, epoch: set.epoch, sha256: epochSha256(canonicalJson(set)), set })}\n`).join(""), { mode: 0o600 });
  }
}

function signer(holders: readonly TestHolder[], revocations: number): Signer {
  const home = tempDir("groundnote-signer-home-");
  const dir = join(home, ".config", "groundnote", "sealed-signer", "inst-a", "acme");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(join(home, ".config", "groundnote", "sealed-signer", "inst-a", "direct.json"), JSON.stringify({ v: 1, holders: holders.map((h) => ({ holder: h.entry.holder, url: h.url })) }), { mode: 0o600 });
  const lines = Array.from({ length: revocations }, (_, i) => {
    const signed = signStatement(online, SIGNER, { v: 1, instance: "inst-a", scope: "acme", action: "revoke-op", target: `op-erfunden${String(i).padStart(4, "0")}`.slice(0, 15), at: AT });
    return `${JSON.stringify({ statement: Buffer.from(signed.bytes).toString("utf8"), signature: signed.signature })}\n`;
  });
  if (revocations > 0) writeFileSync(join(dir, "revocations.jsonl"), lines.join(""), { mode: 0o600 });
  return { home, pins: tempDir("groundnote-pins-"), dir };
}

function hashes(s: Signer): string[] {
  return readFileSync(join(s.dir, "revocations.jsonl"), "utf8").trim().split("\n").map((line) => sha256((JSON.parse(line) as { statement: string }).statement));
}

const scoped = (s: Signer): string[] => ["--scope", "acme", "--instance", "inst-a", "--pin-dir", s.pins];

async function status(s: Signer): Promise<{ code: number; err: string; report: { receipts_missing: string[]; holders: { holder: string; state_id: string | null; probe: string; missing: string[]; list_receipted: boolean }[] } }> {
  const r = await run(["sealed", "revocations", "status", ...scoped(s), "--json"], { env: {}, fetch: globalThis.fetch, home: s.home });
  return { code: r.code, err: r.err, report: JSON.parse(r.out) as never };
}

function resend(s: Signer, h: TestHolder) {
  return run(["sealed", "revocations", "resend", "--holder", h.entry.holder, ...scoped(s), "--key", online.path, "--json"], { env: {}, fetch: globalThis.fetch, home: s.home });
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

describe("groundnote sealed revocations status and resend", () => {
  it("a new epoch adds a holder: status names it missing, resend gives it every revocation and the list, then status is clean", async () => {
    const a = await testHolder("interactive");
    const b = await testHolder("always-on");
    const s = signer([a, b], 2);
    pinSets(s, [strictSet(a)]);
    expect((await resend(s, a)).code).toBe(0);
    expect((await status(s)).code).toBe(0);
    pinSets(s, [strictSet(a), standardSet(a, b)]);
    const before = await status(s);
    expect([before.code, before.report.receipts_missing]).toEqual([1, [b.entry.holder]]);
    expect(before.err).toContain(`WARNING sealed-revoke-unreceipted: no valid receipt for its current state from ${b.entry.holder} (no-receipt)`);
    expect(before.err).toContain("groundnote keyholder stop");
    const sent = await resend(s, b);
    expect(sent.code).toBe(0);
    expect(JSON.parse(sent.out)).toMatchObject({ holder: b.entry.holder, state_id: b.state.id, revocations: 2 });
    expect(b.got.filter((g) => g.path === "/direct/v1/revoke").map((g) => sha256(g.statement)).sort()).toEqual(hashes(s).sort());
    const list = b.got.find((g) => g.path === "/direct/v1/list");
    expect(JSON.parse(list?.statement ?? "{}")).toMatchObject({ holder: b.entry.holder, state_id: b.state.id, revoke_sha256: hashes(s).sort() });
    const after = await status(s);
    expect([after.code, after.report.holders.map((h) => [h.holder, h.missing.length, h.list_receipted])]).toEqual([0, [[a.entry.holder, 0, true], [b.entry.holder, 0, true]].sort()]);
  });

  it("a holder whose probe finds no place (503 sealed-direct-busy, a flood) is missing with reason busy (U6)", async () => {
    const a = await testHolder("interactive");
    const b = await testHolder("always-on");
    const s = signer([a, b], 1);
    pinSets(s, [strictSet(a), standardSet(a, b)]);
    expect((await resend(s, a)).code).toBe(0);
    expect((await resend(s, b)).code).toBe(0);
    b.tamper = { refuse: { status: 503, error: "sealed-direct-busy" } };
    const r = await status(s);
    expect([r.code, r.report.receipts_missing, r.report.holders.find((h) => h.holder === b.entry.holder)?.probe]).toEqual([1, [b.entry.holder], "busy"]);
    expect(r.err).toContain(`${b.entry.holder} (busy)`);
    expect(r.err).toContain("groundnote keyholder stop");
  });

  it("a new state_id makes every revocation missing for that holder again, its list too (U1)", async () => {
    const a = await testHolder("interactive");
    const s = signer([a], 2);
    pinSets(s, [strictSet(a)]);
    expect((await resend(s, a)).code).toBe(0);
    a.state.id = "b".repeat(32);
    const r = await status(s);
    expect([r.code, r.report.holders]).toEqual([1, [{ holder: a.entry.holder, state_id: a.state.id, probe: "ok", missing: hashes(s), list_receipted: false }]]);
  });

  it("a failed probe names the holder missing although its receipts exist, never with the remembered state (V6)", async () => {
    const a = await testHolder("interactive");
    const s = signer([a], 1);
    pinSets(s, [strictSet(a)]);
    expect((await resend(s, a)).code).toBe(0);
    await new Promise((done) => a.server.close(done));
    servers.splice(servers.indexOf(a.server), 1);
    const r = await status(s);
    expect([r.code, r.report.holders]).toEqual([1, [{ holder: a.entry.holder, state_id: null, probe: "unreachable", missing: hashes(s), list_receipted: false }]]);
    expect(r.err).toContain(`${a.entry.holder} (unreachable)`);
  });

  for (const [name, tamper] of [
    ["a wrong nonce", { state: { nonce: "c".repeat(64) } }],
    ["another holder", { state: { holder: "h-erfunden" } }],
    ["the auth_key", { key: "auth" }],
  ] as const) {
    it(`refuses a SealedHolderState with ${name} (V4)`, async () => {
      const a = await testHolder("interactive");
      const s = signer([a], 1);
      pinSets(s, [strictSet(a)]);
      expect((await resend(s, a)).code).toBe(0);
      a.tamper = tamper;
      const r = await status(s);
      expect([r.code, r.report.holders[0]?.probe]).toEqual([1, "mismatch"]);
      const again = await resend(s, a);
      expect(again.code).toBe(1);
      expect(again.err).toMatch(/^sealed-receipt-mismatch: /m);
    });
  }

  for (const [name, receipt] of [
    ["another revocation", { revoke_sha256: "d".repeat(64) }],
    ["another holder", { holder: "h-erfunden" }],
    ["another instance", { instance: "inst-b" }],
    ["another scope", { scope: "beta" }],
    ["another state_id", { state_id: "e".repeat(32) }],
  ] as const) {
    it(`a receipt of ${name} clears nothing`, async () => {
      const a = await testHolder("interactive");
      const s = signer([a], 1);
      pinSets(s, [strictSet(a)]);
      a.tamper = { receipt };
      const r = await resend(s, a);
      expect(r.code).toBe(1);
      expect(r.err).toMatch(/^sealed-receipt-mismatch: /m);
      a.tamper = {};
      const after = await status(s);
      expect([after.code, after.report.receipts_missing, after.report.holders[0]?.missing]).toEqual([1, [a.entry.holder], hashes(s)]);
      expect(kept(s).filter((k) => k.state_id === a.state.id)).toEqual([]);
    });
  }

  it("refuses a receipt signed with the auth_key", async () => {
    const a = await testHolder("interactive");
    const s = signer([a], 1);
    pinSets(s, [strictSet(a)]);
    a.tamper = { key: "auth" };
    const r = await run(["sealed", "op", "revoke", "op-abcdef123456", ...scoped(s), "--key", online.path, "--json"], { fetch: hostAnd(201), home: s.home });
    expect(JSON.parse(r.out)).toMatchObject({ receipts_missing: [a.entry.holder] });
    expect(r.err).toContain(`${a.entry.holder} (mismatch)`);
    expect(kept(s)).toEqual([]);
  });
});

/** The host's revoke route answers `status`; every holder address goes to the real loopback listener. */
function hostAnd(status: number): typeof fetch {
  return (input, init) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    if (url.origin === new URL(URL_BASE).origin) return Promise.resolve(Response.json(status < 300 ? { op: "op-abcdef123456" } : { error: "internal" }, { status }));
    return globalThis.fetch(input, init);
  };
}

describe("groundnote sealed op revoke over the direct path", () => {
  it("a receipt that cannot be kept (an errno of the file system) leaves the holder unreceipted and still asks the host (R6)", async () => {
    const a = await testHolder("interactive");
    const s = signer([a], 0);
    pinSets(s, [strictSet(a)]);
    mkdirSync(join(s.dir, "receipts.jsonl"), { mode: 0o700 });
    const r = await run(["sealed", "op", "revoke", "op-abcdef123456", ...scoped(s), "--key", online.path, "--json"], { fetch: hostAnd(201), home: s.home });
    expect(r.code).toBe(0);
    expect(JSON.parse(r.out)).toMatchObject({ op: "op-abcdef123456", receipts_missing: [a.entry.holder] });
    expect(r.err).toContain(`${a.entry.holder} (signer-state: sealed-signer-state-write)`);
    expect(a.got.map((g) => g.path)).toEqual(["/direct/v1/revoke"]);
  });

  it("sends straight to every holder before the host, and keeps the receipts although the host fails", async () => {
    const a = await testHolder("interactive");
    const b = await testHolder("always-on");
    const s = signer([a, b], 0);
    pinSets(s, [strictSet(a), standardSet(a, b)]);
    b.tamper = { refuse: { status: 503, error: "sealed-direct-busy" } };
    const r = await run(["sealed", "op", "revoke", "op-abcdef123456", ...scoped(s), "--key", online.path], { fetch: hostAnd(500), home: s.home });
    expect(r.code).toBe(1);
    expect(r.err).toContain(`receipted over the direct path by ${a.entry.holder}`);
    expect(r.err).toContain(`WARNING sealed-revoke-unreceipted: no valid receipt for its current state from ${b.entry.holder} (busy)`);
    expect(a.got.map((g) => g.path)).toEqual(["/direct/v1/revoke"]);
    expect(kept(s)).toEqual([{ for: "revoke", holder: a.entry.holder, state_id: a.state.id }]);
    b.tamper = {};
    const after = await status(s);
    expect([after.code, after.report.receipts_missing]).toEqual([1, [b.entry.holder]]);
  });
});
