import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { decryptBuffer, encryptToRecipients, generateKey, type KeyIdentity } from "../../src/keys/age.js";
import { KEYHOLDER_COMMANDS } from "../../src/ops/cli-keyholder.js";
import type { CommandIo, OpsCall } from "../../src/ops/cli-io.js";
import { ENROLL_TTL_MS } from "../../src/ops/keyholder-app.js";
import type { SealedOps } from "../../src/ops/sealed-app.js";
import { nodeReportFs } from "../../src/sealed/integrity-report.js";
import { canonicalJson, recipientFingerprint } from "../../src/sealed/chain.js";
import { ChannelPresence, type KeyholderChannelView } from "../../src/sealed/channel.js";
import { sshFingerprint } from "../../src/sealed/ssh-signature.js";
import { KEYGEN, recipientEntry, sshKey, sshSign, tagRecipient, type SshTestKey } from "../helpers/sealed-keys.js";
import { chainKeys, pinEpoch, strictSet } from "../support/sealed-chain.js";
import { tempDir } from "../support/db.js";
import { FIXTURE_NOW, opsFixture, type OpsFixture } from "../support/ops.js";
import { EMPTY_HEAD } from "../support/journals.js";

// `groundnote keyholder …` over the ops socket (D425). Keys by ssh-keygen and typage in a tmpdir; every value is invented.

const NS = "groundnote-sealed-enroll";
const SEALED: SealedOps = { instance: "example", keygen: KEYGEN, reportFs: nodeReportFs, config: { scopes: {}, kinds: {}, subject_types: ["person", "organisation"], max_document_bytes: 20_971_520, purposes: {}, release: { operation_max_days: 7, auto_wait_s: 20, delivery_ttl_s: 30 } } };

interface Started {
  challenge: string;
  holder: string;
  statement: string;
  namespace: string;
  blob: string;
  expires_at: string;
}

let auth: SshTestKey;
let other: SshTestKey;
let identity: KeyIdentity;

beforeAll(async () => {
  auth = sshKey("ed25519");
  other = sshKey("ecdsa");
  identity = await generateKey();
});

function clock(): { now: () => Date; advance: (ms: number) => void } {
  let at = FIXTURE_NOW.getTime();
  return { now: () => new Date(at), advance: (ms) => { at += ms; } };
}

async function start(f: OpsFixture, holder: string, overrides: Record<string, unknown> = {}): Promise<Started> {
  const response = await f.post("/ops/keyholders/enroll", { holder, kind: "always-on", recipient: identity.recipient, auth_key: auth.publicKey, ...overrides });
  expect(response.status).toBe(201);
  return (await response.json()) as Started;
}

async function nonceOf(started: Started): Promise<string> {
  return (await decryptBuffer(Buffer.from(started.blob, "base64"), [identity])).plain.toString("utf8");
}

async function finish(f: OpsFixture, started: Started, overrides: { signature?: string; nonce?: string } = {}): Promise<{ status: number; body: Record<string, unknown> }> {
  const signature = overrides.signature ?? sshSign(auth, NS, Buffer.from(started.statement, "utf8"));
  const nonce = overrides.nonce ?? (await nonceOf(started));
  const response = await f.post("/ops/keyholders/enroll/finish", { challenge: started.challenge, signature, nonce });
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

interface Cli {
  io: CommandIo;
  out: string[];
  err: string[];
  ops: () => OpsCall;
}

function cli(f: OpsFixture, input = ""): Cli {
  const out: string[] = [];
  const err: string[] = [];
  const call: OpsCall = async (method, target, body) => {
    const response = await f.app.request(target, {
      method,
      headers: { authorization: `Bearer ${f.token}`, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, body: await response.json() };
  };
  const io: CommandIo = {
    env: {},
    stdout: (t) => out.push(t),
    stderr: (t) => err.push(t),
    fetch: () => Promise.reject(new Error("no fetch in this test")),
    runner: () => ({ status: 127, stderr: "" }),
    cwd: tempDir("groundnote-keyholder-cli-"),
    home: "/nonexistent",
    stdin: { isTTY: false, readAll: () => Promise.resolve(input), readSecret: () => Promise.resolve(""), readLine: () => Promise.resolve("") },
  };
  return { io, out, err, ops: () => call };
}

const run = (c: Cli, name: string, args: string[]): Promise<number> => Promise.resolve((KEYHOLDER_COMMANDS[name] ?? (() => { throw new Error(name); }))(args, c.io, c.ops));

describe("without the sealed block", () => {
  it("every route answers sealed-off and writes nothing", async () => {
    const f = opsFixture();
    const routes = [f.get("/ops/keyholders"), f.post("/ops/keyholders/enroll", {}), f.post("/ops/keyholders/enroll/finish", {}), f.post("/ops/keyholders/h-00000001/disable")];
    for (const response of await Promise.all(routes)) {
      expect(response.status).toBe(409);
      expect(await response.json()).toEqual({ error: "sealed-off" });
    }
    expect(f.stores.ops.db.prepare("SELECT count(*) AS n FROM sealed_enroll_challenge").get()).toEqual({ n: 0 });
  });

  it("the commands fail with sealed-off", async () => {
    const c = cli(opsFixture());
    await expect(run(c, "keyholder list", [])).rejects.toMatchObject({ code: "sealed-off" });
    await expect(run(c, "keyholder disable", ["h-00000001"])).rejects.toMatchObject({ code: "sealed-off" });
  });
});

describe("keyholder enroll, revoke and list with an X25519 recipient", () => {
  it("enrolls through the CLI after both proofs, lists fingerprints only and revokes once", async () => {
    const f = opsFixture({ sealed: SEALED });
    const c = cli(f);
    const pub = join(c.io.cwd, "auth.pub");
    writeFileSync(pub, `${auth.publicKey} erfunden@holder\n`);
    expect(await run(c, "keyholder enroll", ["start", "--holder", "h-mini0001", "--kind", "always-on", "--recipient", identity.recipient, "--auth-key", pub, "--json"])).toBe(0);
    const started = JSON.parse(c.out.pop() ?? "") as { challenge_file: string; blob_file: string; namespace: string };
    expect(started.namespace).toBe(NS);
    const challenge = readFileSync(started.challenge_file);
    expect(JSON.parse(challenge.toString("utf8"))).toMatchObject({ v: 1, instance: "example", holder: "h-mini0001", kind: "always-on", recipient: identity.recipient, auth_key: auth.publicKey });
    writeFileSync(`${started.challenge_file}.sig`, sshSign(auth, NS, challenge));
    const plain = (await decryptBuffer(readFileSync(started.blob_file), [identity])).plain.toString("utf8");
    const holderSide = cli(f, plain);
    expect(await run(holderSide, "keyholder enroll", ["answer", started.challenge_file, "--json"])).toBe(0);
    const nonce = join(c.io.cwd, "h-mini0001-enroll.nonce");
    expect(JSON.parse(holderSide.out.pop() ?? "")).toMatchObject({ nonce_file: nonce });
    expect(await run(c, "keyholder enroll", ["finish", started.challenge_file, "--nonce", nonce, "--json"])).toBe(0);
    expect(JSON.parse(c.out.pop() ?? "")).toMatchObject({ id: "h-mini0001", kind: "always-on", status: "active" });

    expect(await run(c, "keyholder list", ["--json"])).toBe(0);
    const listed = c.out.pop() ?? "";
    expect(JSON.parse(listed)).toEqual({
      holders: [{
        id: "h-mini0001", kind: "always-on", status: "active", enrolled_at: FIXTURE_NOW.toISOString(), revoked_at: null,
        recipient_fingerprint: recipientFingerprint(identity.recipient), auth_key_fingerprint: sshFingerprint(auth.publicKey),
        channel: null, unreported: { count: 0, releases: [], unreadable: [] },
      }],
      channel: { state: "off" },
    });
    expect(listed).not.toContain(identity.recipient);
    expect(listed).not.toContain(auth.publicKey.split(" ")[1]);

    expect(await run(c, "keyholder disable", ["h-mini0001", "--json"])).toBe(0);
    expect(JSON.parse(c.out.pop() ?? "")).toMatchObject({ id: "h-mini0001", status: "revoked", revoked_at: FIXTURE_NOW.toISOString() });
    await expect(run(c, "keyholder disable", ["h-mini0001"])).rejects.toMatchObject({ code: "sealed-holder-revoked" });
    const again = await f.post("/ops/keyholders/h-mini0001/disable");
    expect(again.status).toBe(409);
    expect(await f.post("/ops/keyholders/h-unknown1/disable").then((r) => r.status)).toBe(404);
    expect(f.stores.ops.db.prepare("SELECT revoked_at FROM key_holder").all()).toEqual([{ revoked_at: FIXTURE_NOW.toISOString() }]);
  });

  it("keeps a challenge across a restart of the service", async () => {
    const f = opsFixture({ sealed: SEALED });
    const started = await start(f, "h-restart1");
    const restarted = opsFixture({ sealed: SEALED, stores: f.stores });
    expect((await finish(restarted, started)).status).toBe(201);
  });
});

describe("enroll refuses", () => {
  it("a signature over other bytes, by another key or under another namespace", async () => {
    const f = opsFixture({ sealed: SEALED });
    const bytes = (s: Started): Buffer => Buffer.from(s.statement, "utf8");
    const a = await start(f, "h-wrongsig");
    expect((await finish(f, a, { signature: sshSign(auth, NS, Buffer.from(`${a.statement} `, "utf8")) })).body).toEqual({ error: "sealed-signature-invalid" });
    const b = await start(f, "h-wrongsig");
    expect((await finish(f, b, { signature: sshSign(other, NS, bytes(b)) })).body).toEqual({ error: "sealed-not-a-signer" });
    const d = await start(f, "h-wrongsig");
    expect((await finish(f, d, { signature: sshSign(auth, "groundnote-sealed-pin", bytes(d)) })).body).toEqual({ error: "sealed-signature-invalid" });
    expect(f.stores.ops.db.prepare("SELECT count(*) AS n FROM key_holder").get()).toEqual({ n: 0 });
  });

  it("a wrong nonce, compared without leaking where it differs", async () => {
    const f = opsFixture({ sealed: SEALED });
    const started = await start(f, "h-wrongnon");
    const nonce = await nonceOf(started);
    const flipped = `${nonce.slice(0, -1)}${nonce.endsWith("0") ? "1" : "0"}`;
    const result = await finish(f, started, { nonce: flipped });
    expect(result).toEqual({ status: 409, body: { error: "sealed-enroll-nonce" } });
    expect(f.stores.ops.db.prepare("SELECT count(*) AS n FROM key_holder").get()).toEqual({ n: 0 });
  });

  it("an expired challenge and a challenge used before, also after a failed finish", async () => {
    const time = clock();
    const f = opsFixture({ sealed: SEALED, now: time.now });
    const late = await start(f, "h-expired1");
    time.advance(ENROLL_TTL_MS + 1);
    expect(await finish(f, late)).toEqual({ status: 409, body: { error: "sealed-enroll-expired" } });
    expect(await finish(f, late)).toEqual({ status: 409, body: { error: "sealed-enroll-used" } });

    const failed = await start(f, "h-reused02");
    expect((await finish(f, failed, { nonce: "0".repeat(64) })).body).toEqual({ error: "sealed-enroll-nonce" });
    expect(await finish(f, failed)).toEqual({ status: 409, body: { error: "sealed-enroll-used" } });

    const once = await start(f, "h-reused01");
    expect((await finish(f, once)).status).toBe(201);
    expect(await finish(f, once)).toEqual({ status: 409, body: { error: "sealed-enroll-used" } });
    const unknown = await f.post("/ops/keyholders/enroll/finish", { challenge: "0".repeat(32), signature: "x", nonce: "0".repeat(64) });
    expect(unknown.status).toBe(404);
  });

  it("a holder id that is taken, at start and at finish", async () => {
    const f = opsFixture({ sealed: SEALED });
    const first = await start(f, "h-twice001");
    const second = await start(f, "h-twice001");
    expect((await finish(f, first)).status).toBe(201);
    expect(await finish(f, second)).toEqual({ status: 409, body: { error: "sealed-holder-exists" } });
    const again = await f.post("/ops/keyholders/enroll", { holder: "h-twice001", kind: "always-on", recipient: identity.recipient, auth_key: auth.publicKey });
    expect(again.status).toBe(409);
    expect(await again.json()).toEqual({ error: "sealed-holder-exists" });
  });

  it("--kind recovery, also in the table, and an interactive holder without a tag recipient", async () => {
    const f = opsFixture({ sealed: SEALED });
    const c = cli(f);
    const pub = join(c.io.cwd, "auth.pub");
    writeFileSync(pub, auth.publicKey);
    await expect(run(c, "keyholder enroll", ["start", "--holder", "h-recover1", "--kind", "recovery", "--recipient", identity.recipient, "--auth-key", pub])).rejects.toMatchObject({ code: "sealed-holder-recovery" });
    const plain = await f.post("/ops/keyholders/enroll", { holder: "h-inter001", kind: "interactive", recipient: identity.recipient, auth_key: auth.publicKey });
    expect(await plain.json()).toEqual({ error: "sealed-holder-recipient-kind" });
    expect((await start(f, "h-inter001", { kind: "interactive", recipient: tagRecipient() })).namespace).toBe(NS);
    const insert = (): unknown => f.stores.ops.db.prepare("INSERT INTO key_holder (id, kind, recipient, auth_key, enrolled_at, revoked_at) VALUES ('h-recover1', 'recovery', ?, ?, ?, NULL)").run(identity.recipient, auth.publicKey, FIXTURE_NOW.toISOString());
    expect(insert).toThrow("key-holder-recovery");
  });
});

describe("one holder per key (security review 2c-2, S2)", () => {
  it("refuses a taken recipient or auth key, also of a revoked holder, at start, at finish and in the tables", async () => {
    const f = opsFixture({ sealed: SEALED });
    const fresh = await generateKey();
    const second = sshKey("ed25519");
    const pendingA = await start(f, "h-pending1");
    const pendingB = await start(f, "h-pending2");
    expect((await finish(f, await start(f, "h-uniq0001"))).status).toBe(201);
    expect(await f.post("/ops/keyholders/h-uniq0001/disable").then((r) => r.status)).toBe(200);

    const refused = async (overrides: Record<string, unknown>): Promise<unknown> =>
      (await f.post("/ops/keyholders/enroll", { holder: "h-uniq0002", kind: "always-on", recipient: identity.recipient, auth_key: auth.publicKey, ...overrides })).json();
    expect(await refused({ auth_key: second.publicKey })).toEqual({ error: "sealed-holder-recipient-taken" });
    expect(await refused({ recipient: fresh.recipient })).toEqual({ error: "sealed-holder-auth-key-taken" });
    expect(await finish(f, pendingA)).toEqual({ status: 409, body: { error: "sealed-holder-recipient-taken" } });

    const db = f.stores.ops.db;
    const at = FIXTURE_NOW.toISOString();
    const insertHolder = (recipient: string, authKey: string): unknown =>
      db.prepare("INSERT INTO key_holder (id, kind, recipient, auth_key, enrolled_at, revoked_at) VALUES ('h-direct01', 'always-on', ?, ?, ?, NULL)").run(recipient, authKey, at);
    expect(() => insertHolder(identity.recipient, second.publicKey)).toThrow(/UNIQUE/);
    expect(() => insertHolder(fresh.recipient, auth.publicKey)).toThrow(/UNIQUE/);
    const row = db.prepare("SELECT * FROM sealed_enroll_challenge WHERE id = ?").get(pendingB.challenge) as Record<string, unknown>;
    expect(() => db.prepare("INSERT INTO sealed_enroll_challenge (id, holder_id, kind, recipient, auth_key, statement, nonce_sha256, issued_at, expires_at, consumed_at) VALUES (?, 'h-direct02', 'always-on', ?, ?, 'x', ?, ?, ?, NULL)")
      .run("f".repeat(32), fresh.recipient, row.auth_key, row.nonce_sha256, row.issued_at, row.expires_at)).toThrow("sealed-enroll-key-taken");
  });
});

describe("keyholder enroll answer on the holder's machine (security review 2c-2, S1)", () => {
  it("signs the nonce's hash and refuses a swapped blob, another nonce or another form without writing anything", async () => {
    const f = opsFixture({ sealed: SEALED });
    const started = await start(f, "h-oracle01");
    const plain = await nonceOf(started);
    const statement = JSON.parse(started.statement) as { nonce_sha256: string };
    expect(statement.nonce_sha256).toBe(createHash("sha256").update(plain, "utf8").digest("hex"));
    const c = cli(f);
    const file = join(c.io.cwd, "h-oracle01-enroll.json");
    writeFileSync(file, started.statement);
    // What root would swap in: a sealed value padded to its 256-byte bucket, encrypted to the same recipient.
    const sealedValue = (await decryptBuffer(await encryptToRecipients(Buffer.alloc(256, 0x41), [identity.recipient]), [identity])).plain.toString("utf8");
    const otherNonce = "0".repeat(64);
    for (const decrypted of [sealedValue, otherNonce, `${plain}\n`, plain.toUpperCase(), plain.slice(0, 63)]) {
      const holderSide = cli(f, decrypted);
      await expect(run(holderSide, "keyholder enroll", ["answer", file])).rejects.toMatchObject({ code: "sealed-enroll-blob-mismatch" });
      expect(existsSync(join(c.io.cwd, "h-oracle01-enroll.nonce"))).toBe(false);
    }
    writeFileSync(`${file}.sig`, sshSign(auth, NS, Buffer.from(started.statement, "utf8")));
    const forged = join(c.io.cwd, "forged.nonce");
    writeFileSync(forged, otherNonce);
    await expect(run(c, "keyholder enroll", ["finish", file, "--nonce", forged])).rejects.toMatchObject({ code: "sealed-enroll-blob-mismatch" });
    expect(f.stores.ops.db.prepare("SELECT consumed_at FROM sealed_enroll_challenge").get()).toEqual({ consumed_at: null });
  });
});

describe("files that exist (review 2c-2, R2)", () => {
  it("start names every taken file before it asks the host, so no challenge is left behind; answer never overwrites", async () => {
    const f = opsFixture({ sealed: SEALED });
    const c = cli(f);
    const pub = join(c.io.cwd, "auth.pub");
    writeFileSync(pub, auth.publicKey);
    writeFileSync(join(c.io.cwd, "h-taken001-enroll.age"), "erfunden");
    writeFileSync(join(c.io.cwd, "h-taken001-enroll.nonce"), "erfunden");
    const args = ["start", "--holder", "h-taken001", "--kind", "always-on", "--recipient", identity.recipient, "--auth-key", pub];
    const refusal = run(c, "keyholder enroll", args);
    await expect(refusal).rejects.toMatchObject({ code: "target-exists" });
    await expect(refusal).rejects.toThrow(/h-taken001-enroll\.age, .*h-taken001-enroll\.nonce already exist.*--out/);
    expect(f.stores.ops.db.prepare("SELECT count(*) AS n FROM sealed_enroll_challenge").get()).toEqual({ n: 0 });

    expect(await run(c, "keyholder enroll", [...args, "--out", tempDir("groundnote-keyholder-out-"), "--json"])).toBe(0);
    const started = JSON.parse(c.out.pop() ?? "") as { challenge_file: string; blob_file: string };
    const holderSide = cli(f, (await decryptBuffer(readFileSync(started.blob_file), [identity])).plain.toString("utf8"));
    const nonce = join(holderSide.io.cwd, "taken.nonce");
    writeFileSync(nonce, "erfunden");
    await expect(run(holderSide, "keyholder enroll", ["answer", started.challenge_file, "--out", nonce])).rejects.toMatchObject({ code: "target-exists" });
    expect(readFileSync(nonce, "utf8")).toBe("erfunden");
  });
});

describe("answer and finish messages (review 2c-2, R6)", () => {
  it("answer refuses a terminal on stdin, and finish says it sent nothing", async () => {
    const f = opsFixture({ sealed: SEALED });
    const started = await start(f, "h-terminal");
    const c = cli(f, await nonceOf(started));
    const file = join(c.io.cwd, "h-terminal-enroll.json");
    writeFileSync(file, started.statement);
    const terminal: Cli = { ...c, io: { ...c.io, stdin: { ...c.io.stdin, isTTY: true } } };
    await expect(run(terminal, "keyholder enroll", ["answer", file])).rejects.toThrow(/from a pipe/);
    expect(existsSync(join(c.io.cwd, "h-terminal-enroll.nonce"))).toBe(false);
    writeFileSync(`${file}.sig`, sshSign(auth, NS, Buffer.from(started.statement, "utf8")));
    const wrong = join(c.io.cwd, "wrong.nonce");
    writeFileSync(wrong, "0".repeat(64));
    const refusal = run(c, "keyholder enroll", ["finish", file, "--nonce", wrong]);
    await expect(refusal).rejects.toThrow(/nothing was sent; remove .*wrong\.nonce/);
    await expect(refusal).rejects.not.toThrow(/written/);
  });
});

describe("pruning (review 2c-2, R4)", () => {
  it("a start removes challenges a day past their expiry and keeps younger ones", async () => {
    const time = clock();
    const f = opsFixture({ sealed: SEALED, now: time.now });
    const old = await start(f, "h-prune001");
    time.advance(ENROLL_TTL_MS + 24 * 60 * 60_000 - 1);
    const young = await start(f, "h-prune002");
    const ids = (): unknown => f.stores.ops.db.prepare("SELECT id FROM sealed_enroll_challenge ORDER BY issued_at").all();
    expect(ids()).toEqual([{ id: old.challenge }, { id: young.challenge }]);
    time.advance(2);
    const third = await start(f, "h-prune003");
    expect(ids()).toEqual([{ id: young.challenge }, { id: third.challenge }]);
  });
});

describe("the steps start prints (review 2c-2, R3)", () => {
  it("names both transfers and one path for every file", async () => {
    const f = opsFixture({ sealed: SEALED });
    const c = cli(f);
    const pub = join(c.io.cwd, "auth.pub");
    writeFileSync(pub, auth.publicKey);
    const out = tempDir("groundnote-keyholder-steps-");
    expect(await run(c, "keyholder enroll", ["start", "--holder", "h-steps001", "--kind", "always-on", "--recipient", identity.recipient, "--auth-key", pub, "--out", out])).toBe(0);
    const text = c.err.join("");
    expect(text).toContain(`1. copy ${join(out, "h-steps001-enroll.json")} and ${join(out, "h-steps001-enroll.age")} to the holder's machine`);
    expect(text).toContain("| groundnote keyholder enroll answer h-steps001-enroll.json");
    expect(text).toContain("answer --out <file>");
    expect(text).toContain("(writes h-steps001-enroll.json.sig)");
    expect(text).toContain(`4. copy h-steps001-enroll.nonce and h-steps001-enroll.json.sig back into ${out}`);
    expect(text).toContain(`finish ${join(out, "h-steps001-enroll.json")} --nonce ${join(out, "h-steps001-enroll.nonce")}`);
  });
});

describe("the challenge file (review 2c-2, R1)", () => {
  it("answer takes only the strict, canonical challenge and shows holder, instance and fingerprints", async () => {
    const f = opsFixture({ sealed: SEALED });
    const started = await start(f, "h-strict01");
    const plain = await nonceOf(started);
    const c = cli(f, plain);
    const parsed = JSON.parse(started.statement) as Record<string, unknown>;
    const variants = { extra: canonicalJson({ ...parsed, note: "erfunden" }), pretty: JSON.stringify(parsed, null, 2), missing: canonicalJson(Object.fromEntries(Object.entries(parsed).filter(([key]) => key !== "instance"))) };
    for (const [name, text] of Object.entries(variants)) {
      const file = join(c.io.cwd, `${name}.json`);
      writeFileSync(file, text);
      await expect(run(c, "keyholder enroll", ["answer", file])).rejects.toThrow(/no enrollment challenge|not JSON/);
      expect(existsSync(join(c.io.cwd, `${name}.nonce`))).toBe(false);
    }
    const file = join(c.io.cwd, "h-strict01-enroll.json");
    writeFileSync(file, started.statement);
    expect(await run(c, "keyholder enroll", ["answer", file, "--json"])).toBe(0);
    expect(JSON.parse(c.out.pop() ?? "")).toEqual({
      challenge: started.challenge, holder: "h-strict01", instance: "example", kind: "always-on",
      recipient_fingerprint: recipientFingerprint(identity.recipient), auth_key_fingerprint: sshFingerprint(auth.publicKey),
      nonce_file: join(c.io.cwd, "h-strict01-enroll.nonce"),
    });
  });
});

describe("keyholder list with the key-holder channel (16.14 4d-1)", () => {
  const PIN = "d".repeat(64);
  const seen = (minutes: number): Date => new Date(FIXTURE_NOW.getTime() + minutes * 60_000);

  function channelView(): KeyholderChannelView {
    const presence = new ChannelPresence();
    const hello = (process: string) => ({ machine: "machine-host-1", process: process.repeat(32), state_id: "e".repeat(32), verify: "off" as const, integrity: "on" as const, release: "on" as const, ...EMPTY_HEAD });
    presence.hello("h-test0002", hello("1"), "10.0.0.9", seen(-3));
    presence.hello("h-test0002", hello("2"), "10.0.0.9", seen(-2));
    presence.hello("h-test0002", hello("1"), "10.0.0.9", seen(-1));
    return { status: { state: "open", listen: "10.0.0.2:8443", spki_sha256: PIN, not_after: "2031-11-11T00:00:00.000Z" }, presence, host: { addresses: ["10.0.0.2"], machine: "machine-host-1" } };
  }

  it("shows the channel and, per holder, what it saw with the doctor signals", async () => {
    const f = opsFixture({ sealed: SEALED, channel: channelView() });
    for (const id of ["h-test0002", "h-test0003"]) {
      const key = id === "h-test0002" ? auth : other;
      f.stores.ops.db.prepare("INSERT INTO key_holder (id, kind, recipient, auth_key, enrolled_at) VALUES (?, 'always-on', ?, ?, ?)").run(id, id === "h-test0002" ? identity.recipient : (await generateKey()).recipient, key.publicKey, FIXTURE_NOW.toISOString());
    }
    const c = cli(f);
    expect(await run(c, "keyholder list", ["--json"])).toBe(0);
    const listed = JSON.parse(c.out.pop() ?? "") as { holders: { id: string; channel: unknown }[]; channel: unknown };
    expect(listed.channel).toEqual({ state: "open", listen: "10.0.0.2:8443", spki_sha256: PIN, not_after: "2031-11-11T00:00:00.000Z" });
    expect(listed.holders.map((h) => [h.id, h.channel])).toEqual([
      ["h-test0002", { last_contact: seen(-1).toISOString(), peer: "10.0.0.9", machine: "machine-host-1", process: "1".repeat(32), state_id: "e".repeat(32), same_machine: "machine-id", duplicate: true, verify: "off", integrity: "on", release: "on", busy: { window: 0, reseal: 0, second_poll: 0 } }],
      ["h-test0003", null],
    ]);
    expect(await run(c, "keyholder list", [])).toBe(0);
    const human = c.err.join("");
    expect(human).toContain(`channel open on 10.0.0.2:8443, TLS key SPKI SHA-256 ${PIN}`);
    expect(human).toContain("same machine as the host (machine-id); two processes alternate; verification off; release on");
    expect(human).toContain("channel   no contact since the service started");
  });

  it("keyholder channel init writes key and certificate once and prints the pin, refusing a second time without --force", async () => {
    const root = join(tempDir("groundnote-channel-init-"), "keys");
    const base = cli(opsFixture());
    const c = { ...base, io: { ...base.io, env: { GROUNDNOTE_KEY_DIR: root } } };
    expect(await run(c, "keyholder channel", ["init", "--json"])).toBe(0);
    const first = JSON.parse(c.out.pop() ?? "") as { directory: string; spki_sha256: string; not_after: string };
    expect(first.directory).toBe(join(root, "channel"));
    expect(first.spki_sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(c.out.join("") + c.err.join("")).not.toContain("PRIVATE KEY");
    await expect(run(c, "keyholder channel", ["init"])).rejects.toMatchObject({ code: "sealed-channel-tls-exists" });
    expect(await run(c, "keyholder channel", ["init", "--force", "--json"])).toBe(0);
    expect((JSON.parse(c.out.pop() ?? "") as { spki_sha256: string }).spki_sha256).not.toBe(first.spki_sha256);
    await expect(run(c, "keyholder channel", ["rotate"])).rejects.toMatchObject({ code: "usage", message: "keyholder channel needs init" });
  });
});

describe("an auth_key a chain shows (review of 4d-1)", () => {
  const WITH_ACME: SealedOps = { ...SEALED, config: { ...SEALED.config, scopes: { acme: { tier: "strict", detection: "off" } } } };

  it("is refused at start when a chain names it as a signer's key or a holder's signing_key", async () => {
    const keys = await chainKeys();
    const f = opsFixture({ sealed: WITH_ACME });
    f.stores.scopes.create("acme");
    await pinEpoch(f.stores.scopes.open("acme"), keys, strictSet(keys, 1));
    for (const key of [keys.online.publicKey, keys.interactiveKey.publicKey]) {
      const response = await f.post("/ops/keyholders/enroll", { holder: "h-test0004", kind: "always-on", recipient: identity.recipient, auth_key: key });
      expect([response.status, await response.json()]).toEqual([409, { error: "sealed-holder-auth-key-in-chain" }]);
    }
    expect(f.stores.ops.db.prepare("SELECT count(*) AS n FROM sealed_enroll_challenge").get()).toEqual({ n: 0 });
  });

  it("is refused at finish when a chain named it after the start", async () => {
    const base = await chainKeys();
    const keys = { ...base, interactiveKey: auth, interactive: recipientEntry("interactive", tagRecipient(), auth.publicKey) };
    const f = opsFixture({ sealed: WITH_ACME });
    f.stores.scopes.create("acme");
    const started = await start(f, "h-test0005");
    await pinEpoch(f.stores.scopes.open("acme"), keys, strictSet(keys, 1));
    expect(await finish(f, started)).toEqual({ status: 409, body: { error: "sealed-holder-auth-key-in-chain" } });
    expect(f.stores.ops.db.prepare("SELECT count(*) AS n FROM key_holder").get()).toEqual({ n: 0 });
  });
});
