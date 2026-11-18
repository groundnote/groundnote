import { randomBytes } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { vacuumInto } from "../../src/backup/snapshot.js";
import { SealedConfig } from "../../src/config/sealed.js";
import { buildExport } from "../../src/export/export.js";
import { BODY_LIMIT } from "../../src/http/route-context.js";
import { MULTIPART_OVERHEAD } from "../../src/http/routes/sealed.js";
import { decryptBuffer, encryptToRecipients } from "../../src/keys/age.js";
import { clientBlobLimit } from "../../src/sealed/blob-structure.js";
import { parseEnvelope } from "../../src/sealed/envelope.js";
import { seedEntity } from "../graph/support.js";
import { tempDir } from "../support/db.js";
import { chainKeys, pinEpoch, strictSet, type ChainKeys } from "../support/sealed-chain.js";
import { accessApp, AUD, body, type AppFixture, type FixtureOptions } from "./fixture.js";

// A document on `POST /v1/sealed` (architecture.md §16.13 3d). Bytes, file name and names are invented; nothing is a real document.
// The route parses the multipart with `hono/utils/body`, an import that depends on the pinned Hono: run this file on every
// Hono update.

const ANNA = "anna@example.org";
const BERTA = "berta@example.org";
const CARLA = "carla@example.org";
const BOUNDARY = "erfundene-grenze-3d";
const FILE_NAME = "ausweis-erfunden-0815.pdf";
const MARKER = "ERFUNDENES-DOKUMENT-0815";
/** Above the 256 KiB of a JSON body, so a test tells the two limits apart. */
const LIMIT = 512 * 1024;
const MULTIPART = `multipart/form-data; boundary=${BOUNDARY}`;
const SEALED = {
  scopes: { acme: { tier: "standard" } },
  kinds: { "id-card-scan": { form: "document", min_tier: "strict" }, "tax-id": { form: "value", min_tier: "strict" } },
  max_document_bytes: LIMIT,
};

type Fixture = AppFixture & { entity: string };

let keys: ChainKeys;
beforeAll(async () => {
  keys = await chainKeys();
});

const open: AppFixture[] = [];
afterEach(() => {
  for (const f of open.splice(0)) f.close();
});

async function app(sealed: unknown = SEALED, options: FixtureOptions = {}): Promise<Fixture> {
  const f = await accessApp(["acme", "beta"], { ...options, ...(sealed === null ? {} : { config: { sealed } }) });
  f.person(ANNA, ["acme", "beta"], ["read", "sealed-write"]);
  open.push(f);
  const entity = seedEntity(f.stores.scopes.open("acme"), { name: "Erika Beispiel", type: "person", status: "active" });
  if (sealed !== null) await pinEpoch(f.stores.scopes.open("acme"), keys, strictSet(keys, 1, { "id-card-scan": "strict", "tax-id": "strict" }));
  return Object.assign(f, { entity });
}

/** Invented content of `size` bytes that starts with the marker. */
function documentOf(size: number): Buffer {
  const bytes = randomBytes(size);
  bytes.write(MARKER, 0, "utf8");
  return bytes;
}

interface Part {
  name: string;
  value: string | Buffer;
  fileName?: string;
  type?: string;
}

/** A multipart body built byte by byte, so a test knows its exact length. */
function multipart(parts: readonly Part[]): Buffer {
  const chunks = parts.flatMap((part) => {
    const disposition = `content-disposition: form-data; name="${part.name}"${part.fileName === undefined ? "" : `; filename="${part.fileName}"`}`;
    const type = part.type === undefined ? "" : `\r\ncontent-type: ${part.type}`;
    return [Buffer.from(`--${BOUNDARY}\r\n${disposition}${type}\r\n\r\n`), Buffer.from(part.value), Buffer.from("\r\n")];
  });
  return Buffer.concat([...chunks, Buffer.from(`--${BOUNDARY}--\r\n`)]);
}

function fields(f: Fixture, file: Buffer, change: Record<string, string> = {}, type = "application/pdf"): Part[] {
  const values = { scope: "acme", kind: "id-card-scan", subject: JSON.stringify({ type: "entity", ref: `entity/${f.entity}` }), ...change };
  return [...Object.entries(values).map(([name, value]) => ({ name, value })), { name: "file", value: file, fileName: FILE_NAME, type }];
}

/** The body as chunks of a stream without `content-length`; `pulled` counts what the server has read. */
function streamOf(bytes: Buffer, endless = false): { stream: ReadableStream<Uint8Array>; pulled: () => number } {
  const chunk = 16 * 1024;
  let offset = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (!endless && offset >= bytes.length) {
        controller.close();
        return;
      }
      controller.enqueue(endless ? new Uint8Array(chunk) : bytes.subarray(offset, offset + chunk));
      offset += chunk;
    },
  });
  return { stream, pulled: () => offset };
}

/** A stream that sends 1 KiB, tells when the server reads on, and holds the rest until `open`. */
function gated(bytes: Buffer): { stream: ReadableStream<Uint8Array>; reading: Promise<void>; open: () => void } {
  let release = (): void => undefined;
  let reached = (): void => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const reading = new Promise<void>((resolve) => {
    reached = resolve;
  });
  let pulls = 0;
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      pulls += 1;
      if (pulls === 1) {
        controller.enqueue(bytes.subarray(0, 1024));
        return;
      }
      reached();
      await gate;
      controller.enqueue(bytes.subarray(1024));
      controller.close();
    },
  });
  return { stream, reading, open: () => { release(); } };
}

/** `contentType` null sends none. */
async function send(
  f: Fixture,
  payload: Buffer | ReadableStream<Uint8Array>,
  headers: Record<string, string> = {},
  contentType: string | null = MULTIPART,
  email = ANNA,
): Promise<Response> {
  const jwt = await f.sign({ email }, { aud: AUD.api });
  const init: RequestInit = {
    method: "POST",
    headers: { "cf-access-jwt-assertion": jwt, ...(contentType === null ? {} : { "content-type": contentType }), ...headers },
    body: payload,
    duplex: "half",
  };
  return f.app.request("/v1/sealed", init);
}

/** Every file under `dir`, the scope file's `-wal` and `-shm` included. */
function filesUnder(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? filesUnder(path) : [path];
  });
}

function holdsDocument(bytes: Buffer, document: Buffer): boolean {
  const needles = [Buffer.from(MARKER), Buffer.from(FILE_NAME), Buffer.from(document.toString("base64").slice(0, 64)), document.subarray(100, 164)];
  return needles.some((needle) => bytes.includes(needle));
}

describe("sealed config for documents", () => {
  it("refuses a document kind without min_tier strict and defaults max_document_bytes to 20 MiB, never more", () => {
    const base = { scopes: { acme: { tier: "standard" } } };
    const refused = SealedConfig.safeParse({ ...base, kinds: { "id-card-scan": { form: "document" } } });
    expect(refused.success).toBe(false);
    expect(refused.error?.issues.map((issue) => issue.path)).toEqual([["kinds", "id-card-scan", "min_tier"]]);
    const parsed = SealedConfig.parse({ ...base, kinds: { "id-card-scan": { form: "document", min_tier: "strict" } } });
    expect(parsed.max_document_bytes).toBe(20 * 1024 * 1024);
    expect(SealedConfig.safeParse({ ...base, kinds: {}, max_document_bytes: 20 * 1024 * 1024 + 1 }).success).toBe(false);
  });
});

describe("POST /v1/sealed with a document", () => {
  it("answers 409 sealed-off without the sealed block", async () => {
    const f = await app(null);
    const response = await send(f, multipart(fields(f, documentOf(1000))));
    expect(response.status).toBe(409);
    expect(await body(response)).toMatchObject({ error: "sealed-off" });
  });

  it("seals a document padded to 64 KiB that only the holder opens, without its file name (round trip)", async () => {
    const f = await app();
    const document = documentOf(70_000);
    const response = await send(f, multipart(fields(f, document, { document_date: "2026-10-01" })));
    expect(response.status).toBe(201);
    const text = await response.text();
    expect(text).not.toContain(MARKER);
    expect(text).not.toContain(FILE_NAME);
    expect(JSON.parse(text)).toMatchObject({
      ref: "groundnote:sealed/acme/s0001@1", kind: "id-card-scan", form: "document", tier: "strict", document_date: "2026-10-01",
      document: { media_type: "application/pdf", size_bucket: 131_072 },
    });
    const db = f.stores.scopes.open("acme");
    const stored = db.prepare("SELECT blob FROM sealed_blob WHERE entry_id = 'acme-s0001'").get() as { blob: Buffer };
    const { plain } = await decryptBuffer(stored.blob, [keys.recoveryIdentity]);
    expect(plain.length).toBe(131_072);
    const opened = parseEnvelope(plain);
    if (!opened.ok || opened.envelope.form !== "document") throw new Error("no document envelope");
    expect(Object.keys(opened.envelope).sort()).toEqual(["content_b64", "form", "kind", "media_type", "pad", "scope", "sid", "subject", "v", "version"]);
    expect(Buffer.from(opened.envelope.content_b64, "base64").equals(document)).toBe(true);
    expect(f.logs.join("\n")).not.toContain(FILE_NAME);
  });

  it("leaves neither the document nor its file name in a file of the data dir, a backup copy or an export (byte test)", async () => {
    const f = await app();
    const document = documentOf(70_000);
    expect((await send(f, multipart(fields(f, document)))).status).toBe(201);
    const db = f.stores.scopes.open("acme");
    db.exec("CREATE TABLE scratch (x TEXT); INSERT INTO scratch VALUES (randomblob(8192)); DROP TABLE scratch;");
    const files = filesUnder(f.stores.dataDir);
    expect(files.some((file) => file.endsWith("-wal"))).toBe(true);
    for (const file of files) expect(holdsDocument(readFileSync(file), document), file).toBe(false);
    const copy = join(tempDir(), "acme.sqlite");
    await vacuumInto(join(f.stores.dataDir, "scopes", "acme.sqlite"), copy);
    expect(holdsDocument(readFileSync(copy), document)).toBe(false);
    const exported = buildExport(db, { zone: "Europe/Berlin", now: new Date("2026-11-10T12:00:00Z") });
    for (const file of exported.files) expect(holdsDocument(Buffer.from(file.content), document), file.name).toBe(false);
  });

  it("takes a document of exactly max_document_bytes and refuses one byte more with 413; the body is counted while it streams", async () => {
    const f = await app();
    const atLimit = multipart(fields(f, documentOf(LIMIT)));
    expect(atLimit.length).toBeGreaterThan(LIMIT);
    expect(atLimit.length).toBeLessThanOrEqual(LIMIT + MULTIPART_OVERHEAD);
    expect((await send(f, streamOf(atLimit).stream)).status).toBe(201);
    const over = await send(f, streamOf(multipart(fields(f, documentOf(LIMIT + 1)))).stream);
    expect(over.status).toBe(413);
    expect(await body(over)).toMatchObject({ error: "payload-too-large" });
    const bodyOver = multipart(fields(f, documentOf(LIMIT + MULTIPART_OVERHEAD)));
    expect((await send(f, streamOf(bodyOver).stream)).status).toBe(413);
    expect((await send(f, bodyOver, { "content-length": String(bodyOver.length) })).status).toBe(413);
    // A body without end: only a count while it streams can stop it, a parser would wait for its last byte.
    const endless = streamOf(Buffer.alloc(0), true);
    expect((await send(f, endless.stream)).status).toBe(413);
    // Every multipart gets the larger limit of a client's blob of such a document (16.13 3e).
    expect(endless.pulled()).toBeLessThanOrEqual(clientBlobLimit(LIMIT) + MULTIPART_OVERHEAD + 2 * 16 * 1024);
    expect(f.stores.scopes.open("acme").prepare("SELECT count(*) AS n FROM sealed_entry").get()).toEqual({ n: 1 });
  });

  it("keeps 256 KiB for a JSON value, another content type and none, before it reads, with a document limit set", async () => {
    const f = await app();
    expect(LIMIT).toBeGreaterThan(BODY_LIMIT);
    const json = (size: number): Buffer => {
      const request = { scope: "acme", kind: "tax-id", subject: { type: "entity", ref: `entity/${f.entity}` }, value: "" };
      const bare = Buffer.byteLength(JSON.stringify(request));
      return Buffer.from(JSON.stringify({ ...request, value: "x".repeat(size - bare) }));
    };
    const [atLimit, overLimit] = [json(BODY_LIMIT), json(BODY_LIMIT + 1)];
    expect([atLimit.length, overLimit.length]).toEqual([BODY_LIMIT, BODY_LIMIT + 1]);
    // At the limit the body reaches the route, whose schema refuses a value that long.
    const reached = await send(f, streamOf(atLimit).stream, {}, "application/json");
    expect(reached.status).toBe(400);
    expect(await body(reached)).toMatchObject({ error: "validation-failed" });
    for (const type of ["application/json", "text/plain", null]) {
      const response = await send(f, streamOf(overLimit).stream, {}, type);
      expect(response.status, String(type)).toBe(413);
      expect(await body(response)).toMatchObject({ error: "payload-too-large" });
    }
    expect((await send(f, overLimit, { "content-length": String(BODY_LIMIT + 1) }, "application/json")).status).toBe(413);
    const endless = streamOf(Buffer.alloc(0), true);
    expect((await send(f, endless.stream, {}, "application/json")).status).toBe(413);
    expect(endless.pulled()).toBeLessThanOrEqual(BODY_LIMIT + 2 * 16 * 1024);
  });

  it("writes no file into the temp directory while it reads, parses and seals the document", async () => {
    const watched = mkdtempSync(join(tmpdir(), "gn-3d-"));
    const seen: string[][] = [];
    const f = await app(SEALED, {
      sealEncrypt: async (content, recipients) => {
        seen.push(filesUnder(watched));
        return encryptToRecipients(content, recipients);
      },
    });
    const previous = process.env.TMPDIR;
    process.env.TMPDIR = watched;
    try {
      expect(tmpdir()).toBe(watched);
      const response = await send(f, streamOf(multipart(fields(f, documentOf(100_000)))).stream);
      expect(response.status).toBe(201);
      seen.push(filesUnder(watched));
    } finally {
      process.env.TMPDIR = previous;
    }
    expect(seen).toEqual([[], []]);
  });

  it("refuses a media type outside the CHECK of 0040 with 400 sealed-media-type and stores nothing", async () => {
    const f = await app();
    for (const type of ["application/pdf/x", "application"]) {
      const response = await send(f, multipart(fields(f, documentOf(1000), {}, type)));
      expect(response.status, type).toBe(400);
      expect(await body(response)).toMatchObject({ error: "sealed-media-type" });
    }
    expect(f.stores.scopes.open("acme").prepare("SELECT count(*) AS n FROM sealed_entry").get()).toEqual({ n: 0 });
  });

  it("answers 400 for a second file part, a missing file or a subject that is no JSON", async () => {
    const f = await app();
    const twice = [...fields(f, documentOf(1000)), { name: "file", value: documentOf(1000), fileName: FILE_NAME, type: "application/pdf" }];
    const without = fields(f, documentOf(1000)).filter((part) => part.name !== "file");
    for (const parts of [twice, without, fields(f, documentOf(1000), { subject: "entity" })]) {
      const response = await send(f, multipart(parts));
      expect(response.status).toBe(400);
      expect(await body(response)).toMatchObject({ error: "validation-failed" });
    }
  });

  it("refuses a grant without sealed-write with 403 before it reads a byte, also for a multipart over 256 KiB", async () => {
    const f = await app();
    f.person(BERTA, ["acme"], ["read"]);
    // The stream queues one chunk by itself when it is built; the server reads none of it.
    const endless = streamOf(Buffer.alloc(0), true);
    const response = await send(f, endless.stream, {}, MULTIPART, BERTA);
    expect(response.status).toBe(403);
    expect(endless.pulled()).toBeLessThanOrEqual(16 * 1024);
    const declared = multipart(fields(f, documentOf(300 * 1024)));
    expect((await send(f, declared, { "content-length": String(declared.length) }, MULTIPART, BERTA)).status).toBe(403);
  });

  it("gives a grant with sealed-write but no scope under sealed.scopes the limit of 256 KiB", async () => {
    const f = await app();
    f.person(BERTA, ["beta"], ["read", "sealed-write"]);
    const document = multipart(fields(f, documentOf(300 * 1024), { scope: "beta" }));
    const response = await send(f, streamOf(document).stream, {}, MULTIPART, BERTA);
    expect(response.status).toBe(413);
    expect(await body(response)).toMatchObject({ error: "payload-too-large" });
    expect((await send(f, document, { "content-length": String(document.length) }, MULTIPART, BERTA)).status).toBe(413);
  });

  it("answers 503 sealed-busy while the grant's or the instance's budget is held, and frees it after success and failure", async () => {
    const f = await app();
    for (const email of [BERTA, CARLA]) f.person(email, ["acme"], ["read", "sealed-write"]);
    const document = multipart(fields(f, documentOf(1000)));
    const anna = gated(document);
    const annaSeal = send(f, anna.stream);
    await anna.reading;
    const busy = await send(f, document);
    expect(busy.status).toBe(503);
    expect(busy.headers.get("retry-after")).toBe("90");
    expect(await body(busy)).toMatchObject({ error: "sealed-busy", retry_after_s: 90 });
    const berta = gated(document);
    const bertaSeal = send(f, berta.stream, {}, MULTIPART, BERTA);
    await berta.reading;
    expect((await send(f, document, {}, MULTIPART, CARLA)).status).toBe(503);
    // A JSON value never reserves from the document budget (S5): it is sealed while the budget is full.
    const value = { scope: "acme", kind: "tax-id", subject: { type: "entity", ref: `entity/${f.entity}` }, value: "ERFUNDEN-TESTWERT-5150" };
    expect((await send(f, Buffer.from(JSON.stringify(value)), {}, "application/json", CARLA)).status).toBe(201);
    anna.open();
    berta.open();
    expect([(await annaSeal).status, (await bertaSeal).status]).toEqual([201, 201]);
    expect((await send(f, document)).status).toBe(201);
    expect((await send(f, multipart(fields(f, documentOf(1000), {}, "application")))).status).toBe(400);
    expect((await send(f, streamOf(Buffer.alloc(0), true).stream)).status).toBe(413);
    expect((await send(f, document)).status).toBe(201);
  });

  it("answers 400 sealed-form-mismatch for a document of a value kind", async () => {
    const f = await app();
    const response = await send(f, multipart(fields(f, documentOf(1000), { kind: "tax-id" })));
    expect(response.status).toBe(400);
    expect(await body(response)).toMatchObject({ error: "sealed-form-mismatch" });
  });
});
