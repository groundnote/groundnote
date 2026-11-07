import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseConfig } from "../../src/config/file.js";
import { cursorOf, pendingOf } from "../../src/connectors/runtime/state.js";
import { FakeIngestConnector } from "../../src/contracts/fakes/index.js";
import type { Db } from "../../src/db/connection.js";
import { toErrorResponse } from "../../src/http/errors.js";
import { registerNotionEvents, VERIFICATION_STREAM } from "../../src/http/routes/events-notion.js";
import { opsDbWith } from "../helpers/migrate-with.js";
import { validConfig } from "../support/config.js";

const PAGE = "0f1e2d3c-4b5a-4968-8776-655443322110";
const PATH = "/v1/events/notion/acme-notion";
const SECRET_ENV = "GROUNDNOTE_CONNECTOR_NOTION_ACME_HOOK";
const silentLog = { info: () => undefined, warn: () => undefined, error: () => undefined } as never;
const NOTION = { id: "acme-notion", kind: "ingest", system: "notion", scope: "acme", roots: ["workspace"], token_env: "GROUNDNOTE_CONNECTOR_NOTION_ACME", webhook_secret_env: SECRET_ENV };

let ops: Db;
beforeEach(() => {
  ops = opsDbWith([]);
});
afterEach(() => {
  ops.close();
});

/** The fake of package 0 checks `x-fake-signature: valid` and returns the refs of the body. */
function app(env: Record<string, string> = { [SECRET_ENV]: "set" }): Hono {
  const hono = new Hono();
  hono.onError((error) => toErrorResponse(error, { publicUrl: "https://groundnote.example.org", log: silentLog }));
  registerNotionEvents(hono, {
    config: parseConfig({ ...validConfig(), connectors: [NOTION] }),
    ops: { db: ops },
    connectors: new Map([["acme-notion", new FakeIngestConnector("notion")]]),
    env,
    now: () => new Date("2026-11-05T12:00:00.000Z"),
    log: silentLog,
  });
  return hono;
}

const post = (hono: Hono, body: string, headers: Record<string, string> = {}, path = PATH): Promise<Response> =>
  Promise.resolve(hono.request(path, { method: "POST", headers: { "content-type": "application/json", ...headers }, body }));

describe("POST /v1/events/notion/:connector", () => {
  it("queues the page ids of a signed event, lowercased, and nothing else", async () => {
    const response = await post(app(), JSON.stringify({ refs: [PAGE.toUpperCase(), "../etc/passwd", `data_source:${PAGE}`, `database:${PAGE}`, `block:${PAGE}`] }), { "x-fake-signature": "valid" });
    expect(response.status).toBe(202);
    expect(pendingOf(ops, "connector:acme-notion", 10)).toEqual([PAGE, `data_source:${PAGE}`, `database:${PAGE}`].sort());
  });

  it("refuses a wrong or missing signature and queues nothing", async () => {
    expect((await post(app(), JSON.stringify({ refs: [PAGE] }), { "x-fake-signature": "forged" })).status).toBe(401);
    expect((await post(app(), JSON.stringify({ refs: [PAGE] }))).status).toBe(401);
    expect(pendingOf(ops, "connector:acme-notion", 10)).toEqual([]);
  });

  it("answers an unknown connector like any refusal", async () => {
    expect((await post(app(), "{}", { "x-fake-signature": "valid" }, "/v1/events/notion/nope")).status).toBe(404);
  });

  it("keeps the first one-time verification token for the operator while no secret is set, and only then", async () => {
    const token = "secret_tok_0123456789abcdef";
    expect((await post(app({}), JSON.stringify({ verification_token: token }))).status).toBe(200);
    expect(cursorOf(ops, "connector:acme-notion", VERIFICATION_STREAM)).toBe(token);
    expect((await post(app({}), JSON.stringify({ verification_token: "secret_tok_replaced_by_someone" }))).status).toBe(200);
    expect(cursorOf(ops, "connector:acme-notion", VERIFICATION_STREAM)).toBe(token);
    expect((await post(app(), JSON.stringify({ verification_token: "secret_tok_replaced_by_someone" }))).status).toBe(401);
    expect(cursorOf(ops, "connector:acme-notion", VERIFICATION_STREAM)).toBe(token);
  });

  it("refuses a body over the limit", async () => {
    expect((await post(app(), JSON.stringify({ refs: [PAGE], pad: "x".repeat(70 * 1024) }), { "x-fake-signature": "valid" })).status).toBe(413);
  });
});
