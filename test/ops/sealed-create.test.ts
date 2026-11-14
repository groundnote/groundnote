import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { encryptToRecipients, generateKey } from "../../src/keys/age.js";
import { canonicalJson, encryptionRecipients, epochSha256 } from "../../src/sealed/chain.js";
import { spawnRunner } from "../../src/backup/runner.js";
import { sealedCreate } from "../../src/ops/cli-sealed-create.js";
import { CommandError, type CommandIo } from "../../src/ops/cli-io.js";
import { sealingHead, submitEpoch } from "../../src/sealed/chain-store.js";
import { sealEnvelope } from "../../src/sealed/envelope.js";
import type { RecipientSet } from "../../src/sealed/statements.js";
import { seedEntity } from "../graph/support.js";
import { NOW, tempDir } from "../support/db.js";
import { signStatement, sshKey, sshSign } from "../helpers/sealed-keys.js";
import { CHAIN_CTX, chainKeys, pinEpoch, standardSet, strictSet, type ChainKeys } from "../support/sealed-chain.js";
import { accessApp, AUD, body, type AppFixture } from "../http/fixture.js";
import { run, stdinOf, URL_BASE } from "./support/cli-harness.js";

// `groundnote sealed create` and the client path of `POST /v1/sealed` (architecture.md §16.13 3e). The value is invented.

const VALUE = "ERFUNDEN-CLIENTWERT-4417";
const ANNA = "anna@example.org";
const SEALED = { scopes: { acme: { tier: "standard" } }, kinds: { "tax-id": { form: "value", min_tier: "strict" } } };

let keys: ChainKeys;
beforeAll(async () => {
  keys = await chainKeys();
});

const open: AppFixture[] = [];
afterEach(() => {
  for (const f of open.splice(0)) f.close();
});

interface Host {
  f: AppFixture;
  entity: string;
  jwt: string;
  bodies: string[];
  fetchApp: typeof fetch;
}

async function host(sealed: unknown = SEALED, pinned = true): Promise<Host> {
  const f = await accessApp(["acme", "beta"], sealed === null ? {} : { config: { sealed } });
  f.person(ANNA, ["acme", "beta"], ["read", "sealed-write"]);
  open.push(f);
  const db = f.stores.scopes.open("acme");
  const entity = seedEntity(db, { name: "Erika Beispiel", type: "person", status: "active" });
  if (pinned) await pinEpoch(db, keys, strictSet(keys, 1, { "tax-id": "strict" }));
  const jwt = await f.sign({ email: ANNA }, { aud: AUD.api });
  const bodies: string[] = [];
  const fetchApp: typeof fetch = (input, init) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    if (typeof init?.body === "string") bodies.push(init.body);
    return Promise.resolve(f.app.request(`${url.pathname}${url.search}`, init));
  };
  return { f, entity, jwt, bodies, fetchApp };
}

/** A pin store as `sealed chain pin` leaves it: 0700 directories, one 0600 line per pinned epoch. */
function pinStore(lines: { set: RecipientSet }[]): string {
  const root = tempDir("groundnote-pins-");
  const dir = join(root, "inst-a", "acme");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (const tier of ["strict", "standard"] as const) {
    const own = lines.filter(({ set }) => set.tier === tier);
    if (own.length > 0) writeFileSync(join(dir, `${tier}.jsonl`), own.map(({ set }) => `${JSON.stringify({ tier, epoch: set.epoch, sha256: epochSha256(canonicalJson(set)), set })}\n`).join(""), { mode: 0o600 });
  }
  return root;
}

function create(h: Host, root: string, extra: string[] = []) {
  const argv = ["sealed", "create", "--scope", "acme", "--kind", "tax-id", "--subject", `entity/${h.entity}`, "--instance", "inst-a", "--pin-dir", root, "--json", ...extra];
  return { argv, result: run(argv, { env: { GROUNDNOTE_URL: URL_BASE, GROUNDNOTE_API_ACCESS_JWT: h.jwt }, fetch: h.fetchApp, stdin: stdinOf(`${VALUE}\n`) }) };
}

function count(h: Host): unknown {
  return h.f.stores.scopes.open("acme").prepare("SELECT count(*) AS n FROM sealed_entry").get();
}

function filesUnder(dir: string): string[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true }).flatMap((e) => (e.isFile() ? [join(e.parentPath, e.name)] : []));
}

/** Posts a client blob built here, so the host's checks see exactly what a faulty or hostile client would send. */
async function postBlob(h: Host, blob: Buffer, change: Record<string, unknown> = {}): Promise<Response> {
  const request = { scope: "acme", kind: "tax-id", subject: { type: "entity", ref: `entity/${h.entity}` }, sid: "s0001", epoch: 1, form: "value", blob: blob.toString("base64"), ...change };
  return h.f.app.request("/v1/sealed", { method: "POST", headers: { "cf-access-jwt-assertion": h.jwt, "content-type": "application/json" }, body: JSON.stringify(request) });
}

function headOf(h: Host) {
  const head = sealingHead(h.f.stores.scopes.open("acme")).strict;
  if (head === undefined) throw new Error("no strict head");
  return head;
}

function envelope(h: Host, sid = "s0001"): Buffer {
  return sealEnvelope({ v: 1, scope: "acme", sid, version: 1, kind: "tax-id", subject: { type: "entity", ref: `entity/${h.entity}` }, form: "value", value: VALUE });
}

describe("groundnote sealed create", () => {
  it("seals on the client: origin client, size_bucket from the payload, the value in no argument, answer, log, body or file", async () => {
    const h = await host();
    const root = pinStore([{ set: strictSet(keys, 1, { "tax-id": "strict" }) }]);
    const { argv, result } = create(h, root);
    const r = await result;
    expect([r.code, r.err]).toEqual([0, ""]);
    expect(JSON.parse(r.out)).toMatchObject({ ref: "groundnote:sealed/acme/s0001@1", origin: "client", tier: "strict", status: "pending" });
    const db = h.f.stores.scopes.open("acme");
    expect(db.prepare("SELECT e.origin, v.size_bucket, b.epoch FROM sealed_entry e JOIN sealed_version v ON v.entry_id = e.id JOIN sealed_blob b ON b.entry_id = e.id").get()).toEqual({ origin: "client", size_bucket: 256, epoch: 1 });
    expect(argv.join(" ")).not.toContain(VALUE);
    for (const text of [r.out, r.err, h.f.logs.join("\n"), ...h.bodies]) expect(text).not.toContain(VALUE);
    for (const file of filesUnder(root)) expect(readFileSync(file, "utf8")).not.toContain(VALUE);
  });

  it("stops with sealed-pin-behind when the host's head is ahead of the pin, and seals nothing", async () => {
    const h = await host();
    const r = await create(h, pinStore([])).result;
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/^sealed-pin-behind: .*sealed chain pin/);
    expect(count(h)).toEqual({ n: 0 });
  });

  it("raises the alarm sealed-chain-fork with exit 3 for another hash under the pinned epoch", async () => {
    const h = await host();
    const r = await create(h, pinStore([{ set: strictSet(keys, 1) }])).result;
    expect(r.code).toBe(3);
    expect(r.err).toContain("ALARM sealed-chain-fork");
    expect(JSON.parse(r.out)).toMatchObject({ error: "sealed-chain-fork" });
    expect(count(h)).toEqual({ n: 0 });
  });

  it("raises the alarm sealed-host-behind-pin with exit 3 when the host's head is older than the pin", async () => {
    const h = await host();
    const root = pinStore([{ set: strictSet(keys, 1, { "tax-id": "strict" }) }, { set: strictSet(keys, 2, { "tax-id": "strict" }) }]);
    const r = await create(h, root).result;
    expect(r.code).toBe(3);
    expect(r.err).toContain("ALARM sealed-host-behind-pin");
    expect(count(h)).toEqual({ n: 0 });
  });

  it("raises the alarm sealed-host-below-floor with exit 3 when the host offers standard for a kind the pin floors, and sends nothing", async () => {
    // A host whose kind lacks the strict min_tier and whose strict head floors nothing offers its standard head; the
    // strict epoch the CLI pinned floors the kind.
    const h = await host({ scopes: { acme: { tier: "standard" } }, kinds: { "tax-id": { form: "value" } } }, false);
    const db = h.f.stores.scopes.open("acme");
    await pinEpoch(db, keys, strictSet(keys, 1));
    await pinEpoch(db, keys, standardSet(keys, 1, 1));
    const root = pinStore([{ set: strictSet(keys, 1, { "tax-id": "strict" }) }, { set: standardSet(keys, 1, 1) }]);
    const sent: string[] = [];
    const fetchApp: typeof fetch = (input, init) => {
      sent.push(init?.method ?? "GET");
      return h.fetchApp(input, init);
    };
    const r = await run(create(h, root).argv, { env: { GROUNDNOTE_URL: URL_BASE, GROUNDNOTE_API_ACCESS_JWT: h.jwt }, fetch: fetchApp, stdin: stdinOf(VALUE) });
    expect(r.code).toBe(3);
    expect(r.err).toContain("ALARM sealed-host-below-floor");
    expect(JSON.parse(r.out)).toMatchObject({ error: "sealed-host-below-floor" });
    expect(sent).toEqual(["GET"]);
    expect(count(h)).toEqual({ n: 0 });
    expect(r.out + r.err).not.toContain(VALUE);
  });

  it("refuses a value as an argument", async () => {
    const h = await host();
    const { result } = create(h, pinStore([]), [VALUE]);
    const r = await result;
    expect(r.code).toBe(2);
    expect(h.bodies).toEqual([]);
  });
});

describe("the client path of POST /v1/sealed and GET /v1/sealed/:scope/next", () => {
  it("answers next with sid, tier, epoch and set hash", async () => {
    const h = await host();
    const response = await h.f.app.request("/v1/sealed/acme/next?kind=tax-id", { headers: { "cf-access-jwt-assertion": h.jwt } });
    expect(await body(response)).toEqual({ sid: "s0001", tier: "strict", epoch: 1, set_sha256: headOf(h).sha256 });
  });

  it("answers sealed-off without the sealed block and sealed-scope-off outside sealed.scopes", async () => {
    const off = await host(null, false);
    const next = await off.f.app.request("/v1/sealed/acme/next?kind=tax-id", { headers: { "cf-access-jwt-assertion": off.jwt } });
    expect([next.status, (await body(next)).error]).toEqual([409, "sealed-off"]);
    const post = await postBlob(off, Buffer.from("age"));
    expect([post.status, (await body(post)).error]).toEqual([409, "sealed-off"]);
    const h = await host();
    const beta = await h.f.app.request("/v1/sealed/beta/next?kind=tax-id", { headers: { "cf-access-jwt-assertion": h.jwt } });
    expect([beta.status, (await body(beta)).error]).toEqual([409, "sealed-scope-off"]);
  });

  it("refuses a stanza too many, a wrong epoch, a moved sid and a wrong padding without a write", async () => {
    const h = await host();
    const head = headOf(h);
    const extra = (await generateKey()).recipient;
    const cases: [Buffer, Record<string, unknown>, number, string][] = [
      [await encryptToRecipients(envelope(h), [...encryptionRecipients(head), extra]), {}, 400, "sealed-blob-stanza-count"],
      [await encryptToRecipients(envelope(h), encryptionRecipients(head)), { epoch: 2 }, 409, "sealed-epoch-not-head"],
      [await encryptToRecipients(envelope(h, "s0002"), encryptionRecipients(head)), { sid: "s0002" }, 409, "sealed-entry-moved"],
      [await encryptToRecipients(envelope(h).subarray(0, 255), encryptionRecipients(head)), {}, 400, "sealed-blob-padding"],
    ];
    for (const [blob, change, status, code] of cases) {
      const response = await postBlob(h, blob, change);
      expect([response.status, (await body(response)).error], code).toEqual([status, code]);
    }
    expect(count(h)).toEqual({ n: 0 });
    const sealed = await postBlob(h, await encryptToRecipients(envelope(h), encryptionRecipients(head)));
    expect(sealed.status).toBe(201);
  });
});

describe("sealed create at its edges (review of 3e)", () => {
  function argvWith(root: string, subject: string): string[] {
    return ["sealed", "create", "--scope", "acme", "--kind", "tax-id", "--subject", subject, "--instance", "inst-a", "--pin-dir", root, "--json"];
  }

  function cli(h: Host, argv: string[]) {
    return run(argv, { env: { GROUNDNOTE_URL: URL_BASE, GROUNDNOTE_API_ACCESS_JWT: h.jwt }, fetch: h.fetchApp, stdin: stdinOf(VALUE) });
  }

  it("refuses a subject without entity/ or a system, with an empty system or key, before any request", async () => {
    const h = await host();
    const root = pinStore([{ set: strictSet(keys, 1, { "tax-id": "strict" }) }]);
    for (const subject of [h.entity, "acme-e0042", ":crm-4711", "crm:", "entity/", "entity/:x"]) {
      const r = await cli(h, argvWith(root, subject));
      expect([r.code, r.err.split("\n")[0]], subject).toEqual([2, "usage: --subject entity/<id> or <system>:<key> is required"]);
    }
    expect(h.bodies).toEqual([]);
    expect(count(h)).toEqual({ n: 0 });
  });

  it("ends with exit 1 and sends no POST on an empty chain: next answers 409 sealed-no-sealing-head", async () => {
    const h = await host(SEALED, false);
    const next = await h.f.app.request("/v1/sealed/acme/next?kind=tax-id", { headers: { "cf-access-jwt-assertion": h.jwt } });
    expect([next.status, (await body(next)).error]).toEqual([409, "sealed-no-sealing-head"]);
    const r = await create(h, pinStore([{ set: strictSet(keys, 1, { "tax-id": "strict" }) }])).result;
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/^sealed-no-sealing-head: /);
    expect(h.bodies).toEqual([]);
  });

  it("raises no alarm for a strict epoch 1 the CLI pinned and the host holds without a holder's confirmation", async () => {
    const h = await host(SEALED, false);
    const db = h.f.stores.scopes.open("acme");
    const set = strictSet(keys, 1, { "tax-id": "strict" });
    const stored = await submitEpoch({ db, ctx: CHAIN_CTX, scopeTier: "standard", signed: signStatement(keys.online, "groundnote-sealed-set", set), now: new Date("2026-11-10T10:01:00Z") });
    expect(stored.ok).toBe(true);
    const r = await create(h, pinStore([{ set }])).result;
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/^sealed-no-sealing-head: /);
    expect(r.err).not.toContain("ALARM");
    expect(h.bodies).toEqual([]);
  });

  it("stops with sealed-pin-behind when the pin directory does not exist at all", async () => {
    const h = await host();
    const r = await create(h, join(tempDir("groundnote-pins-"), "nie-angelegt")).result;
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/^sealed-pin-behind: .*the pin is empty/);
    expect(h.bodies).toEqual([]);
  });

  it("answers 403 on next for a grant without sealed-write", async () => {
    const h = await host();
    h.f.person("berta@example.org", ["acme"], ["read"]);
    const jwt = await h.f.sign({ email: "berta@example.org" }, { aud: AUD.api });
    const response = await h.f.app.request("/v1/sealed/acme/next?kind=tax-id", { headers: { "cf-access-jwt-assertion": jwt } });
    expect(response.status).toBe(403);
  });

  it("answers sealed-scope-off on the client POST and points a document_date of a value at document_date", async () => {
    const h = await host();
    const blob = await encryptToRecipients(envelope(h), encryptionRecipients(headOf(h)));
    const beta = await postBlob(h, blob, { scope: "beta" });
    expect([beta.status, (await body(beta)).error]).toEqual([409, "sealed-scope-off"]);
    const dated = await postBlob(h, blob, { document_date: "2026-11-01" });
    expect([dated.status, await body(dated)]).toEqual([400, { error: "validation-failed", issues: [{ path: ["document_date"], code: "custom" }] }]);
    expect(count(h)).toEqual({ n: 0 });
  });
});

describe("sealed create with signed days (16.14 4e-1b)", () => {
  // An ed25519 test signer: the recovery signer of the pinned strict epoch. The host runs on the real clock, since the
  // CLI dates its statement by its own; the token outlives the fixture's NOW.
  const DATED = { scopes: { acme: { tier: "standard" } }, kinds: { "tax-id": { form: "value", min_tier: "strict", valid_until: true }, contract: { form: "document", min_tier: "strict" } } };

  type DatedHost = Host & { root: string; home: string };

  async function datedHost(): Promise<DatedHost> {
    const f = await accessApp(["acme"], { config: { instance: "inst-a", sealed: DATED }, now: () => new Date() });
    f.person(ANNA, ["acme"], ["read", "sealed-write"]);
    open.push(f);
    const db = f.stores.scopes.open("acme");
    const entity = seedEntity(db, { name: "Erika Beispiel", type: "person", status: "active" });
    await pinEpoch(db, keys, strictSet(keys, 1, { "tax-id": "strict" }));
    const shift = Math.floor((Date.now() - NOW.getTime()) / 1000);
    const jwt = await f.sign({ email: ANNA }, { aud: AUD.api, issuedAtInS: shift - 60, expiresInS: shift + 3600 });
    const fetchApp: typeof fetch = (input, init) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      return Promise.resolve(f.app.request(`${url.pathname}${url.search}`, init));
    };
    return { f, entity, jwt, bodies: [], fetchApp, root: pinStore([{ set: strictSet(keys, 1, { "tax-id": "strict" }) }]), home: tempDir("groundnote-signer-home-") };
  }

  function dated(h: DatedHost, extra: string[], env: Record<string, string> = {}) {
    const argv = ["sealed", "create", "--scope", "acme", "--kind", "tax-id", "--subject", `entity/${h.entity}`, "--instance", "inst-a", "--pin-dir", h.root, "--json", ...extra];
    return run(argv, { env: { GROUNDNOTE_URL: URL_BASE, GROUNDNOTE_API_ACCESS_JWT: h.jwt, ...env }, fetch: h.fetchApp, home: h.home, stdin: stdinOf(`${VALUE}\n`) });
  }

  function datesRows(h: Host): unknown {
    return h.f.stores.scopes.open("acme").prepare("SELECT count(*) AS n FROM sealed_version_dates").get();
  }

  it("signs the days of a value, shows them from the signed bytes and stores the version with its row", async () => {
    const h = await datedHost();
    const r = await dated(h, ["--valid-until", "2027-01-31", "--key", keys.recovery.path]);
    expect([r.code, r.err]).toEqual([0, "signing the days of acme/s0001@1 (instance inst-a): valid_until 2027-01-31, document_date none, strict epoch 1\n"]);
    expect(datesRows(h)).toEqual({ n: 1 });
    const row = h.f.stores.scopes.open("acme").prepare("SELECT statement FROM sealed_version_dates").get() as { statement: string };
    expect(JSON.parse(row.statement)).toMatchObject({ instance: "inst-a", scope: "acme", sid: "s0001", n: 1, strict_epoch: 1, valid_until: "2027-01-31", document_date: null });
    expect(row.statement).not.toContain(VALUE);
  });

  it("signs the document date of a document sent as multipart", async () => {
    const h = await datedHost();
    const file = join(tempDir("groundnote-doc-"), "vertrag.pdf");
    writeFileSync(file, "erfundener Vertrag");
    const argv = ["sealed", "create", "--scope", "acme", "--kind", "contract", "--subject", `entity/${h.entity}`, "--instance", "inst-a", "--pin-dir", h.root, "--json", "--file", file, "--media-type", "application/pdf", "--document-date", "2026-10-01", "--key", `${keys.recovery.path}.pub`];
    const r = await run(argv, { env: { GROUNDNOTE_URL: URL_BASE, GROUNDNOTE_API_ACCESS_JWT: h.jwt }, fetch: h.fetchApp, home: h.home });
    expect([r.code, r.err.split("\n")[0]]).toEqual([0, "signing the days of acme/s0001@1 (instance inst-a): valid_until none, document_date 2026-10-01, strict epoch 1"]);
    expect(datesRows(h)).toEqual({ n: 1 });
  });

  it("seals an undated value without a key and without a row", async () => {
    const h = await datedHost();
    const r = await dated(h, []);
    expect([r.code, r.err, datesRows(h)]).toEqual([0, "", { n: 0 }]);
  });

  it("refuses a day without --key, --key without a day, a key outside the pinned strict epoch and an SSH session before the host is asked", async () => {
    const h = await datedHost();
    const results = [
      await dated(h, ["--valid-until", "2027-01-31"]),
      await dated(h, ["--key", keys.recovery.path]),
      await dated(h, ["--ssh-keygen", "/usr/bin/ssh-keygen"]),
      await dated(h, ["--valid-until", "2027-01-31", "--key", keys.interactiveKey.path]),
      await dated(h, ["--valid-until", "2027-01-31", "--key", keys.recovery.path], { SSH_CONNECTION: "192.0.2.1 50000 192.0.2.2 22" }),
    ];
    expect(results.map((r) => [r.code, r.err.split(":")[0], r.calls.length])).toEqual([[2, "usage", 0], [2, "usage", 0], [2, "usage", 0], [1, "sealed-operation-signer", 0], [1, "sealed-op-forwarded-agent", 0]]);
    expect(count(h)).toEqual({ n: 0 });
  });

  it("checks the signature against the pinned strict epoch and sends nothing when it does not hold", async () => {
    const h = await datedHost();
    const methods: string[] = [];
    const io: CommandIo = {
      env: { GROUNDNOTE_URL: URL_BASE, GROUNDNOTE_API_ACCESS_JWT: h.jwt },
      stdout: () => undefined,
      stderr: () => undefined,
      fetch: (input, init) => {
        methods.push(init?.method ?? "GET");
        return h.fetchApp(input, init);
      },
      runner: spawnRunner,
      cwd: tempDir("groundnote-cli-cwd-"),
      home: h.home,
      stdin: stdinOf(`${VALUE}\n`),
    };
    // A real signature by a signer of the pin, over other bytes: only the CLI's own check can catch it.
    const wrong = (_keygen: string, _keyFile: string, namespace: string): Promise<string> => Promise.resolve(sshSign(keys.recovery, namespace, Buffer.from("andere Bytes")));
    const argv = ["--scope", "acme", "--kind", "tax-id", "--subject", `entity/${h.entity}`, "--instance", "inst-a", "--pin-dir", h.root, "--valid-until", "2027-01-31", "--key", keys.recovery.path];
    const refused = await sealedCreate(argv, io, wrong).catch((error: unknown) => error);
    expect(refused instanceof CommandError ? refused.code : refused).toBe("sealed-signature-invalid");
    expect(methods).toEqual(["GET"]);
    expect(count(h)).toEqual({ n: 0 });
  });

  it("sends nothing when the key file's halves differ: ssh-keygen refuses to sign, before the POST", async () => {
    const h = await datedHost();
    // The public half names the signer, the private half is another key; the CLI's own check after signing (verifyScopeStatement)
    // is unreachable with the real ssh-keygen, which refuses such a pair itself.
    const key = join(tempDir("groundnote-wrong-key-"), "id");
    writeFileSync(key, readFileSync(sshKey("ed25519").path), { mode: 0o600 });
    writeFileSync(`${key}.pub`, `${keys.recovery.publicKey}\n`);
    const methods: string[] = [];
    const fetchApp = h.fetchApp;
    h.fetchApp = (input, init) => {
      methods.push(init?.method ?? "GET");
      return fetchApp(input, init);
    };
    const r = await dated(h, ["--valid-until", "2027-01-31", "--key", key]);
    expect([r.code, r.err.split("\n")[1]?.split(":")[0], methods]).toEqual([1, "sealed-op-sign-failed", ["GET"]]);
    expect(count(h)).toEqual({ n: 0 });
  });

  describe("its own days pinned and the --json line of every end (16.14 4e-4)", () => {
    const REF = "groundnote:sealed/acme/s0001@1";

    function pins(h: DatedHost): unknown[] {
      const file = join(h.root, "inst-a", "acme", "dates.jsonl");
      return existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").map((line) => JSON.parse(line) as unknown) : [];
    }

    function storedStatement(h: Host): string {
      return (h.f.stores.scopes.open("acme").prepare("SELECT statement FROM sealed_version_dates").get() as { statement: string }).statement;
    }

    /** The host's answers, the POST's changed by `change`, so the CLI sees a host that stored one thing and answered another. */
    function answering(h: DatedHost, change: (answer: Record<string, unknown>) => Record<string, unknown>): void {
      const fetchApp = h.fetchApp;
      h.fetchApp = async (input, init) => {
        const response = await fetchApp(input, init);
        if (init?.method !== "POST" || response.status !== 201) return response;
        return Response.json(change((await response.json()) as Record<string, unknown>), { status: 201 });
      };
    }

    it("pins a dated and an undated create from its own signed data", async () => {
      const h = await datedHost();
      expect((await dated(h, ["--valid-until", "2027-01-31", "--key", keys.recovery.path])).code).toBe(0);
      const sha = createHash("sha256").update(storedStatement(h)).digest("hex");
      expect(pins(h)).toEqual([{ v: 1, sid: "s0001", n: 1, statement_sha256: sha, valid_until: "2027-01-31", document_date: null }]);
      const undated = await dated(h, []);
      expect([undated.code, JSON.parse(undated.out)]).toEqual([0, expect.objectContaining({ ref: "groundnote:sealed/acme/s0002@1", valid_until: null })]);
      expect(pins(h)).toHaveLength(2);
      expect(pins(h)[1]).toEqual({ v: 1, sid: "s0002", n: 1, statement_sha256: null, valid_until: null, document_date: null });
    });

    it("pins before it compares: an answer with other days or another ref is the alarm answer, exit 3, stored true with the full ref", async () => {
      for (const [name, change] of [
        ["days", (a: Record<string, unknown>) => ({ ...a, valid_until: "2027-12-31" })],
        ["ref", (a: Record<string, unknown>) => ({ ...a, ref: "groundnote:sealed/acme/s0007@1" })],
      ] as const) {
        const h = await datedHost();
        answering(h, change);
        const r = await dated(h, ["--valid-until", "2027-01-31", "--key", keys.recovery.path]);
        expect([r.code, count(h)], name).toEqual([3, { n: 1 }]);
        expect(JSON.parse(r.out), name).toEqual({ error: "sealed-dates-mismatch", reason: "answer", message: expect.stringContaining("the blob is stored") as unknown, stored: true, ref: REF });
        expect(r.out.trim().split("\n"), name).toHaveLength(1);
        expect(r.err, name).toContain("ALARM sealed-dates-mismatch (answer)");
        expect(pins(h), name).toEqual([expect.objectContaining({ sid: "s0001", valid_until: "2027-01-31", statement_sha256: createHash("sha256").update(storedStatement(h)).digest("hex") })]);
      }
    });

    it("prints {error, message, stored: false} for a refusal of the host (exit 1, nothing pinned), an alarm before the POST (exit 3) and a usage error (exit 2)", async () => {
      const h = await datedHost();
      const fetchApp = h.fetchApp;
      h.fetchApp = (input, init) => (init?.method === "POST" ? Promise.resolve(Response.json({ error: "sealed-head-moved" }, { status: 409 })) : fetchApp(input, init));
      const refused = await dated(h, []);
      expect([refused.code, JSON.parse(refused.out), pins(h)]).toEqual([1, { error: "sealed-head-moved", message: expect.any(String) as unknown, stored: false }, []]);

      const fork = await datedHost();
      fork.root = pinStore([{ set: strictSet(keys, 1) }]);
      const alarm = await dated(fork, []);
      expect([alarm.code, JSON.parse(alarm.out)]).toEqual([3, { error: "sealed-chain-fork", message: expect.any(String) as unknown, stored: false }]);

      for (const extra of [["--valid-until", "2027-01-31"], ["--unbekannt"]]) {
        const usage = await dated(await datedHost(), extra);
        expect([usage.code, JSON.parse(usage.out), usage.calls.length], extra.join(" ")).toEqual([2, { error: "usage", message: expect.any(String) as unknown, stored: false }, 0]);
      }
    });

    it("pins nothing and stores nothing when the host refuses the next sid", async () => {
      const h = await datedHost();
      const r = await run(["sealed", "create", "--scope", "acme", "--kind", "unbekannt", "--subject", `entity/${h.entity}`, "--instance", "inst-a", "--pin-dir", h.root, "--json"], { env: { GROUNDNOTE_URL: URL_BASE, GROUNDNOTE_API_ACCESS_JWT: h.jwt }, fetch: h.fetchApp, home: h.home, stdin: stdinOf(VALUE) });
      expect([r.code, JSON.parse(r.out), pins(h), count(h)]).toEqual([1, expect.objectContaining({ stored: false }), [], { n: 0 }]);
    });

    it("never passes a host's stored or ref through: a 409 on next with both in its body is stored false without a ref (S2)", async () => {
      const h = await datedHost();
      const fetchApp = h.fetchApp;
      h.fetchApp = (input, init) =>
        init?.method === "POST" ? fetchApp(input, init) : Promise.resolve(Response.json({ error: "sealed-no-sealing-head", message: "erfunden", stored: true, ref: "groundnote:sealed/acme/s9999@1" }, { status: 409 }));
      const r = await dated(h, []);
      expect([r.code, JSON.parse(r.out)]).toEqual([1, { error: "sealed-no-sealing-head", message: "erfunden", stored: false }]);
    });

    it("raises the alarm pin with stored true when this machine pinned its own (sid, 1) with other values before (R2)", async () => {
      const h = await datedHost();
      const dir = join(h.root, "inst-a", "acme");
      writeFileSync(join(dir, "dates.jsonl"), `${JSON.stringify({ v: 1, sid: "s0001", n: 1, statement_sha256: null, valid_until: "2026-01-01", document_date: null })}\n`, { mode: 0o600 });
      const before = readFileSync(join(dir, "dates.jsonl"), "utf8");
      const r = await dated(h, []);
      expect([r.code, count(h), JSON.parse(r.out)]).toEqual([3, { n: 1 }, { error: "sealed-dates-mismatch", reason: "pin", message: expect.any(String) as unknown, stored: true, ref: REF }]);
      expect(readFileSync(join(dir, "dates.jsonl"), "utf8")).toBe(before);
    });

    it("ends a pin store or file system failure after the 201 with exit 1, stored true and the own ref (R2, S4)", async () => {
      for (const [name, prepare, code] of [
        ["busy", (dir: string) => {
          writeFileSync(join(dir, "dates.lock"), "", { mode: 0o600 });
        }, "sealed-pin-store-busy"],
        ["unreadable", (dir: string) => {
          writeFileSync(join(dir, "dates.jsonl"), "", { mode: 0o200 });
        }, "internal"],
      ] as const) {
        const h = await datedHost();
        prepare(join(h.root, "inst-a", "acme"));
        const r = await dated(h, []);
        expect([r.code, count(h), JSON.parse(r.out)], name).toEqual([1, { n: 1 }, { error: code, message: expect.stringContaining(`the blob is stored as ${REF}`) as unknown, stored: true, ref: REF }]);
      }
    });
  });
});
