import { beforeAll, describe, expect, it, vi } from "vitest";
import { ScopeLockedError } from "../../src/db/scope-store.js";
import type { SealedOps } from "../../src/ops/sealed-app.js";
import type { ReportFile, ReportFs } from "../../src/sealed/integrity-report.js";
import type { SealedManifest } from "../../src/sealed/statements.js";
import { devApp, devEnv } from "../http/fixture.js";
import { KEYGEN, signStatement } from "../helpers/sealed-keys.js";
import { insert } from "../support/db.js";
import { report, REPORT_DIR, REPORT_MOUNTS } from "../support/integrity.js";
import { opsFixture, type OpsFixture } from "../support/ops.js";
import { chainKeys, pinEpoch, strictSet, type ChainKeys } from "../support/sealed-chain.js";

// The ops routes of the integrity manifest (architecture.md §16.16, 4f-1c) over the real stores. Keys are made by
// ssh-keygen in a tmpdir; the report's file system is injected; every value is invented.

const NOW = new Date("2026-11-10T10:05:00.000Z");
const NS = "groundnote-sealed-manifest";
let keys: ChainKeys;

beforeAll(async () => {
  keys = await chainKeys();
});

function reportFs(file: ReportFile): ReportFs {
  return { mountinfo: () => REPORT_MOUNTS, open: () => file };
}

const GOOD: ReportFile = { kind: "file", uid: 0, mode: 0o644, bytes: Buffer.from(JSON.stringify(report("2026-11-10T10:00:00Z"))) };

function sealed(file: ReportFile = GOOD, integrity = true): SealedOps {
  return {
    instance: "inst-a",
    keygen: KEYGEN,
    reportFs: reportFs(file),
    config: {
      scopes: { acme: { tier: "strict", detection: "off" } },
      kinds: { "tax-id": { form: "value", min_tier: "strict" } },
      subject_types: ["person", "organisation"],
      max_document_bytes: 20_971_520,
      purposes: {},
      release: { operation_max_days: 7, auto_wait_s: 20, delivery_ttl_s: 30 },
      ...(integrity ? { integrity: { report_dir: REPORT_DIR } } : {}),
    },
  };
}

async function withHead(ops: SealedOps = sealed()): Promise<OpsFixture> {
  const f = opsFixture({ sealed: ops, now: () => NOW });
  f.stores.scopes.create("acme");
  await pinEpoch(f.stores.scopes.open("acme"), keys, strictSet(keys, 1));
  return f;
}

async function signedBody(f: OpsFixture, change: Partial<SealedManifest> = {}): Promise<{ statement: string; signatures: { scope: string; signature: string }[] }> {
  const manifest = { ...(JSON.parse((await draft(f)).statement) as SealedManifest), ...change };
  const signed = signStatement(keys.online, NS, manifest);
  return { statement: Buffer.from(signed.bytes).toString("utf8"), signatures: [{ scope: "acme", signature: signed.signature }] };
}

async function submitted(f: OpsFixture, body: unknown): Promise<[number, unknown]> {
  const answer = await f.post("/ops/sealed/manifest", body);
  return [answer.status, await answer.json()];
}

async function draft(f: OpsFixture): Promise<{ statement: string; seq: number; heads: unknown }> {
  const answer = await f.post("/ops/sealed/manifest/draft");
  expect(answer.status).toBe(200);
  return (await answer.json()) as { statement: string; seq: number; heads: unknown };
}

describe("ops routes of the integrity manifest", () => {
  it("answer sealed-off without the sealed block", async () => {
    const f = opsFixture({ now: () => NOW });
    for (const answer of [await f.post("/ops/sealed/manifest/draft"), await f.get("/ops/sealed/manifest"), await f.post("/ops/sealed/manifest", {})]) {
      expect([answer.status, await answer.json()]).toEqual([409, { error: "sealed-off" }]);
    }
  });

  it("need the ops token", async () => {
    const f = await withHead();
    expect((await f.post("/ops/sealed/manifest/draft", undefined, null)).status).toBe(401);
    expect((await f.get("/ops/sealed/manifest", null)).status).toBe(401);
    expect((await f.get("/ops/sealed/manifest")).status).toBe(200);
    const unsigned = await f.post("/ops/sealed/manifest", await signedBody(f), null);
    expect([unsigned.status, await (await f.get("/ops/sealed/manifest")).json()]).toEqual([401, { manifest: null }]);
  });

  it("draft: 503 sealed-manifest-report-missing with its reason, absent without sealed.integrity", async () => {
    const cases: [SealedOps, string][] = [
      [sealed(GOOD, false), "absent"],
      [sealed({ kind: "absent" }), "absent"],
      [sealed({ kind: "unreadable" }), "unreadable"],
      [sealed({ ...GOOD, mode: 0o666 }), "writable"],
      [sealed({ ...GOOD, bytes: Buffer.from(JSON.stringify(report("2026-11-10T09:00:00Z"))) }), "stale"],
    ];
    for (const [ops, reason] of cases) {
      const f = opsFixture({ sealed: ops, now: () => NOW });
      const answer = await f.post("/ops/sealed/manifest/draft");
      expect([answer.status, await answer.json()]).toEqual([503, { error: "sealed-manifest-report-missing", reason }]);
    }
  });

  it("draft: the canonical manifest with the next seq and each scope's heads; without a strict head nothing to sign", async () => {
    const empty = opsFixture({ sealed: sealed(), now: () => NOW });
    const none = await empty.post("/ops/sealed/manifest/draft");
    expect([none.status, await none.json()]).toEqual([409, { error: "sealed-no-sealing-head" }]);
    const f = await withHead();
    const answer = await draft(f);
    expect(answer).toMatchObject({ seq: 1, heads: [{ scope: "acme", strict: 1, standard: null }] });
    expect(JSON.parse(answer.statement)).toMatchObject({ v: 1, instance: "inst-a", seq: 1, at: NOW.toISOString(), values: report("x").values });
  });

  it("submit stores the signed draft once; GET answers it as the newest; seq and scope refusals", async () => {
    const f = await withHead();
    expect(await (await f.get("/ops/sealed/manifest")).json()).toEqual({ manifest: null });
    const manifest = JSON.parse((await draft(f)).statement) as SealedManifest;
    const signed = signStatement(keys.online, NS, manifest);
    const body = { statement: Buffer.from(signed.bytes).toString("utf8"), signatures: [{ scope: "acme", signature: signed.signature }] };
    const missing = await f.post("/ops/sealed/manifest", { ...body, signatures: [{ scope: "beta", signature: signed.signature }] });
    expect([missing.status, await missing.json()]).toEqual([400, { error: "sealed-manifest-scope-signature" }]);
    const stored = await f.post("/ops/sealed/manifest", body);
    expect(stored.status).toBe(201);
    expect(await stored.json()).toMatchObject({ seq: 1, statement_sha256: expect.stringMatching(/^[0-9a-f]{64}$/) as unknown });
    const again = await f.post("/ops/sealed/manifest", body);
    expect([again.status, await again.json()]).toEqual([409, { error: "sealed-manifest-seq" }]);
    expect(await (await f.get("/ops/sealed/manifest")).json()).toMatchObject({ manifest: { seq: 1, statement: body.statement, signatures: body.signatures } });
    expect((await draft(f)).seq).toBe(2);
    expect(f.stores.logs.join("\n")).not.toContain(body.statement);
  });

  it("submit: 400 validation-failed for a body that is not the schema, a statement over 32 KiB included", async () => {
    const f = await withHead();
    const bodies: unknown[] = [undefined, {}, { statement: "{}", signatures: [] }, { statement: "{}", signatures: [{ scope: "acme", signature: "x" }], extra: 1 }, { statement: "x".repeat(32_769), signatures: [{ scope: "acme", signature: "x" }] }];
    for (const body of bodies) {
      const answer = await f.post("/ops/sealed/manifest", body);
      expect([answer.status, ((await answer.json()) as { error: string }).error]).toEqual([400, "validation-failed"]);
    }
  });

  it("two submits of one manifest at once store it once, the second is sealed-manifest-seq", async () => {
    const f = await withHead();
    const manifest = JSON.parse((await draft(f)).statement) as SealedManifest;
    const signed = signStatement(keys.online, NS, manifest);
    const body = { statement: Buffer.from(signed.bytes).toString("utf8"), signatures: [{ scope: "acme", signature: signed.signature }] };
    const answers = await Promise.all([f.post("/ops/sealed/manifest", body), f.post("/ops/sealed/manifest", body)]);
    expect(answers.map((answer) => answer.status).sort()).toEqual([201, 409]);
  });

  it("submit: 503 sealed-manifest-report-missing (absent) without sealed.integrity, as the draft and the channel", async () => {
    const f = await withHead();
    const body = await signedBody(f);
    const off = opsFixture({ sealed: sealed(GOOD, false), stores: f.stores, now: () => NOW });
    expect(await submitted(off, body)).toEqual([503, { error: "sealed-manifest-report-missing", reason: "absent" }]);
  });

  it("submit: 400 sealed-not-a-signer for a signature by an enrolled holder's auth_key", async () => {
    const f = await withHead();
    insert(f.stores.ops.db, "key_holder", { id: "h-a1b2c3d4", kind: "always-on", recipient: "age1qerfunden", auth_key: keys.online.publicKey, enrolled_at: NOW.toISOString(), revoked_at: null });
    expect(await submitted(f, await signedBody(f))).toEqual([400, { error: "sealed-not-a-signer" }]);
  });

  it("submit: 409 sealed-chain-fork for another hash of the head, 409 sealed-head-moved for a head pinned after the draft", async () => {
    const f = await withHead();
    const body = await signedBody(f);
    const draftAnswer = await draft(f);
    const head = (JSON.parse(draftAnswer.statement) as SealedManifest).epochs;
    expect(await submitted(f, await signedBody(f, { epochs: head.map((entry) => ({ ...entry, sha256: "f".repeat(64) })) }))).toEqual([409, { error: "sealed-chain-fork" }]);
    await pinEpoch(f.stores.scopes.open("acme"), keys, strictSet(keys, 2));
    expect(await submitted(f, body)).toEqual([409, { error: "sealed-head-moved" }]);
  });

  it("submit and draft: 503 scope-locked for a scope locked until restart", async () => {
    const f = await withHead();
    const body = await signedBody(f);
    vi.spyOn(f.stores.scopes, "open").mockImplementation(() => {
      throw new ScopeLockedError("acme", "quick-check-failed");
    });
    expect(await submitted(f, body)).toEqual([503, { error: "scope-locked" }]);
    const drafted = await f.post("/ops/sealed/manifest/draft");
    expect([drafted.status, await drafted.json()]).toEqual([503, { error: "scope-locked" }]);
  });

  it("the public app never answers the manifest routes, with no token, the ops token or the dev token", async () => {
    const env = devEnv();
    const pub = devApp(env);
    try {
      for (const [method, path] of [["POST", "/ops/sealed/manifest/draft"], ["GET", "/ops/sealed/manifest"], ["POST", "/ops/sealed/manifest"]] as const) {
        for (const token of [undefined, env.GROUNDNOTE_OPS_TOKEN, env.GROUNDNOTE_DEV_MCP_TOKEN]) {
          const answer = await pub.app.request(path, { method, headers: token === undefined ? {} : { authorization: `Bearer ${token}` } });
          expect([401, 404], `${method} ${path} ${String(answer.status)}`).toContain(answer.status);
        }
      }
    } finally {
      pub.close();
    }
  });
});
