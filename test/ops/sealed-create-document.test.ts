import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { clientBlobLimit } from "../../src/http/routes/sealed.js";
import { decryptBuffer } from "../../src/keys/age.js";
import { canonicalJson, epochSha256 } from "../../src/sealed/chain.js";
import { DOCUMENT_BUCKET, parseEnvelope } from "../../src/sealed/envelope.js";
import { seedEntity } from "../graph/support.js";
import { tempDir } from "../support/db.js";
import { chainKeys, pinEpoch, strictSet, type ChainKeys } from "../support/sealed-chain.js";
import { accessApp, AUD, body, type AppFixture } from "../http/fixture.js";
import { run, stdinOf, URL_BASE } from "./support/cli-harness.js";

// `groundnote sealed create` with the holder's side (architecture.md §16.13 3e): what the CLI sealed is decrypted with
// the recovery holder's test identity and parsed as a holder would. Document and value are invented.

const VALUE = "ERFUNDEN-CLIENTWERT-9902";
const MARKER = "ERFUNDENES-KUNDENDOKUMENT-3E";
const ANNA = "anna@example.org";
const BERTA = "berta@example.org";
const LIMIT = 512 * 1024;
const FLOORS = { "id-card-scan": "strict", "tax-id": "strict" } as const;
const SEALED = {
  scopes: { acme: { tier: "standard" } },
  kinds: { "id-card-scan": { form: "document", min_tier: "strict" }, "tax-id": { form: "value", min_tier: "strict" } },
  max_document_bytes: LIMIT,
};
const BOUNDARY = "erfundene-grenze-3e";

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
  fetchApp: typeof fetch;
}

async function host(): Promise<Host> {
  const f = await accessApp(["acme", "beta"], { config: { sealed: SEALED } });
  f.person(ANNA, ["acme"], ["read", "sealed-write"]);
  f.person(BERTA, ["acme"], ["read"]);
  open.push(f);
  const db = f.stores.scopes.open("acme");
  const entity = seedEntity(db, { name: "Erika Beispiel", type: "person", status: "active" });
  await pinEpoch(db, keys, strictSet(keys, 1, FLOORS));
  const jwt = await f.sign({ email: ANNA }, { aud: AUD.api });
  const fetchApp: typeof fetch = (input, init) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    return Promise.resolve(f.app.request(`${url.pathname}${url.search}`, init));
  };
  return { f, entity, jwt, fetchApp };
}

function pinRoot(): string {
  const root = tempDir("groundnote-pins-");
  const dir = join(root, "inst-a", "acme");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const set = strictSet(keys, 1, FLOORS);
  writeFileSync(join(dir, "strict.jsonl"), `${JSON.stringify({ tier: "strict", epoch: 1, sha256: epochSha256(canonicalJson(set)), set })}\n`, { mode: 0o600 });
  return root;
}

function cli(h: Host, extra: string[], options: { cwd?: string; stdin?: string } = {}) {
  const argv = ["sealed", "create", "--scope", "acme", "--subject", `entity/${h.entity}`, "--instance", "inst-a", "--pin-dir", pinRoot(), "--json", ...extra];
  return run(argv, { env: { GROUNDNOTE_URL: URL_BASE, GROUNDNOTE_API_ACCESS_JWT: h.jwt }, fetch: h.fetchApp, stdin: stdinOf(options.stdin ?? ""), ...(options.cwd === undefined ? {} : { cwd: options.cwd }) });
}

interface Stored {
  origin: string;
  size_bucket: number;
  media_type: string | null;
  blob: Buffer;
}

function stored(h: Host): Stored {
  const row = h.f.stores.scopes
    .open("acme")
    .prepare("SELECT e.origin, v.size_bucket, v.media_type, b.blob FROM sealed_entry e JOIN sealed_version v ON v.entry_id = e.id JOIN sealed_blob b ON b.entry_id = e.id")
    .get() as Stored | undefined;
  if (row === undefined) throw new Error("nothing sealed");
  return row;
}

async function opened(blob: Buffer) {
  const { plain } = await decryptBuffer(blob, [keys.recoveryIdentity]);
  const parsed = parseEnvelope(plain);
  if (!parsed.ok) throw new Error(parsed.code);
  return { plain, envelope: parsed.envelope };
}

/** A client's multipart with the age file in the part `blob`, built byte by byte. */
function clientMultipart(h: Host, blob: Buffer): Buffer {
  const values = { scope: "acme", kind: "id-card-scan", subject: JSON.stringify({ type: "entity", ref: `entity/${h.entity}` }), sid: "s0001", epoch: "1", form: "document", media_type: "application/pdf" };
  const parts = Object.entries(values).map(([name, value]) => Buffer.from(`--${BOUNDARY}\r\ncontent-disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`));
  const file = [Buffer.from(`--${BOUNDARY}\r\ncontent-disposition: form-data; name="blob"; filename="blob.age"\r\ncontent-type: application/octet-stream\r\n\r\n`), blob, Buffer.from("\r\n")];
  return Buffer.concat([...parts, ...file, Buffer.from(`--${BOUNDARY}--\r\n`)]);
}

async function postMultipart(h: Host, payload: Buffer | ReadableStream<Uint8Array>, email = ANNA): Promise<Response> {
  const jwt = await h.f.sign({ email }, { aud: AUD.api });
  const init: RequestInit = { method: "POST", headers: { "cf-access-jwt-assertion": jwt, "content-type": `multipart/form-data; boundary=${BOUNDARY}` }, body: payload, duplex: "half" };
  return h.f.app.request("/v1/sealed", init);
}

describe("groundnote sealed create, opened by the holder", () => {
  it("seals a document of max_document_bytes as multipart; the holder finds it, padded to 64 KiB, with origin client", async () => {
    const h = await host();
    const cwd = tempDir("groundnote-cli-doc-");
    const document = randomBytes(LIMIT);
    document.write(MARKER, 0, "utf8");
    writeFileSync(join(cwd, "erfunden.pdf"), document);
    const r = await cli(h, ["--kind", "id-card-scan", "--file", "erfunden.pdf", "--media-type", "application/pdf", "--document-date", "2026-11-01"], { cwd });
    expect([r.code, r.err]).toEqual([0, ""]);
    expect(JSON.parse(r.out)).toMatchObject({ ref: "groundnote:sealed/acme/s0001@1", origin: "client", form: "document" });
    const row = stored(h);
    expect(row.blob.length).toBeLessThanOrEqual(clientBlobLimit(LIMIT));
    const { plain, envelope } = await opened(row.blob);
    expect(envelope).toMatchObject({ scope: "acme", sid: "s0001", version: 1, kind: "id-card-scan", form: "document", media_type: "application/pdf", subject: { type: "entity", ref: `entity/${h.entity}` } });
    expect(envelope.form === "document" && Buffer.from(envelope.content_b64, "base64").equals(document)).toBe(true);
    expect(plain.length % DOCUMENT_BUCKET).toBe(0);
    expect(row).toMatchObject({ origin: "client", size_bucket: plain.length, media_type: "application/pdf" });
  });

  it("seals a value; the holder finds it in 256 bytes with origin client", async () => {
    const h = await host();
    const r = await cli(h, ["--kind", "tax-id"], { stdin: VALUE });
    expect([r.code, r.err]).toEqual([0, ""]);
    const row = stored(h);
    const { plain, envelope } = await opened(row.blob);
    expect(envelope).toMatchObject({ scope: "acme", sid: "s0001", kind: "tax-id", form: "value", value: VALUE });
    expect([plain.length, row.size_bucket, row.origin]).toEqual([256, 256, "client"]);
  });
});

describe("the client's multipart on POST /v1/sealed", () => {
  it("reads a blob of clientBlobLimit and refuses one byte more with 413", async () => {
    const h = await host();
    const limit = clientBlobLimit(LIMIT);
    const atLimit = await postMultipart(h, clientMultipart(h, randomBytes(limit)));
    expect([atLimit.status, (await body(atLimit)).error]).toEqual([400, "sealed-blob-header"]);
    const over = await postMultipart(h, clientMultipart(h, randomBytes(limit + 1)));
    expect([over.status, (await body(over)).error]).toEqual([413, "payload-too-large"]);
  });

  it("refuses a grant without sealed-write with 403 before it reads a byte", async () => {
    const h = await host();
    let pulled = 0;
    const endless = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += 16 * 1024;
        controller.enqueue(new Uint8Array(16 * 1024));
      },
    });
    const response = await postMultipart(h, endless, BERTA);
    expect(response.status).toBe(403);
    // The stream queues one chunk by itself when it is built; the server reads none of it.
    expect(pulled).toBeLessThanOrEqual(16 * 1024);
  });
});

describe("GET /v1/sealed/:scope/next", () => {
  it("writes one access line like the POST: operation seal, outcome, no ref", async () => {
    const h = await host();
    const db = h.f.stores.scopes.open("acme");
    const before = (db.prepare("SELECT count(*) AS n FROM search_log WHERE operation = 'seal'").get() as { n: number }).n;
    const ok = await h.f.app.request("/v1/sealed/acme/next?kind=tax-id", { headers: { "cf-access-jwt-assertion": h.jwt } });
    expect(ok.status).toBe(200);
    const unknown = await h.f.app.request("/v1/sealed/acme/next?kind=no-such-kind", { headers: { "cf-access-jwt-assertion": h.jwt } });
    expect(unknown.status).toBe(400);
    const rows = db.prepare("SELECT outcome, refs, channel FROM search_log WHERE operation = 'seal' ORDER BY at, rowid").all().slice(before);
    expect(rows).toEqual([
      { outcome: 200, refs: "[]", channel: "api" },
      { outcome: 400, refs: "[]", channel: "api" },
    ]);
  });
});
