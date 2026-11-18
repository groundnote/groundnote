import { createServer, type Server } from "node:https";
import type { AddressInfo } from "node:net";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { MAX_DOCUMENT_BYTES } from "../../src/config/sealed.js";
import { CHANNEL_ANSWER, CHANNEL_ANSWER_BYTES, HolderClient, RESEAL_ANSWER, VERIFY_ANSWER, VERIFY_ANSWER_BYTES } from "../../src/holder/client.js";
import { generateChannelTls } from "../../src/keys/channel-tls.js";
import { clientBlobLimit } from "../../src/sealed/blob-structure.js";
import { RESEAL_BLOB_PATH, RESEAL_START_PATH, ResealAnswer, VERIFY_REF_HEADER, VERIFY_TASK_OVERHEAD, verifyAnswerLimit, VerifyTask } from "../../src/sealed/channel.js";
import { holderId, KEYGEN, sshKey, type SshTestKey } from "../helpers/sealed-keys.js";
import { tempDir } from "../support/db.js";
import { holderConfig } from "./client-fixtures.js";

/** The bound of the holder's answer, derived from `max_document_bytes` (docs/architecture.md §16.15 5g). Invented data only. */

let auth: SshTestKey;
beforeAll(() => {
  auth = sshKey();
});

const servers: Server[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
  }
});

/** A host that answers every request with `body`, and with `ref` in the verify header when given. */
async function hostAnswering(body: string, ref: string | null): Promise<{ client: () => HolderClient }> {
  const tls = generateChannelTls(new Date());
  const server = createServer({ key: tls.keyPem, cert: tls.certPem }, (_req, res) => {
    res.writeHead(200, { "content-type": "application/json", ...(ref === null ? {} : { [VERIFY_REF_HEADER]: ref }) });
    res.end(body);
  });
  servers.push(server);
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const url = `https://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
  return {
    client: () => new HolderClient({ config: holderConfig(holderId(), auth, url, tls.spki_sha256), keygen: KEYGEN, signEnv: { HOME: tempDir("holder-home-") }, now: () => new Date() }),
  };
}

/** A JSON text of exactly `bytes` bytes. */
function jsonOf(bytes: number): string {
  const text = `{"pad":"${"a".repeat(bytes - 10)}"}`;
  expect(Buffer.byteLength(text)).toBe(bytes);
  return text;
}

/**
 * The longest `verify` answer a document of `maxDocument` bytes gives at generation 1: the client blob bound, both days'
 * strings full of escapes. The maps of a later generation are not in the overhead (16.19 "As built, 4j-2", residual).
 */
function largestTask(maxDocument: number): VerifyTask {
  const escaped = "\u0001".repeat(4096);
  return VerifyTask.parse({
    scope: "invented-scope-with-a-name-of-forty-char",
    sid: "s999999999999",
    n: 999_999_999,
    tier: "standard",
    epoch: 999_999_999,
    blob_sha256: "a".repeat(64),
    blob: Buffer.alloc(clientBlobLimit(maxDocument), 0xff).toString("base64"),
    fields: {
      v: 1,
      scope: "invented-scope-with-a-name-of-forty-char",
      sid: "s999999999999",
      version: 999_999_999,
      kind: "invented-document-kind-of-forty-chars-xx",
      form: "document",
      subject: { type: "external", system: "invented-system-of-forty-characters-xxxx", key: "k".repeat(128) },
      media_type: `application/${"x".repeat(88)}`,
      valid_until: "2099-12-31",
      document_date: "2099-12-31",
      size_bucket: 999_999_999,
    },
    dates: { statement: escaped, signature: escaped },
    maps: [],
  });
}

describe("the holder's answer bound from max_document_bytes (5g)", () => {
  it("is the client blob bound of the ceiling as base64 plus the named overhead, and the largest task fits it", () => {
    expect(VERIFY_ANSWER_BYTES).toBe(4 * Math.ceil(clientBlobLimit(MAX_DOCUMENT_BYTES) / 3) + VERIFY_TASK_OVERHEAD);
    expect(VERIFY_ANSWER_BYTES).toBe(verifyAnswerLimit(MAX_DOCUMENT_BYTES));
    // The 8 MiB of before held about 4.4 MiB of document; the bound now holds a document of the ceiling (about 35.8 MiB).
    expect(VERIFY_ANSWER_BYTES).toBe(37_495_744);
    expect(CHANNEL_ANSWER_BYTES).toBe(8 * 1024 * 1024);
    for (const maxDocument of [1, 65_536, 1_000_000]) {
      expect(Buffer.byteLength(JSON.stringify(largestTask(maxDocument)))).toBeLessThanOrEqual(verifyAnswerLimit(maxDocument));
    }
  });

  it("reads an answer of exactly the request's bound; one byte more with the verify header is unread and names the ref", async () => {
    const limit = 4096;
    const exact = await hostAnswering(jsonOf(limit), "acme/s0001@1");
    const read = await exact.client().request("GET", "/keyholder/v1/verify", undefined, undefined, { maxBytes: limit, unread: true });
    expect(read).toEqual({ status: 200, body: { pad: "a".repeat(limit - 10) } });
    const over = await hostAnswering(jsonOf(limit + 1), "acme/s0001@1");
    expect(await over.client().request("GET", "/keyholder/v1/verify", undefined, undefined, { maxBytes: limit, unread: true })).toEqual({ status: 200, body: null, unread: { verifyRef: "acme/s0001@1", reason: "bound" } });
    // Only a request that reads like verify takes the header: any other fails as before (second review, point 2).
    await expect(over.client().request("GET", "/keyholder/v1/chains", undefined, undefined, { maxBytes: limit, unread: false })).rejects.toThrow("the host's answer is too long");
  });

  it("an answer over the bound without the verify header fails the request as before", async () => {
    const over = await hostAnswering(jsonOf(4097), null);
    await expect(over.client().request("GET", "/keyholder/v1/verify", undefined, undefined, { maxBytes: 4096, unread: true })).rejects.toThrow("the host's answer is too long");
  });

  it("every other request keeps 8 MiB: an answer one byte over it fails, the same bytes pass the bound verify asks with (S4)", async () => {
    const over = await hostAnswering(jsonOf(CHANNEL_ANSWER_BYTES + 1), null);
    for (const path of ["/keyholder/v1/chains", "/keyholder/v1/integrity"]) await expect(over.client().request("GET", path)).rejects.toThrow("the host's answer is too long");
    await expect(over.client().request("POST", "/keyholder/v1/attestations", { statement: "s", signature: "s" })).rejects.toThrow("the host's answer is too long");
    expect((await over.client().request("GET", "/keyholder/v1/verify", undefined, undefined, VERIFY_ANSWER)).status).toBe(200);
    expect(CHANNEL_ANSWER).toEqual({ maxBytes: CHANNEL_ANSWER_BYTES, unread: false });
    expect(VERIFY_ANSWER).toEqual({ maxBytes: VERIFY_ANSWER_BYTES, unread: true });
  });
});

describe("the answers of the re-seal paths (16.19 4j-3)", () => {
  it("an item of a document of the ceiling fits the bound of verify; start and blob read past 8 MiB with it, other posts not", async () => {
    const task = largestTask(MAX_DOCUMENT_BYTES);
    const item = { scope: task.scope, sid: task.sid, n: task.n, epoch: task.epoch, blob_sha256: task.blob_sha256, blob: task.blob, valid_until: "2099-12-31", document_date: "2099-12-31", dates: task.dates, maps: [] };
    const answer = ResealAnswer.parse({ run: "rs-abcdefghijkl", stored: true, next: item });
    expect(Buffer.byteLength(JSON.stringify(answer))).toBeGreaterThan(CHANNEL_ANSWER_BYTES);
    expect(Buffer.byteLength(JSON.stringify(answer))).toBeLessThanOrEqual(VERIFY_ANSWER_BYTES);
    expect(RESEAL_ANSWER).toEqual({ maxBytes: VERIFY_ANSWER_BYTES, unread: false });
    const over = await hostAnswering(jsonOf(CHANNEL_ANSWER_BYTES + 1), null);
    expect((await over.client().request("POST", RESEAL_START_PATH, { statement: "s", signature: "s" }, undefined, RESEAL_ANSWER)).status).toBe(200);
    expect((await over.client().postFrame(RESEAL_BLOB_PATH, Buffer.from("{}\nx", "utf8"), undefined, RESEAL_ANSWER)).status).toBe(200);
    await expect(over.client().postFrame(RESEAL_BLOB_PATH, Buffer.from("{}\nx", "utf8"))).rejects.toThrow("the host's answer is too long");
  });
});
