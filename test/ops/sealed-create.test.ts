import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { encryptToRecipients, generateKey } from "../../src/keys/age.js";
import { canonicalJson, encryptionRecipients, epochSha256 } from "../../src/sealed/chain.js";
import { sealingHead } from "../../src/sealed/chain-store.js";
import { sealEnvelope } from "../../src/sealed/envelope.js";
import type { RecipientSet } from "../../src/sealed/statements.js";
import { seedEntity } from "../graph/support.js";
import { tempDir } from "../support/db.js";
import { chainKeys, pinEpoch, standardSet, strictSet, type ChainKeys } from "../support/sealed-chain.js";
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
