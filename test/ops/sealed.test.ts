import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { parseConfig } from "../../src/config/file.js";
import type { CommandIo, OpsCall } from "../../src/ops/cli-io.js";
import { CHAIN_EXPORT_FORMAT, SEALED_COMMANDS } from "../../src/ops/cli-sealed.js";
import type { SealedOps } from "../../src/ops/sealed-app.js";
import { sshFingerprint } from "../../src/sealed/ssh-signature.js";
import { KEYGEN, recipientEntry, sshKey, sshSign, tagRecipient, x25519Recipient, type SshTestKey } from "../helpers/sealed-keys.js";
import { validConfig } from "../support/config.js";
import { tempDir } from "../support/db.js";
import { opsFixture, type OpsFixture } from "../support/ops.js";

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
    stdin: { isTTY: false, readAll: () => Promise.resolve(""), readSecret: () => Promise.resolve("") },
  };
  return { io, out, err, ops: () => call };
}

const chain = (c: Cli, args: string[]): Promise<number> => Promise.resolve((SEALED_COMMANDS["sealed chain"] ?? (() => { throw new Error("sealed chain"); }))(args, c.io, c.ops));

const SEALED: SealedOps = {
  instance: "example",
  keygen: KEYGEN,
  config: { scopes: { acme: { tier: "strict", detection: "off" } }, kinds: { "tax-id": { form: "value", min_tier: "strict" } } },
};

let online: SshTestKey;
let recovery: SshTestKey;
let recipients: unknown[];

beforeAll(async () => {
  online = sshKey("ecdsa");
  recovery = sshKey("ed25519");
  const interactive = recipientEntry("interactive", tagRecipient(), sshKey("ecdsa").publicKey, "h-inter001");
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
    for (const response of [await f.get("/ops/sealed/acme/chain"), await f.post("/ops/sealed/acme/chain/draft", {}), await f.post("/ops/sealed/acme/chain", {})]) {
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
    expect(parseConfig({ ...base, sealed }).sealed).toEqual({ ...sealed, scopes: { [scope]: { tier: "strict", detection: "off" } } });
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
