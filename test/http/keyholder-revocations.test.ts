import { randomBytes } from "node:crypto";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { createKeyholderChannelApp } from "../../src/http/keyholder-channel.js";
import { jsonLogger } from "../../src/log.js";
import { canonicalJson } from "../../src/sealed/chain.js";
import type { EpochOut } from "../../src/sealed/chain-store.js";
import { CHANNEL_MESSAGE_HEADER, CHANNEL_SIGNATURE_HEADER, ChannelPresence, NonceWindow, sha256Hex, SpawnBudget, StrangerChecks, type ChannelGate } from "../../src/sealed/channel.js";
import { RELAY_PAGE, RELAY_PATH, RelayAnswer } from "../../src/sealed/direct.js";
import { SEALED_CHANNEL_NAMESPACE, verifySshSignature } from "../../src/sealed/ssh-signature.js";
import { ScopeLockedError } from "../../src/db/scope-store.js";
import { holderId, KEYGEN, sshKey, sshSign, type SshTestKey } from "../helpers/sealed-keys.js";
import { closeStores, openStores, tempDir, type Stores } from "../support/db.js";
import { CallerStore } from "../../src/sealed/caller-store.js";
import { testJournals } from "../support/journals.js";

// `GET /keyholder/v1/revocations?since=` of the host's channel (16.14 4h, R14) with invented holders, scopes and rows.
const NOW = new Date("2026-11-17T10:00:00.000Z");
const A = holderId();
const B = holderId();
let keyA: SshTestKey;
let keyB: SshTestKey;
beforeAll(() => {
  keyA = sshKey();
  keyB = sshKey();
});

const open: Stores[] = [];
afterEach(() => {
  for (const stores of open.splice(0)) closeStores(stores);
});

function epoch(holders: readonly string[]): EpochOut {
  const recipients = holders.map((holder) => ({ holder, kind: "always-on", recipient: "age1erfunden", fingerprint: "0".repeat(64) }));
  return { tier: "strict", epoch: 1, statement: "{}", signature: "sig", signer_fingerprint: "SHA256:invented", signer_role: "online", received_at: "2026-11-01T00:00:00.000Z", voided_by: null, signers: { before: [], after: [] }, recipients: { before: [], after: recipients }, confirmations: [] };
}

/** An operation and its `revoke-op` as rows, received at `at`; the statement is opaque to the relay, served verbatim. */
function revoke(stores: Stores, scope: string, op: string, at: string): void {
  const db = stores.scopes.open(scope);
  db.prepare("INSERT INTO sealed_operation (op, statement, drafted_by, drafted_at) VALUES (?, ?, ?, ?)").run(op, JSON.stringify({ op }), "anna", at);
  const statement = canonicalJson({ v: 1, instance: "inst-a", scope, action: "revoke-op", target: op, at });
  db.prepare("INSERT INTO sealed_operation_revoke (op, statement, signature, signer_fingerprint, received_at) VALUES (?, ?, ?, ?, ?)").run(op, statement, `sig-${op}`, `SHA256:${"x".repeat(43)}`, at);
}

function app(stores: Stores, locked: readonly string[] = []) {
  const gate: ChannelGate = {
    instance: "inst-a",
    keygen: KEYGEN,
    holder: (id) => (id === A ? { auth_key: keyA.publicKey, revoked: false } : id === B ? { auth_key: keyB.publicKey, revoked: false } : undefined),
    nonces: new NonceWindow(),
    strangers: new StrangerChecks(),
    budget: new SpawnBudget(),
    verify: verifySshSignature,
    now: () => NOW,
    startedAt: new Date(NOW.getTime() - 60 * 60_000),
    chainKeys: () => new Set(),
  };
  const chains: Record<string, EpochOut[]> = { acme: [epoch([A])], beta: [epoch([A, B])], gamma: [epoch([B])], delta: [epoch([A])] };
  const scopeDb = (scope: string) => {
    if (locked.includes(scope)) throw new ScopeLockedError(scope, "quick-check-failed");
    return stores.scopes.open(scope);
  };
  return createKeyholderChannelApp({ gate, presence: new ChannelPresence(), scopes: ["acme", "beta", "gamma", "delta"], epochs: (scope) => chains[scope] ?? [], scopeDb, peer: () => "10.0.0.7", callers: new CallerStore(30_000), journals: testJournals(), integrity: { report: () => ({ ok: false, code: "sealed-manifest-report-missing", reason: "absent" }), manifest: () => null }, log: jsonLogger(() => undefined) });
}

function headers(key: SshTestKey, holder: string, path: string): Record<string, string> {
  const message = { v: 1, instance: "inst-a", method: "GET", path, body_sha256: sha256Hex(new Uint8Array()), at: NOW.toISOString(), nonce: randomBytes(32).toString("hex"), holder };
  const bytes = Buffer.from(canonicalJson(message), "utf8");
  return { [CHANNEL_MESSAGE_HEADER]: bytes.toString("base64"), [CHANNEL_SIGNATURE_HEADER]: Buffer.from(sshSign(key, SEALED_CHANNEL_NAMESPACE, bytes), "utf8").toString("base64") };
}

async function relay(stores: Stores, key: SshTestKey, holder: string, query = "", locked: readonly string[] = []): Promise<{ status: number; body: unknown }> {
  const path = `${RELAY_PATH}${query}`;
  const response = await app(stores, locked).request(path, { headers: headers(key, holder, path) });
  return { status: response.status, body: await response.json() };
}

function stores(): Stores {
  const s = openStores(tempDir(), ["acme", "beta", "gamma", "delta"]);
  open.push(s);
  for (const scope of ["acme", "beta", "gamma", "delta"]) s.scopes.create(scope);
  return s;
}

describe("GET /keyholder/v1/revocations (16.14 4h, R14)", () => {
  it("serves verbatim only the scopes whose chains name the holder, ordered by received_at, scope and op, since inclusive", async () => {
    const s = stores();
    revoke(s, "beta", "op-bbbbbbbbbbb2", "2026-11-03T00:00:00.000Z");
    revoke(s, "acme", "op-aaaaaaaaaaa2", "2026-11-03T00:00:00.000Z");
    revoke(s, "acme", "op-aaaaaaaaaaa1", "2026-11-03T00:00:00.000Z");
    revoke(s, "acme", "op-aaaaaaaaaaa0", "2026-11-01T00:00:00.000Z");
    revoke(s, "gamma", "op-ccccccccccc1", "2026-11-02T00:00:00.000Z");
    const all = await relay(s, keyA, A);
    expect(all.status).toBe(200);
    const parsed = RelayAnswer.parse(all.body);
    expect(parsed.revocations.map((r) => [r.scope, (JSON.parse(r.statement) as { target: string }).target])).toEqual([
      ["acme", "op-aaaaaaaaaaa0"], ["acme", "op-aaaaaaaaaaa1"], ["acme", "op-aaaaaaaaaaa2"], ["beta", "op-bbbbbbbbbbb2"],
    ]);
    expect(parsed.revocations[0]).toEqual({ scope: "acme", statement: canonicalJson({ v: 1, instance: "inst-a", scope: "acme", action: "revoke-op", target: "op-aaaaaaaaaaa0", at: "2026-11-01T00:00:00.000Z" }), signature: "sig-op-aaaaaaaaaaa0", received_at: "2026-11-01T00:00:00.000Z" });
    const since = await relay(s, keyA, A, "?since=2026-11-03T00:00:00Z");
    expect(RelayAnswer.parse(since.body).revocations.map((r) => r.signature)).toEqual(["sig-op-aaaaaaaaaaa1", "sig-op-aaaaaaaaaaa2", "sig-op-bbbbbbbbbbb2"]);
    const forB = await relay(s, keyB, B);
    expect(RelayAnswer.parse(forB.body).revocations.map((r) => r.scope)).toEqual(["gamma", "beta"]);
  });

  it("passes over a locked scope and refuses a query it does not know with validation-failed", async () => {
    const s = stores();
    revoke(s, "acme", "op-aaaaaaaaaaa0", "2026-11-01T00:00:00.000Z");
    revoke(s, "delta", "op-ddddddddddd0", "2026-11-01T00:00:00.000Z");
    expect(RelayAnswer.parse((await relay(s, keyA, A, "", ["acme"])).body).revocations.map((r) => r.scope)).toEqual(["delta"]);
    for (const query of ["?since=yesterday", "?from=2026-11-01T00:00:00Z", "?since=2026-11-01T00:00:00+01:00"]) {
      expect(await relay(s, keyA, A, query), query).toEqual({ status: 400, body: { error: "validation-failed" } });
    }
  });

  it("answers at most one page, the oldest first, over every scope", async () => {
    const s = stores();
    const at = (i: number): string => new Date(Date.parse("2026-11-01T00:00:00.000Z") + i * 1000).toISOString();
    for (let i = 0; i < RELAY_PAGE; i += 1) revoke(s, "acme", `op-a${String(i).padStart(11, "0")}`, at(2 * i + 1));
    revoke(s, "beta", "op-b00000000000", at(0));
    const page = RelayAnswer.parse((await relay(s, keyA, A)).body).revocations;
    expect(page).toHaveLength(RELAY_PAGE);
    expect([page[0]?.scope, page.at(-1)?.signature]).toEqual(["beta", `sig-op-a${String(RELAY_PAGE - 2).padStart(11, "0")}`]);
    const next = RelayAnswer.parse((await relay(s, keyA, A, `?since=${page.at(-1)?.received_at ?? ""}`)).body).revocations;
    expect(next.map((r) => r.signature)).toEqual([`sig-op-a${String(RELAY_PAGE - 2).padStart(11, "0")}`, `sig-op-a${String(RELAY_PAGE - 1).padStart(11, "0")}`]);
  });
});
