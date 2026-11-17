import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { parseConfig } from "../../src/config/file.js";
import { ScopeLockedError } from "../../src/db/scope-store.js";
import type { CommandIo, OpsCall } from "../../src/ops/cli-io.js";
import { SEALED_COMMANDS } from "../../src/ops/cli-sealed.js";
import { CHAIN_EXPORT_FORMAT } from "../../src/ops/cli-sealed-pin.js";
import { VerificationAnswer } from "../../src/ops/doctor/verify-checks.js";
import type { SealedOps } from "../../src/ops/sealed-app.js";
import { nodeReportFs } from "../../src/sealed/integrity-report.js";
import { epochSha256, recipientFingerprint } from "../../src/sealed/chain.js";
import { sshFingerprint } from "../../src/sealed/ssh-signature.js";
import { KEYGEN, recipientEntry, signStatement, sshKey, sshSign, tagRecipient, x25519Recipient, type SshTestKey } from "../helpers/sealed-keys.js";
import { validConfig } from "../support/config.js";
import { tempDir } from "../support/db.js";
import { FIXTURE_NOW, opsFixture, type OpsFixture } from "../support/ops.js";

// `groundnote sealed chain …` over the ops socket (D421). Keys by ssh-keygen in a tmpdir; every value is invented.

interface Cli {
  io: CommandIo;
  err: string[];
  out: string[];
  ops: () => OpsCall;
}

function cli(f: OpsFixture): Cli {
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
    cwd: tempDir("groundnote-sealed-cli-"),
    home: "/nonexistent",
    stdin: { isTTY: false, readAll: () => Promise.resolve(""), readSecret: () => Promise.resolve(""), readLine: () => Promise.resolve("") },
  };
  return { io, out, err, ops: () => call };
}

const chain = (c: Cli, args: string[]): Promise<number> => Promise.resolve((SEALED_COMMANDS["sealed chain"] ?? (() => { throw new Error("sealed chain"); }))(args, c.io, c.ops));

const SEALED: SealedOps = {
  instance: "example",
  keygen: KEYGEN,
  reportFs: nodeReportFs,
  config: { scopes: { acme: { tier: "strict", detection: "off" } }, kinds: { "tax-id": { form: "value", min_tier: "strict" } }, subject_types: ["person", "organisation"], max_document_bytes: 20_971_520, purposes: {}, release: { operation_max_days: 7, auto_wait_s: 20, delivery_ttl_s: 30 } },
};

let online: SshTestKey;
let recovery: SshTestKey;
let interactiveKey: SshTestKey;
let recipients: unknown[];

beforeAll(async () => {
  online = sshKey("ecdsa");
  recovery = sshKey("ed25519");
  interactiveKey = sshKey("ecdsa");
  const interactive = recipientEntry("interactive", tagRecipient(), interactiveKey.publicKey, "h-inter001");
  const offline = recipientEntry("recovery", await x25519Recipient());
  recipients = [
    { holder: interactive.holder, kind: interactive.kind, recipient: interactive.recipient, signing_key: interactive.signing_key },
    { holder: offline.holder, kind: offline.kind, recipient: offline.recipient },
  ];
});

function writeRecipients(c: Cli): string {
  const file = join(c.io.cwd, "recipients.json");
  writeFileSync(file, JSON.stringify({ recipients, signers: [{ key: online.publicKey, role: "online" }, { key: recovery.publicKey, role: "recovery" }] }));
  return file;
}

describe("without the sealed block", () => {
  it("every route answers sealed-off", async () => {
    const f = opsFixture();
    const routes = [f.get("/ops/sealed/acme/chain"), f.post("/ops/sealed/acme/chain/draft", {}), f.post("/ops/sealed/acme/chain", {}), f.post("/ops/sealed/acme/chain/strict/1/confirm", {}), f.get("/ops/sealed/acme/verification")];
    for (const response of await Promise.all(routes)) {
      expect(response.status).toBe(409);
      expect(await response.json()).toEqual({ error: "sealed-off" });
    }
  });

  it("every command fails with sealed-off and writes no file", async () => {
    const c = cli(opsFixture());
    const file = writeRecipients(c);
    writeFileSync(join(c.io.cwd, "acme-strict-1.json"), "{}");
    writeFileSync(join(c.io.cwd, "acme-strict-1.json.sig"), "-----BEGIN SSH SIGNATURE-----\nU1NIU0lH\n-----END SSH SIGNATURE-----\n");
    const before = readdirSync(c.io.cwd).sort();
    for (const args of [["draft", "acme", "--tier", "strict", "--from", file], ["submit", "acme", "acme-strict-1.json"], ["show", "acme"], ["export", "acme"]]) {
      await expect(chain(c, args), args[0]).rejects.toMatchObject({ code: "sealed-off" });
    }
    expect(readdirSync(c.io.cwd).sort()).toEqual(before);
  });

  it("the config parses without the block and with one naming a configured scope only", () => {
    const base = validConfig();
    expect(parseConfig(base).sealed).toBeUndefined();
    const scope = parseConfig(base).scopes[0]?.name ?? "";
    const sealed = { scopes: { [scope]: { tier: "strict" } }, kinds: { "tax-id": { form: "value", min_tier: "strict" } } };
    expect(parseConfig({ ...base, sealed }).sealed).toEqual({ ...sealed, scopes: { [scope]: { tier: "strict", detection: "off" } }, subject_types: ["person", "organisation"], max_document_bytes: 20_971_520, purposes: {}, release: { operation_max_days: 7, auto_wait_s: 20, delivery_ttl_s: 30 } });
    expect(() => parseConfig({ ...base, sealed: { ...sealed, scopes: { "not-configured": { tier: "strict" } } } })).toThrow(/sealed\.scopes\.not-configured/);
    expect(() => parseConfig({ ...base, sealed: { ...sealed, scopes: { [scope]: { tier: "strict", detection: "autonomous" } } } })).toThrow(/config/);
    // The host checks signatures only with the image's ssh-keygen (D420, D421): no key may point it at another file.
    expect(() => parseConfig({ ...base, sealed: { ...sealed, ssh_keygen: "/usr/bin/ssh-keygen" } })).toThrow(/ssh_keygen/);
  });
});

describe("with the sealed block", () => {
  it("refuses a scope outside sealed.scopes", async () => {
    const f = opsFixture({ sealed: SEALED });
    const response = await f.get("/ops/sealed/beta/chain");
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: "sealed-scope-off" });
    const verification = await f.get("/ops/sealed/beta/verification");
    expect(verification.status).toBe(409);
    expect(await verification.json()).toEqual({ error: "sealed-scope-off" });
  });

  it("gives doctor the verification report of a sealed scope, refs only (16.14 4e-1, 4e-1b)", async () => {
    const f = opsFixture({ sealed: SEALED });
    f.stores.scopes.create("acme");
    const response = await f.get("/ops/sealed/acme/verification");
    expect(response.status).toBe(200);
    expect(VerificationAnswer.parse(await response.json())).toEqual({ scope: "acme", unverified: [], failed: [], partly_readable: [], dates_unbound: [], dates_stated: 0 });
  });

  it("answers 503 scope-locked for a locked scope, not an internal error", async () => {
    const f = opsFixture({ sealed: SEALED });
    f.stores.scopes.create("acme");
    vi.spyOn(f.stores.scopes, "open").mockImplementation(() => {
      throw new ScopeLockedError("acme", "quick-check-failed");
    });
    const response = await f.get("/ops/sealed/acme/verification");
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: "scope-locked" });
  });

  it("drafts, stores after the signature, shows the signers' fingerprints and exports the chain as signed", async () => {
    const f = opsFixture({ sealed: SEALED });
    f.stores.scopes.create("acme");
    const c = cli(f);
    expect(await chain(c, ["draft", "acme", "--tier", "strict", "--from", writeRecipients(c)])).toBe(0);
    const drafted = join(c.io.cwd, "acme-strict-1.json");
    const bytes = readFileSync(drafted);
    writeFileSync(`${drafted}.sig`, sshSign(online, "groundnote-sealed-set", bytes));
    expect(await chain(c, ["submit", "acme", "acme-strict-1.json"])).toBe(0);
    await expect(chain(c, ["submit", "acme", "acme-strict-1.json"])).rejects.toMatchObject({ code: "sealed-epoch-not-next" });
    c.err.length = 0;
    expect(await chain(c, ["show", "acme"])).toBe(0);
    const shown = c.err.join("");
    expect(shown).toContain(`signed by online signer ${sshFingerprint(online.publicKey)}`);
    expect(shown).toContain(`recovery ${sshFingerprint(recovery.publicKey)}`);
    expect(shown).toContain("sealing head: strict none, standard none");
    c.err.length = 0;
    expect(await chain(c, ["export", "acme", "--stdout"])).toBe(0);
    expect(JSON.parse(c.out.join("")) as unknown).toMatchObject({ format: CHAIN_EXPORT_FORMAT, instance: "example", scope: "acme" });
    expect(c.err).toEqual([]);
    expect(readdirSync(c.io.cwd)).not.toContain("acme-sealed-chain.json");
    for (const extra of [["--out", "x.json"], ["--json"]]) {
      await expect(chain(c, ["export", "acme", "--stdout", ...extra]), extra[0]).rejects.toThrow("--stdout takes neither --out nor --json");
    }
    expect(await chain(c, ["export", "acme"])).toBe(0);
    const exported = JSON.parse(readFileSync(join(c.io.cwd, "acme-sealed-chain.json"), "utf8")) as { format: string; epochs: { statement: string }[] };
    expect(exported.format).toBe(CHAIN_EXPORT_FORMAT);
    expect(exported.epochs.map((e) => e.statement)).toEqual([bytes.toString("utf8")]);
  });

  it("overwrites no drafted or exported file: target-exists", async () => {
    const f = opsFixture({ sealed: SEALED });
    f.stores.scopes.create("acme");
    const c = cli(f);
    const drafted = join(c.io.cwd, "acme-strict-1.json");
    const exported = join(c.io.cwd, "acme-sealed-chain.json");
    writeFileSync(drafted, "being signed");
    writeFileSync(exported, "being compared");
    await expect(chain(c, ["draft", "acme", "--tier", "strict", "--from", writeRecipients(c)])).rejects.toMatchObject({ code: "target-exists" });
    await expect(chain(c, ["export", "acme"])).rejects.toMatchObject({ code: "target-exists" });
    expect(readFileSync(drafted, "utf8")).toBe("being signed");
    expect(readFileSync(exported, "utf8")).toBe("being compared");
  });

  it("answers scope-unknown for a scope under sealed.scopes without a file, and writes no file", async () => {
    const c = cli(opsFixture({ sealed: SEALED }));
    const file = writeRecipients(c);
    const before = readdirSync(c.io.cwd).sort();
    for (const args of [["draft", "acme", "--tier", "strict", "--from", file], ["show", "acme"], ["export", "acme"]]) {
      await expect(chain(c, args), args[0]).rejects.toMatchObject({ code: "scope-unknown" });
    }
    expect(readdirSync(c.io.cwd).sort()).toEqual(before);
  });

  it("answers validation-failed for a draft without recipients and a submit without a signature, and stores nothing", async () => {
    const f = opsFixture({ sealed: SEALED });
    f.stores.scopes.create("acme");
    const c = cli(f);
    const empty = join(c.io.cwd, "empty.json");
    writeFileSync(empty, JSON.stringify({ signers: [] }));
    await expect(chain(c, ["draft", "acme", "--tier", "strict", "--from", "empty.json"])).rejects.toMatchObject({ code: "validation-failed" });
    writeFileSync(join(c.io.cwd, "acme-strict-1.json"), "{}");
    writeFileSync(join(c.io.cwd, "acme-strict-1.json.sig"), "");
    await expect(chain(c, ["submit", "acme", "acme-strict-1.json"])).rejects.toMatchObject({ code: "validation-failed" });
    expect((f.stores.scopes.open("acme").prepare("SELECT count(*) AS n FROM sealed_recipient_set").get() as { n: number }).n).toBe(0);
  });
});

describe("confirm and rebase over the ops socket (D423)", () => {
  /** Drafts epoch `epoch` of the strict chain (with `--rebase` if given), signs it with `key` and submits it. */
  async function storeStrict(c: Cli, epoch: number, key: SshTestKey, rebase: string[] = []): Promise<string> {
    expect(await chain(c, ["draft", "acme", "--tier", "strict", "--from", writeRecipients(c), ...rebase])).toBe(0);
    const drafted = join(c.io.cwd, `acme-strict-${String(epoch)}.json`);
    const text = readFileSync(drafted, "utf8");
    writeFileSync(`${drafted}.sig`, sshSign(key, "groundnote-sealed-set", Buffer.from(text, "utf8")));
    expect(await chain(c, ["submit", "acme", `acme-strict-${String(epoch)}.json`])).toBe(0);
    return text;
  }

  function confirmBody(text: string, epoch: number, at: string): { statement: string; signature: string } {
    const statement = { v: 1, instance: "example", scope: "acme", tier: "strict", epoch, set_sha256: epochSha256(text), holder: "h-inter001", at };
    const signed = signStatement(interactiveKey, "groundnote-sealed-pin", statement);
    return { statement: Buffer.from(signed.bytes).toString("utf8"), signature: signed.signature };
  }

  it("answers 400 for tier and epoch, 404 for an unknown epoch, 409 for the time and a second confirmation, 201 with recordWrite", async () => {
    const f = opsFixture({ sealed: SEALED });
    f.stores.scopes.create("acme");
    const c = cli(f);
    const one = await storeStrict(c, 1, online);
    const good = confirmBody(one, 1, FIXTURE_NOW.toISOString());
    for (const target of ["loose/1", "strict/0", "strict/x"]) {
      const response = await f.post(`/ops/sealed/acme/chain/${target}/confirm`, good);
      expect(response.status, target).toBe(400);
      expect(await response.json()).toMatchObject({ error: "validation-failed" });
    }
    const unknown = await f.post("/ops/sealed/acme/chain/strict/9/confirm", good);
    expect([unknown.status, await unknown.json()]).toEqual([404, { error: "sealed-epoch-unknown" }]);
    const early = await f.post("/ops/sealed/acme/chain/strict/1/confirm", confirmBody(one, 1, "2026-11-05T11:00:00.000Z"));
    expect([early.status, await early.json()]).toEqual([409, { error: "sealed-pin-confirm-time" }]);
    const writes = vi.spyOn(f.stores.scopes, "recordWrite");
    const stored = await f.post("/ops/sealed/acme/chain/strict/1/confirm", good);
    expect([stored.status, await stored.json()]).toEqual([201, { scope: "acme", tier: "strict", epoch: 1, holder: "h-inter001" }]);
    expect(writes).toHaveBeenCalledWith("acme");
    const again = await f.post("/ops/sealed/acme/chain/strict/1/confirm", good);
    expect([again.status, await again.json()]).toEqual([409, { error: "sealed-pin-confirm-exists" }]);
  });

  it("drafts a rebase, shows voided and confirming holders, and exports the confirmations", async () => {
    const f = opsFixture({ sealed: SEALED });
    f.stores.scopes.create("acme");
    const c = cli(f);
    const one = await storeStrict(c, 1, online);
    expect((await f.post("/ops/sealed/acme/chain/strict/1/confirm", confirmBody(one, 1, FIXTURE_NOW.toISOString()))).status).toBe(201);
    await storeStrict(c, 2, online);
    for (const bad of ["x", "01", "1.5", "1e3", "1234567890"]) {
      await expect(chain(c, ["draft", "acme", "--tier", "strict", "--from", writeRecipients(c), "--rebase", bad]), bad).rejects.toThrow(/--rebase needs/);
    }
    const three = await storeStrict(c, 3, recovery, ["--rebase", "1"]);
    expect(JSON.parse(three)).toMatchObject({ epoch: 3, supersedes: { base: 1, base_sha256: epochSha256(one) } });
    c.err.length = 0;
    expect(await chain(c, ["show", "acme"])).toBe(0);
    const shown = c.err.join("");
    expect(shown).toContain("voided by epoch 3");
    expect(shown).toContain("confirmed by: h-inter001");
    expect(shown).toContain("confirmed by: none");
    expect(shown).toContain("sealing head: strict epoch 3, standard none");
    expect(((await (await f.get("/ops/sealed/acme/chain")).json()) as { sealing_head: unknown }).sealing_head).toEqual({ strict: 3, standard: null });
    expect(await chain(c, ["export", "acme"])).toBe(0);
    const exported = JSON.parse(readFileSync(join(c.io.cwd, "acme-sealed-chain.json"), "utf8")) as { epochs: { confirmations: { statement: string; signature: string }[] }[] };
    expect(exported.epochs.map((e) => e.confirmations.length)).toEqual([1, 0, 0]);
    expect(Object.keys(exported.epochs[0]?.confirmations[0] ?? {}).sort()).toEqual(["signature", "statement"]);
  });
});

describe("sealed chain show (D424)", () => {
  /** Drafts the next epoch of `tier` from `recipients` (and `signers` for strict), signs it with `key` and submits it. */
  async function store(c: Cli, tier: "strict" | "standard", epoch: number, key: SshTestKey, body: Record<string, unknown>): Promise<void> {
    const from = join(c.io.cwd, `from-${tier}-${String(epoch)}.json`);
    writeFileSync(from, JSON.stringify(body));
    expect(await chain(c, ["draft", "acme", "--tier", tier, "--from", from])).toBe(0);
    const drafted = join(c.io.cwd, `acme-${tier}-${String(epoch)}.json`);
    writeFileSync(`${drafted}.sig`, sshSign(key, "groundnote-sealed-set", readFileSync(drafted)));
    expect(await chain(c, ["submit", "acme", `acme-${tier}-${String(epoch)}.json`])).toBe(0);
  }

  it("shows every holder's signing key, a swapped key under CHANGES, a standard epoch's old signers and an unreadable statement", async () => {
    const f = opsFixture({ sealed: { ...SEALED, config: { ...SEALED.config, scopes: { acme: { tier: "standard", detection: "off" } } } } });
    f.stores.scopes.create("acme");
    const c = cli(f);
    const online2 = sshKey("ecdsa");
    const swappedKey = sshKey("ecdsa");
    const [holder, offline] = recipients as [{ signing_key: string; recipient: string }, unknown];
    await store(c, "strict", 1, online, { recipients, signers: [{ key: online.publicKey, role: "online" }, { key: recovery.publicKey, role: "recovery" }] });
    const always = recipientEntry("always-on", tagRecipient(), sshKey("ed25519").publicKey);
    const alwaysOn = { holder: always.holder, kind: always.kind, recipient: always.recipient, signing_key: always.signing_key };
    await store(c, "standard", 1, online, { recipients: [...recipients, alwaysOn] });
    await store(c, "strict", 2, recovery, { recipients, signers: [{ key: online2.publicKey, role: "online" }, { key: recovery.publicKey, role: "recovery" }] });
    await store(c, "standard", 2, recovery, { recipients: [{ ...holder, signing_key: swappedKey.publicKey }, offline, alwaysOn] });
    c.err.length = 0;
    expect(await chain(c, ["show", "acme"])).toBe(0);
    const shown = c.err.join("");
    expect(shown).toContain(`h-inter001 ${recipientFingerprint(holder.recipient)} signing key ${sshFingerprint(interactiveKey.publicKey)}`);
    const standard2 = shown.slice(shown.indexOf("standard epoch 2,"));
    expect(standard2).toContain(`  old signers:\n    online   ${sshFingerprint(online.publicKey)}\n`);
    expect(standard2).toContain(`  new signers:\n    online   ${sshFingerprint(online2.publicKey)}\n`);
    expect(standard2).toContain(`  CHANGES:\n    ! changed signing key of h-inter001 ${sshFingerprint(interactiveKey.publicKey)} -> ${sshFingerprint(swappedKey.publicKey)}\n`);
    const broken: Cli = {
      ...c,
      ops: () => async (method, target, body) => {
        const answer = await c.ops()(method, target, body);
        for (const epoch of (answer.body as { epochs: { statement: string }[] }).epochs) epoch.statement = "not a statement";
        return answer;
      },
    };
    c.err.length = 0;
    expect(await chain(broken, ["show", "acme"])).toBe(0);
    expect(c.err.join("")).toContain("  the stored statement does not parse: compare nothing from it\n");
  });
});

