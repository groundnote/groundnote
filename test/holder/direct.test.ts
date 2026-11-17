import { readdirSync, readFileSync } from "node:fs";
import { connect, type Socket } from "node:net";
import { join } from "node:path";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { signedSha256 } from "../../src/holder/revocations.js";
import type * as AtomicFile from "../../src/sealed/atomic-file.js";
import { DIRECT_PATHS } from "../../src/sealed/direct.js";
import { PEER_BOUNDS } from "../../src/sealed/peer-limits.js";
import { verifySshSignature } from "../../src/sealed/ssh-signature.js";
import { KEYGEN } from "../helpers/sealed-keys.js";
import { AT, bench, counted, revocation, revocationList, running, signed, type Bench } from "./direct-fixtures.js";

// The holder's listener of the direct path (architecture.md §16.14 4h, B2, U1, U6, V4). Every spawn passes a counted
// double, so a test says whether a refusal came before any `ssh-keygen`. Every value is invented.

const cut = vi.hoisted(() => ({ revocations: false }));

vi.mock("../../src/sealed/atomic-file.js", async (original) => {
  const actual = await original<typeof AtomicFile>();
  return {
    ...actual,
    appendSynced: (dir: string, name: string, line: string) => {
      if (cut.revocations && name === "revocations.jsonl") throw Object.assign(new Error("invented fsync failure"), { code: "EIO" });
      actual.appendSynced(dir, name, line);
    },
  };
});

let b: Bench;

beforeAll(async () => {
  b = await bench();
});

async function verifiedAnswer(body: unknown, namespace: "groundnote-sealed-revoke-receipt" | "groundnote-sealed-holder-state"): Promise<Record<string, unknown>> {
  const answer = body as { statement: string; signature: string };
  const check = await verifySshSignature({ keygen: KEYGEN, namespace, message: Buffer.from(answer.statement, "utf8"), signature: answer.signature, signers: [b.signing.publicKey] });
  expect(check.ok).toBe(true);
  return JSON.parse(answer.statement) as Record<string, unknown>;
}

const heldLines = (): string[] => readFileSync(join(b.dir, "revocations.jsonl"), "utf8").split("\n").filter((line) => line !== "");

describe("receipts of the direct path (B2, U1)", () => {
  it("a revocation is held, synced and receipted for the current state; sent again it is receipted without a spawn", async () => {
    const ports = counted(b.signing);
    const run = await running(b, ports);
    try {
      const line = revocation(b.keys.online);
      const first = await run.post("revoke", line);
      expect(first.status).toBe(200);
      expect(await verifiedAnswer(first.body, "groundnote-sealed-revoke-receipt")).toEqual({ v: 1, instance: "inst-a", scope: "acme", holder: b.holder, revoke_sha256: signedSha256(line.statement), state_id: run.state.current().state_id, at: expect.any(String) as string });
      expect(heldLines().map((text) => JSON.parse(text) as unknown)).toContainEqual(line);
      expect(ports.count).toEqual({ verify: 1, sign: 1 });

      const again = await run.post("revoke", line);
      expect(again).toEqual(first);
      expect(ports.count).toEqual({ verify: 1, sign: 1 });
    } finally {
      await run.stop();
    }
  });

  it("no receipt when the write does not sync: 500 without a body, nothing held", async () => {
    const ports = counted(b.signing);
    const run = await running(b, ports);
    const line = revocation(b.keys.online);
    cut.revocations = true;
    try {
      expect(await run.post("revoke", line)).toEqual({ status: 500, body: null });
      expect(ports.count).toEqual({ verify: 1, sign: 0 });
      expect(run.held.has(signedSha256(line.statement))).toBe(false);
      expect(heldLines()).not.toContain(JSON.stringify(line));
    } finally {
      cut.revocations = false;
      await run.stop();
    }
  });

  it("the probe answers the current state over the tool's nonce", async () => {
    const run = await running(b, counted(b.signing));
    try {
      const nonce = "ab".repeat(32);
      const answer = await run.post("probe", { v: 1, instance: "inst-a", scope: "acme", nonce });
      expect(answer.status).toBe(200);
      expect(await verifiedAnswer(answer.body, "groundnote-sealed-holder-state")).toMatchObject({ holder: b.holder, scope: "acme", state_id: run.state.current().state_id, nonce });
    } finally {
      await run.stop();
    }
  });
});

describe("refusals before any spawn (pre-checks of 4d-1, V4)", () => {
  it("refuses what is no SealedRevoke, list or probe, and every failed pre-check, without a spawn", async () => {
    const ports = counted(b.signing);
    const run = await running(b, ports);
    try {
      const good = revocation(b.keys.online);
      const dismiss = signed(b.keys.online, "groundnote-sealed-dismiss", { v: 1, instance: "inst-a", scope: "acme", candidate: "c-000000000001", sid: "s0001", at: AT });
      const cases: [Parameters<typeof run.post>[0], unknown, number, string][] = [
        ["revoke", dismiss, 400, "statement"],
        ["revoke", { statement: `${good.statement} `, signature: good.signature }, 400, "canonical"],
        ["revoke", revocation(b.keys.online, { instance: "inst-b" }), 400, "instance"],
        ["revoke", revocation(b.keys.online, { scope: "gamma" }), 400, "scope"],
        ["revoke", revocation(b.keys.online, { at: "2026-11-17T10:06:00.000Z" }), 400, "future"],
        ["revoke", "{not json", 400, "json"],
        ["revoke", { ...good, extra: 1 }, 400, "form"],
        ["probe", { v: 1, instance: "inst-a", scope: "gamma", nonce: "ab".repeat(32) }, 400, "scope"],
        ["revoke", { statement: "x".repeat(9000), signature: "y" }, 413, "body-limit"],
      ];
      for (const [kind, body, status, reason] of cases) expect(await run.post(kind, body)).toEqual({ status, body: { error: "sealed-direct-refused", reason } });
      const wrongPath = await fetch(`http://127.0.0.1:${String(run.listener.port)}/direct/v1/other`, { method: "POST", body: "{}" });
      expect([wrongPath.status, await wrongPath.json()]).toEqual([404, { error: "sealed-direct-refused", reason: "path" }]);
      const get = await fetch(`http://127.0.0.1:${String(run.listener.port)}/direct/v1/revoke`);
      expect(get.status).toBe(404);
      expect(ports.count).toEqual({ verify: 0, sign: 0 });
    } finally {
      await run.stop();
    }
  });

  it("a revocation of acme by B's signer is refused after its one verification; nothing is held or signed", async () => {
    const ports = counted(b.signing);
    const run = await running(b, ports);
    try {
      const line = revocation(b.other.online);
      expect(await run.post("revoke", line)).toEqual({ status: 400, body: { error: "sealed-direct-refused", reason: "signature" } });
      expect(ports.count).toEqual({ verify: 1, sign: 0 });
      expect(run.held.has(signedSha256(line.statement))).toBe(false);
    } finally {
      await run.stop();
    }
  });

  it("only application/json is read (a charset allowed); another content type is 415 before the body, without a spawn", async () => {
    const ports = counted(b.signing);
    const run = await running(b, ports);
    try {
      const url = `http://127.0.0.1:${String(run.listener.port)}${DIRECT_PATHS.probe}`;
      const probe = JSON.stringify({ v: 1, instance: "inst-a", scope: "acme", nonce: "ef".repeat(32) });
      const plain = await fetch(url, { method: "POST", headers: { "content-type": "text/plain" }, body: probe });
      expect([plain.status, await plain.json()]).toEqual([415, { error: "sealed-direct-refused", reason: "content-type" }]);
      expect(ports.count).toEqual({ verify: 0, sign: 0 });
      const charset = await fetch(url, { method: "POST", headers: { "content-type": "Application/JSON; charset=utf-8" }, body: probe });
      expect(charset.status).toBe(200);
    } finally {
      await run.stop();
    }
  });

  it("a connection beyond the bound per peer address is closed at once (S1, the bounds of 4d-1)", async () => {
    const run = await running(b, counted(b.signing));
    const open: Socket[] = [];
    const connected = (): Promise<Socket> =>
      new Promise((done, fail) => {
        const socket = connect(run.listener.port, "127.0.0.1", () => {
          done(socket);
        });
        socket.once("error", fail);
      });
    try {
      for (let i = 0; i < PEER_BOUNDS.maxPerAddress; i += 1) open.push(await connected());
      // Closed by the listener, whether before or after the client saw its connect.
      const closed = await new Promise<boolean>((done) => {
        const extra = connect(run.listener.port, "127.0.0.1");
        extra.once("error", () => undefined);
        extra.once("close", () => {
          done(true);
        });
      });
      expect(closed).toBe(true);
      expect(open.every((socket) => !socket.destroyed)).toBe(true);
    } finally {
      for (const socket of open) socket.destroy();
      await run.stop();
    }
  });

  it("a flood fills the peer's place: a further message gets sealed-direct-busy at once (U6)", async () => {
    const ports = counted(b.signing);
    const run = await running(b, ports);
    const stalled = ports.stall();
    try {
      const first = run.post("revoke", revocation(b.keys.online));
      await vi.waitFor(() => {
        expect(ports.count.verify).toBe(1);
      });
      expect(await run.post("revoke", revocation(b.keys.online))).toEqual({ status: 503, body: { error: "sealed-direct-busy" } });
      expect(await run.post("probe", { v: 1, instance: "inst-a", scope: "acme", nonce: "cd".repeat(32) })).toEqual({ status: 503, body: { error: "sealed-direct-busy" } });
      expect(ports.count).toEqual({ verify: 1, sign: 0 });
      stalled.open();
      expect((await first).status).toBe(200);
    } finally {
      stalled.open();
      await run.stop();
    }
  });
});

describe("a verification without verdict (R3, as 4f-1e-2b-1 point 8)", () => {
  it("an ssh-keygen timeout answers sealed-direct-busy, holds nothing, and the same revocation sent again is receipted", async () => {
    const ports = counted(b.signing);
    const run = await running(b, ports);
    try {
      const line = revocation(b.keys.online);
      ports.timeouts.on = true;
      expect(await run.post("revoke", line)).toEqual({ status: 503, body: { error: "sealed-direct-busy" } });
      expect(run.held.has(signedSha256(line.statement))).toBe(false);
      expect(ports.count).toEqual({ verify: 1, sign: 0 });
      ports.timeouts.on = false;
      expect((await run.post("revoke", line)).status).toBe(200);
      expect(run.held.has(signedSha256(line.statement))).toBe(true);
    } finally {
      await run.stop();
    }
  });
});

describe("lists for the holder's state (U1, V4)", () => {
  it("a list of acme naming a revocation held for beta is incomplete and not stored", async () => {
    const ports = counted(b.signing);
    const run = await running(b, ports);
    try {
      const own = revocation(b.keys.online);
      const foreign = revocation(b.other.online, { scope: "beta" });
      expect((await run.post("revoke", own)).status).toBe(200);
      expect((await run.post("revoke", foreign)).status).toBe(200);
      const stateId = run.state.current().state_id;
      const before = { ...ports.count };
      const list = revocationList(b.keys.online, { holder: b.holder, state_id: stateId, revoke_sha256: [signedSha256(own.statement), signedSha256(foreign.statement)] });
      expect(await run.post("list", list)).toEqual({ status: 409, body: { error: "sealed-revocation-list-incomplete" } });
      expect(ports.count).toEqual(before);
      expect(readdirSync(join(b.dir, "lists")).filter((name) => name.includes(`${stateId}.acme`))).toEqual([]);
    } finally {
      await run.stop();
    }
  });

  it("refuses a list of another scope's signer, one naming another scope, another holder or state, and one with unheld revocations", async () => {
    const ports = counted(b.signing);
    const run = await running(b, ports);
    try {
      const held = revocation(b.keys.online);
      expect((await run.post("revoke", held)).status).toBe(200);
      const hash = signedSha256(held.statement);
      const stateId = run.state.current().state_id;
      const base = { holder: b.holder, state_id: stateId, revoke_sha256: [hash] };
      const before = { ...ports.count };
      expect(await run.post("list", revocationList(b.keys.online, { ...base, state_id: "0".repeat(32) }))).toEqual({ status: 409, body: { error: "sealed-revocation-list-state", reason: "state-id" } });
      expect(await run.post("list", revocationList(b.keys.online, { ...base, holder: "h-zzzz9999" }))).toEqual({ status: 409, body: { error: "sealed-revocation-list-state", reason: "holder" } });
      expect(await run.post("list", revocationList(b.keys.online, { ...base, revoke_sha256: [hash, "f".repeat(64)] }))).toEqual({ status: 409, body: { error: "sealed-revocation-list-incomplete" } });
      expect(ports.count).toEqual(before);
      expect(await run.post("list", revocationList(b.other.online, base))).toEqual({ status: 400, body: { error: "sealed-direct-refused", reason: "signature" } });
      // Empty, so the beta list passes its completeness and only its signer decides; acme's hashes do not count for beta.
      expect(await run.post("list", revocationList(b.keys.online, { ...base, scope: "beta", revoke_sha256: [] }))).toEqual({ status: 400, body: { error: "sealed-direct-refused", reason: "signature" } });
      expect(await run.post("list", revocationList(b.other.online, { ...base, scope: "beta" }))).toEqual({ status: 409, body: { error: "sealed-revocation-list-incomplete" } });
      expect(readdirSync(join(b.dir, "lists")).filter((name) => !name.startsWith("."))).toEqual([]);

      const good = revocationList(b.keys.online, base);
      const answer = await run.post("list", good);
      expect(answer.status).toBe(200);
      expect(await verifiedAnswer(answer.body, "groundnote-sealed-revoke-receipt")).toMatchObject({ scope: "acme", revoke_sha256: signedSha256(good.statement), state_id: stateId });
      expect(JSON.parse(readFileSync(join(b.dir, "lists", `${stateId}.acme.json`), "utf8"))).toEqual(good);
    } finally {
      await run.stop();
    }
  });
});
