import { once } from "node:events";
import { chmodSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import type { ServerResponse } from "node:http";
import { connect, type AddressInfo, type Socket } from "node:net";
import { dirname, join } from "node:path";
import { createAdaptorServer } from "@hono/node-server";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { csrfToken } from "../../src/auth/csrf.js";
import { BackupLock } from "../../src/backup/lock.js";
import { KeyDirectory } from "../../src/keys/directory.js";
import { keyedDirectory, unseal } from "../support/keys.js";
import { runBackup } from "../../src/backup/run.js";
import type { RunAnswer } from "../../src/backup/schemas.js";
import { vacuumInto, type Snapshot } from "../../src/backup/snapshot.js";
import type { Db } from "../../src/db/connection.js";
import type { Right } from "../../src/db/ops-store.js";
import { OpsStore } from "../../src/db/ops-store.js";
import { REDACTED_TEXT } from "../../src/db/redaction-columns.js";
import { ScopeStore } from "../../src/db/scope-store.js";
import { REMEDY } from "../../src/graph/errors.js";
import { listen } from "../../src/http/listen.js";
import { jsonLogger } from "../../src/log.js";
import { signPreview } from "../../src/redaction/preview.js";
import { oldBackups, startFollowUpBackup } from "../../src/redaction/redact.js";
import { FollowUpBackup } from "../../src/redaction/schemas.js";
import { replayIntoLive, retryPendingPurges } from "../../src/redaction/replay.js";
import { DEFAULT_OPTIONS } from "../../src/search/lexical/options.js";
import { compactResponse } from "../../src/search/compact.js";
import type { JevClient } from "../../src/search/rerank/jev-client.js";
import { RerankStage } from "../../src/search/rerank/stage-c.js";
import { SearchResponse } from "../../src/search/schemas.js";
import type { RerankSearchStage } from "../../src/search/search.js";
import { annotateForeign, renderResultForModel } from "../../src/security/model-output.js";
import { jamieRequest, mailRequest } from "../domain/sources-fixtures.js";
import { accessApp, AUD, body, PUBLIC_URL, type AppFixture, type FixtureOptions } from "../http/fixture.js";
import { postProposal, proposalBody, serviceBearer, storeSources } from "../http/proposal-fixtures.js";
import { canaryWord, CITING, ENTITY, filesHolding, LINK, MAIL, PAGE, RULE, seedCanary } from "../support/canary.js";
import { insert, NOW, tempDir } from "../support/db.js";
import { opsFixture } from "../support/ops.js";
import { CLI_ROUTES } from "../../src/ops/cli-routes.js";
import { OpsStatus } from "../../src/ops/schemas.js";

const ANNA = "anna@example.org";
const BOB = "bob@example.org";
const SECRET_FREE_LOG = /source\/|mail:<|rule\/acme|entity\/acme|link\/acme/;

const fixtures: AppFixture[] = [];

/** The lock as the route holds it when a redaction has finished. */
function held(lock: BackupLock): () => void {
  const release = lock.tryAcquire("redact");
  if (release === null) throw new Error("the lock is free in these tests");
  return release;
}

const words: string[] = [];
/** The process log of every test holds no canary and no ref (docs/redaction.md 4.4, §13 R4). */
afterEach(() => {
  for (const f of fixtures.splice(0)) {
    f.close();
    for (const line of f.logs) {
      expect(line).not.toMatch(SECRET_FREE_LOG);
      for (const word of words) expect(line).not.toContain(word);
    }
  }
  words.length = 0;
});

interface Flow {
  f: AppFixture;
  db: Db;
  word: string;
  jwt: string;
  csrf: string;
  get(path: string, jwt?: string): Promise<Response>;
  preview(target: string, scope?: string): Promise<Record<string, unknown>>;
  post(payload: unknown, headers?: Record<string, string>): Promise<Response>;
  form(fields: Record<string, string | string[]>, headers?: Record<string, string>): Promise<Response>;
  redact(target: string, overrides?: Record<string, unknown>): Promise<Response>;
}

async function flow(rights: Right[] = ["read", "decide", "redact"], options: FixtureOptions = {}, scopes: string[] = ["acme", "beta"]): Promise<Flow> {
  const f = await accessApp(scopes, options);
  fixtures.push(f);
  f.person(ANNA, scopes, rights);
  const db = f.stores.scopes.open("acme");
  const word = canaryWord();
  words.push(word);
  seedCanary(db, word);
  f.stores.scopes.recordWrite("acme");
  const jwt = await f.sign({ email: ANNA }, { aud: AUD.approval });
  const csrf = csrfToken(String(f.env.GROUNDNOTE_SESSION_SECRET), ANNA);
  const get = (path: string, as: string = jwt): Promise<Response> => Promise.resolve(f.app.request(path, { headers: { "cf-access-jwt-assertion": as } }));
  const post = (payload: unknown, headers: Record<string, string> = {}): Promise<Response> =>
    Promise.resolve(
      f.app.request("/v1/redactions", {
        method: "POST",
        headers: { "cf-access-jwt-assertion": jwt, "content-type": "application/json", origin: PUBLIC_URL, csrf, ...headers },
        body: JSON.stringify(payload),
      }),
    );
  const preview = async (target: string, scope = "acme"): Promise<Record<string, unknown>> => {
    const response = await get(`/v1/redactions/preview?scope=${scope}&target=${encodeURIComponent(target)}`);
    expect(response.status).toBe(200);
    return body(response);
  };
  const form = (fields: Record<string, string | string[]>, headers: Record<string, string> = {}): Promise<Response> => {
    const params = new URLSearchParams();
    for (const [name, value] of Object.entries(fields)) for (const one of [value].flat()) params.append(name, one);
    return Promise.resolve(
      f.app.request("/v1/redactions", {
        method: "POST",
        headers: { "cf-access-jwt-assertion": jwt, "content-type": "application/x-www-form-urlencoded", origin: PUBLIC_URL, ...headers },
        body: params.toString(),
      }),
    );
  };
  const redact = async (target: string, overrides: Record<string, unknown> = {}): Promise<Response> => {
    const shown = await preview(target);
    return post({ preview: shown.preview, targets: [target], category: "confidential", confirm: target, ...overrides });
  };
  return { f, db, word, jwt, csrf, get, preview, post, form, redact };
}

/** An agent's entity without a review: what "Structure changes" lists. */
function pendingEntity(s: Flow): void {
  const { db } = s;
  const { grant } = serviceBearer(s.f);
  const at = "2026-03-12T10:00:00Z";
  insert(db, "entity", { seq: 9, id: "acme-e0009", scope: "acme", created_at: at, created_by: "agent" });
  insert(db, "entity_version", { id: "acme-e0009", version: 1, type: "department", name: "Neue Abteilung", aliases: "[]", parent_id: null, status: "unconfirmed", valid_from: "2026-03-12", valid_to: null, evidence: null, change: "create", channel: "mcp", changed_by: grant, changed_at: at, reason: "angelegt" });
  insert(db, "entity_closure", { ancestor_id: "acme-e0009", descendant_id: "acme-e0009", depth: 0 });
}

describe("the right redact", () => {
  it("a service grant is refused at the ops API and at the database; a person's is accepted", async () => {
    const ops = opsFixture();
    ops.stores.scopes.create("acme");
    const service = await ops.post("/ops/grants", { kind: "service", auth: "bearer", scopes: ["acme"], rights: ["redact"], label: "feeder" });
    expect(service.status).toBe(400);
    expect((await service.json() as { error: string }).error).toBe("validation-failed");
    const person = await ops.post("/ops/grants", { kind: "person", email: ANNA, scopes: ["acme"], rights: ["redact"] });
    expect(person.status).toBe(201);
    const { grants } = await (await ops.get("/ops/grants")).json() as { grants: { rights: string[] }[] };
    expect(grants.map((g) => g.rights)).toEqual([["redact"]]);
    expect(() =>
      ops.stores.ops.createGrant({ kind: "service", auth: "bearer", identity: "hash-of-a-token-for-a-test", scopes: ["acme"], rights: ["redact"], label: null }),
    ).toThrow("redact-person-only");
  });

  it("the CLI has no route for it, and GET /ops/status names the newest tombstone per scope", async () => {
    expect(Object.entries(CLI_ROUTES).filter(([name, route]) => name.includes("redact") || route.path.includes("redact"))).toEqual([]);
    const ops = opsFixture();
    ops.stores.scopes.create("acme");
    ops.stores.ops.journalRedactions([{ id: "acme-t0001", scope: "acme", seq: 1, target: "rule/acme-0001", category: "other", decidedBy: "person:1", decidedByIdentity: ANNA, redactedAt: NOW.toISOString(), rotateRequested: false }]);
    const status = OpsStatus.parse(await (await ops.get("/ops/status")).json());
    expect(status.scopes.find((scope) => scope.scope === "acme")).toMatchObject({ newest_redaction_at: NOW.toISOString(), last_backup_at: null });
    expect(status.scopes.find((scope) => scope.scope === "beta")?.newest_redaction_at).toBeNull();
    expect(ops.stores.ops.newestRedactionAt("acme")).toBe(NOW.toISOString());
  });
});

describe("who may redact (docs/redaction.md 5.2, 5.5)", () => {
  it("a service identity on these routes is 403 channel-not-allowed", async () => {
    const s = await flow();
    s.f.service("feeder.example", ["acme"], ["read", "propose"]);
    const service = await s.f.sign({ common_name: "feeder.example" }, { aud: AUD.approval });
    for (const path of ["/v1/redactions/preview?scope=acme&target=rule/acme-0001", "/approval/redact?scope=acme"]) {
      expect((await s.get(path, service)).status, path).toBe(403);
    }
    const posted = await s.post({}, { "cf-access-jwt-assertion": service });
    expect(posted.status).toBe(403);
    expect(await body(posted)).toEqual({ error: "channel-not-allowed" });
  });

  it("a person with decide but no redact is 403 at the preview and with a valid token at step 5", async () => {
    const s = await flow(["read", "decide"]);
    const page = await s.get("/approval/redact?scope=acme");
    expect(page.status).toBe(403);
    const json = await s.get(`/v1/redactions/preview?scope=acme&target=rule/${RULE}`);
    expect(await body(json)).toEqual({ error: "channel-not-allowed" });
    const preview = signPreview(String(s.f.env.GROUNDNOTE_SESSION_SECRET), {
      v: 1, scope: "acme", primary: `rule/${RULE}`, offered: [], stamp: {}, identity: ANNA, exp: Math.floor(NOW.getTime() / 1000) + 60,
    });
    const posted = await s.post({ preview, targets: [`rule/${RULE}`], category: "other", confirm: `rule/${RULE}` });
    expect(posted.status).toBe(403);
    expect(await body(posted)).toEqual({ error: "channel-not-allowed" });
  });

  it("a foreign scope is 403 scope-not-allowed", async () => {
    const f = await accessApp(["acme", "beta"]);
    fixtures.push(f);
    f.person(ANNA, ["acme"], ["read", "redact"]);
    const jwt = await f.sign({ email: ANNA }, { aud: AUD.approval });
    const response = await f.app.request(`/v1/redactions/preview?scope=beta&target=source/${encodeURIComponent(MAIL)}`, { headers: { "cf-access-jwt-assertion": jwt } });
    expect(response.status).toBe(403);
    expect(await body(response)).toEqual({ error: "scope-not-allowed" });
  });

  it.each([
    ["no token", {}, { origin: PUBLIC_URL }],
    ["a wrong token", { csrf: "x".repeat(43) }, { origin: PUBLIC_URL }],
    ["a foreign origin", {}, { origin: "https://evil.example.org" }],
  ])("a form with %s is 403 csrf-failed and removes nothing", async (_label, extra, headers) => {
    const s = await flow();
    const shown = await s.preview(`rule/${RULE}`);
    const fields: Record<string, string> = { preview: String(shown.preview), targets: `rule/${RULE}`, category: "other", confirm: `rule/${RULE}`, ...extra };
    const response = await s.form("csrf" in extra || headers.origin === PUBLIC_URL ? fields : { ...fields, csrf: s.csrf }, headers);
    expect(response.status).toBe(403);
    expect(await response.text()).toContain("Error 403: csrf-failed");
    expect(s.db.prepare("SELECT count(*) AS n FROM redaction").get()).toEqual({ n: 0 });
  });
});

describe("the check order of POST /v1/redactions", () => {
  it("a wrong or absent category is 400 category-unknown before the schema and the token", async () => {
    const s = await flow();
    for (const payload of [{ category: "because" }, {}, "text"]) {
      const response = await s.post(payload);
      expect(response.status).toBe(400);
      expect(await body(response)).toEqual({ error: "category-unknown" });
    }
    const schema = await s.post({ category: "other" });
    expect(await body(schema)).toMatchObject({ error: "validation-failed" });
  });

  it("a token of another person, a changed token and an expired one are 409", async () => {
    let now = NOW;
    const s = await flow(undefined, { now: () => now });
    const target = `rule/${RULE}`;
    const shown = await s.preview(target);
    const request = { preview: shown.preview, targets: [target], category: "other", confirm: target };

    s.f.person(BOB, ["acme"], ["read", "redact"]);
    const bob = await s.f.sign({ email: BOB }, { aud: AUD.approval });
    const foreign = await s.post(request, { "cf-access-jwt-assertion": bob, csrf: csrfToken(String(s.f.env.GROUNDNOTE_SESSION_SECRET), BOB) });
    expect(foreign.status).toBe(409);
    expect(await body(foreign)).toEqual({ error: "preview-invalid" });

    const changed = await s.post({ ...request, preview: `${String(shown.preview)}x` });
    expect(await body(changed)).toEqual({ error: "preview-invalid" });

    now = new Date(NOW.getTime() + 15 * 60_000);
    const expired = await s.post(request, { "cf-access-jwt-assertion": await s.f.sign({ email: ANNA }, { aud: AUD.approval, expiresInS: 3600 }) });
    expect(expired.status).toBe(409);
    expect(await body(expired)).toEqual({ error: "preview-expired" });
  });

  it("confirm other than the primary is 400, a target the preview did not offer too", async () => {
    const s = await flow();
    const target = `rule/${RULE}`;
    const shown = await s.preview(target);
    const mismatch = await s.post({ preview: shown.preview, targets: [target], category: "other", confirm: `rule/${CITING}` });
    expect(mismatch.status).toBe(400);
    expect(await body(mismatch)).toEqual({ error: "confirmation-mismatch" });
    const foreign = await s.post({ preview: shown.preview, targets: [target, `rule/${CITING}`], category: "other", confirm: target });
    expect(await body(foreign)).toMatchObject({ error: "validation-failed" });
    const without = await s.post({ preview: shown.preview, targets: [`link/${LINK}`], category: "other", confirm: target });
    expect(await body(without)).toMatchObject({ error: "validation-failed" });
  });

  it("a target changed since the preview is 409 preview-outdated; nothing is removed", async () => {
    const s = await flow();
    const target = "source/jamie:canary";
    const shown = await s.preview(target);
    insert(s.db, "source_segment", { source_id: "jamie:canary", n: 2, start_s: 5, speaker: null, text: "ein weiterer Abschnitt" });
    const response = await s.post({ preview: shown.preview, targets: [target], category: "other", confirm: target });
    expect(response.status).toBe(409);
    expect(await body(response)).toEqual({ error: "preview-outdated" });
    expect(s.db.prepare("SELECT count(*) AS n FROM redaction").get()).toEqual({ n: 0 });
  });

  /** A link that followed the proposal of `from` (D416): reason and evidence copy its quote. */
  function followLink(db: Db, from: string, to: string): string {
    const { seq } = db.prepare("SELECT coalesce(max(seq), 0) + 1 AS seq FROM link").get() as { seq: number };
    const id = `acme-l${String(seq).padStart(4, "0")}`;
    const at = NOW.toISOString();
    insert(db, "link", {
      follows_proposal: 1, seq, id, from_ref: from, to_ref: to, type: "corroborates", origin: "proposed", confidence: null,
      reason: "das Zitat der Regel", evidence: "das Zitat der Regel", valid_from: at, valid_to: null, created_at: at, created_by: "service:extraction",
    });
    return `link/${id}`;
  }

  it("a rule's follow link is required: without it 400, with it the redaction passes (D416)", async () => {
    const s = await flow();
    const target = `rule/${RULE}`;
    const follow = followLink(s.db, target, `rule/${CITING}`);
    const shown = await s.preview(target);
    const without = await s.post({ preview: shown.preview, targets: [target], category: "other", confirm: target });
    expect(without.status).toBe(400);
    expect(await body(without)).toMatchObject({ error: "validation-failed" });
    expect(s.db.prepare("SELECT count(*) AS n FROM redaction").get()).toEqual({ n: 0 });
    const done = await s.post({ preview: shown.preview, targets: [target, follow], category: "other", confirm: target });
    expect(done.status).toBe(200);
    expect(s.db.prepare("SELECT reason, evidence FROM link WHERE 'link/' || id = ?").get(follow)).toEqual({ reason: REDACTED_TEXT, evidence: null });
  });

  it("a follow link filed after the preview makes it outdated: 409, nothing is removed (D416)", async () => {
    const s = await flow();
    const target = `rule/${RULE}`;
    const shown = await s.preview(target);
    followLink(s.db, target, `rule/${CITING}`);
    const response = await s.post({ preview: shown.preview, targets: [target], category: "other", confirm: target });
    expect(response.status).toBe(409);
    expect(await body(response)).toEqual({ error: "preview-outdated" });
    expect(s.db.prepare("SELECT count(*) AS n FROM redaction").get()).toEqual({ n: 0 });
  });

  it("a Notion page is a target of the preview route; a malformed Notion id is not (D403)", async () => {
    const s = await flow();
    const shown = await s.preview(`source/${PAGE}`);
    expect(shown).toMatchObject({ scope: "acme", target: `source/${PAGE}`, affected: { source: 1, source_segment: 1 }, dependents: [] });
    const done = await s.post({ preview: shown.preview, targets: [`source/${PAGE}`], category: "confidential", confirm: `source/${PAGE}` });
    expect(done.status).toBe(200);
    expect(await body(done)).toMatchObject({ tombstones: [{ id: "acme-t0001", target: `source/${PAGE}` }], removed: { source: 1, source_segment: 1 } });
    expect(s.db.prepare("SELECT count(*) FROM passage WHERE source_id = ?").pluck().get(PAGE)).toBe(0);
    for (const target of ["source/notion:0C0C0C0C-0C0C-4C0C-8C0C-0C0C0C0C0C0C", "source/notion:0c0c0c0c0c0c4c0c8c0c0c0c0c0c0c0c", "source/notion:0c0c0c0c-0c0c-4c0c-8c0c-0c0c0c0c0c0c0"]) {
      const refused = await s.get(`/v1/redactions/preview?scope=acme&target=${encodeURIComponent(target)}`);
      expect(refused.status, target).toBe(400);
      expect(await body(refused), target).toMatchObject({ error: "validation-failed" });
    }
  });

  it("the second redaction of a target is 409 already-redacted, at the preview and with an old token", async () => {
    const s = await flow();
    const target = `rule/${RULE}`;
    const shown = await s.preview(target);
    const request = { preview: shown.preview, targets: [target], category: "other", confirm: target };
    expect((await s.post(request)).status).toBe(200);
    const twice = await s.post(request);
    expect(twice.status).toBe(409);
    expect(await body(twice)).toEqual({ error: "already-redacted" });
    const again = await s.get(`/v1/redactions/preview?scope=acme&target=${target}`);
    expect(await body(again)).toEqual({ error: "already-redacted" });
  });

  it("a redaction during a backup run is 409 backup-running; the lock is free again afterwards", async () => {
    const s = await flow();
    const target = `rule/${RULE}`;
    const release = s.f.lock.tryAcquire("run");
    const refused = await s.redact(target);
    expect(refused.status).toBe(409);
    expect(await body(refused)).toEqual({ error: "backup-running" });
    release?.();
    expect((await s.redact(target)).status).toBe(200);
    await s.f.lock.idle();
    expect(s.f.lock.running()).toBeNull();
  });

  it("the JSON answer is the RedactionResult with the removed counts, and a search_log row redact names tombstones and targets", async () => {
    const s = await flow();
    const target = `source/${MAIL}`;
    const shown = await s.preview(target);
    expect(shown.dependents).toEqual(expect.arrayContaining([{ ref: `rule/${CITING}`, kind: "rule", preselected: false, required: false }]));
    const response = await s.post({ preview: shown.preview, targets: [target], category: "erasure-request", confirm: target, rotate_key: true });
    expect(response.status).toBe(200);
    const result = await body(response);
    expect(result).toMatchObject({
      tombstones: [{ id: "acme-t0001", target }],
      purge: "litestream",
      rotation: "requested",
      backup: "litestream",
      old_backups: { oldest_state: "2026-10-06", readable_until: "2026-12-05", key_id: null },
    });
    expect((result.removed as Record<string, number>).source).toBe(1);
    const row = s.db.prepare("SELECT refs, outcome FROM search_log WHERE operation = 'redact'").get() as { refs: string; outcome: number };
    expect(JSON.parse(row.refs)).toEqual(["acme-t0001", target]);
    expect(s.f.stores.ops.redactionJournal("acme")[0]).toMatchObject({ rotateRequested: true });
  });
});

describe("the limiter (docs/redaction.md 5.2)", () => {
  it("decisions_per_minute applies to both routes", async () => {
    const s = await flow(undefined, { config: { limits: { requests_per_minute: 100, decisions_per_minute: 1, exports_per_hour: 1, login_attempts_per_minute: 1 } } });
    const path = `/v1/redactions/preview?scope=acme&target=rule/${RULE}`;
    expect((await s.get(path)).status).toBe(200);
    expect((await s.get(path)).status).toBe(429);
    expect((await s.post({})).status).toBe(429);
  });
});

describe("the limiter on the pages of the approval channel (docs/redaction.md 5.2)", () => {
  it("decisions_per_minute also counts the entry page and the result page", async () => {
    const s = await flow(undefined, { config: { limits: { requests_per_minute: 100, decisions_per_minute: 1, exports_per_hour: 1, login_attempts_per_minute: 1 } } });
    expect((await s.get(`/approval/redact?scope=acme&target=rule/${RULE}`)).status).toBe(200);
    expect((await s.get(`/approval/redact?scope=acme&target=rule/${RULE}`)).status).toBe(429);
    expect((await s.get("/approval/redactions/acme-t0001")).status).toBe(429);
  });
});

describe("writes to redacted targets (docs/redaction.md 3.4)", () => {
  it("proposing a redacted link again with the same ends is 409 redacted, not its read shape", async () => {
    const s = await flow();
    const { token } = serviceBearer(s.f, ["acme"], ["read", "propose"]);
    expect((await s.redact(`link/${LINK}`)).status).toBe(200);
    const response = await s.f.app.request("/v1/links", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ scope: "acme", from_ref: `rule/${CITING}`, to_ref: `entity/${ENTITY}`, type: "concerns", confidence: 0.9, reason: "gehört dazu" }),
    });
    expect(response.status).toBe(409);
    expect(await body(response)).toMatchObject({ error: "redacted", remedy: REMEDY.redacted });
  });

  // A standing dry run's copy of a scope file holds what the redaction erases, in its scope or in another the scrub
  // reaches (D499, security review 2): every run stops, also another scope's.
  it("a redaction stops the standing dry run of every scope, whose copy may still hold what was erased", async () => {
    const signals = new Map<string, AbortSignal>();
    const s = await flow(undefined, {
      wrapStandingDryRun: () => (_open, _path, scope, run) => {
        signals.set(scope, run.signal);
        return new Promise((_resolve, reject) => {
          run.signal.addEventListener("abort", () => {
            reject(new Error("stopped"));
          });
        });
      },
    });
    for (const scope of ["acme", "beta"]) {
      const started = await s.f.app.request("/approval/discard-policies/standing", {
        method: "POST",
        headers: { "cf-access-jwt-assertion": s.jwt, "content-type": "application/x-www-form-urlencoded", origin: PUBLIC_URL },
        body: new URLSearchParams({ scope, csrf: s.csrf }).toString(),
      });
      expect(started.status).toBe(303);
    }
    expect([...signals.entries()].map(([scope, signal]) => [scope, signal.aborted])).toEqual([["acme", false], ["beta", false]]);
    expect((await s.redact(`rule/${RULE}`)).status).toBe(200);
    expect([...signals.entries()].map(([scope, signal]) => [scope, signal.aborted])).toEqual([["acme", true], ["beta", true]]);
  });

  // A run on another scope that started after the redaction's first stop copied the lines the follow-up's scrub clears
  // (security review S1 of D499): after the scrub no `.standing-*` with the erased word may stay. The copy is laid down
  // once the answer is there and before the follow-up's turn, as such a run's copy would lie.
  it("after the scrub of other scopes no standing copy with the erased word stays in the data dir", async () => {
    const s = await flow();
    expect((await s.redact(`rule/${RULE}`)).status).toBe(200);
    const folder = join(s.f.stores.dataDir, ".standing-late");
    mkdirSync(folder);
    writeFileSync(join(folder, "scope.sqlite"), s.word);
    expect(filesHolding(s.f.stores.dataDir, s.word).filter((file) => file.includes(".standing-"))).toHaveLength(1);
    await s.f.lock.idle();
    expect(filesHolding(s.f.stores.dataDir, s.word).filter((file) => file.includes(".standing-"))).toEqual([]);
  });

  // Fail closed (security review of 41062a89): a copy the follow-up cannot remove holds the purge at `pending`.
  it("a standing copy the follow-up cannot remove holds the redaction's purge at pending", async () => {
    const s = await flow();
    expect((await s.redact(`rule/${RULE}`)).status).toBe(200);
    const locked = join(s.f.stores.dataDir, ".standing-stuck", "locked");
    mkdirSync(locked, { recursive: true });
    writeFileSync(join(locked, "scope.sqlite"), s.word);
    chmodSync(locked, 0o500);
    try {
      await s.f.lock.idle();
      expect(s.f.stores.ops.purgeState("acme-t0001")).toBe("pending");
    } finally {
      chmodSync(locked, 0o700);
    }
  });

  it("a decision on a redacted rule is 409 redacted, also from a form", async () => {
    const s = await flow();
    expect((await s.redact(`rule/${RULE}`)).status).toBe(200);
    const request = (headers: Record<string, string>, payload: string): Promise<Response> =>
      Promise.resolve(s.f.app.request(`/v1/rules/${RULE}/decision`, { method: "POST", headers: { "cf-access-jwt-assertion": s.jwt, origin: PUBLIC_URL, ...headers }, body: payload }));
    const json = await request({ "content-type": "application/json", csrf: s.csrf }, JSON.stringify({ decision: "reject", version: 2, reason: "weg damit" }));
    expect(json.status).toBe(409);
    expect((await body(json)).error).toBe("redacted");
    const form = await request({ "content-type": "application/x-www-form-urlencoded" }, new URLSearchParams({ decision: "reject", version: "2", reason: "weg damit", csrf: s.csrf }).toString());
    expect(form.status).toBe(409);
    expect(await form.text()).toContain("Error 409: redacted");
  });

  it("a proposal citing a redacted source is 409 redacted, not 422 quote-not-found; a rule that lost its source keeps reject and revoke, not confirm", async () => {
    const s = await flow();
    const { token } = serviceBearer(s.f);
    const source = await s.f.app.request("/v1/sources", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(jamieRequest()),
    });
    expect(source.status).toBe(201);
    const proposed = await postProposal(s.f, token, proposalBody());
    expect(proposed.status).toBe(201);
    const id = String((await body(proposed)).ref).replace(/^rule\/(.+)@\d+$/, "$1");
    expect((await s.redact("source/jamie:m-42")).status).toBe(200);

    const refused = await postProposal(s.f, token, proposalBody());
    expect(refused.status).toBe(409);
    expect(await body(refused)).toEqual({ error: "redacted" });

    const decide = (payload: unknown): Promise<Response> =>
      Promise.resolve(s.f.app.request(`/v1/rules/${id}/decision`, { method: "POST", headers: { "cf-access-jwt-assertion": s.jwt, "content-type": "application/json", origin: PUBLIC_URL, csrf: s.csrf }, body: JSON.stringify(payload) }));
    const confirm = await decide({ decision: "confirm", version: 1 });
    expect(confirm.status).toBe(409);
    expect((await body(confirm)).error).toBe("redacted");
    expect((await decide({ decision: "reject", version: 1, reason: "Die Quelle ist weg" })).status).toBe(200);
  });

  it("a raw guard reaching the error mapping is 409 redacted: a review of a redacted link", async () => {
    const s = await flow();
    insert(s.db, "link", { follows_proposal: 0, seq: 2, id: "acme-l0002", from_ref: `rule/${RULE}`, to_ref: `entity/${ENTITY}`, type: "concerns", origin: "proposed", confidence: 0.7, reason: "Grund", evidence: null, valid_from: "2026-03-12T10:00:00Z", valid_to: null, created_at: "2026-03-12T10:00:00Z", created_by: "service:1" });
    expect((await s.redact("link/acme-l0002")).status).toBe(200);
    const response = await s.f.app.request("/v1/reviews", {
      method: "POST",
      headers: { "cf-access-jwt-assertion": s.jwt, "content-type": "application/json", origin: PUBLIC_URL, csrf: s.csrf },
      body: JSON.stringify({ target: "link/acme-l0002", verdict: "confirm" }),
    });
    expect(response.status).toBe(409);
    expect((await body(response)).error).toBe("redacted");
  });

  it("a link to a redacted entity and a move under one answer redacted with a remedy", async () => {
    const s = await flow();
    const { token } = serviceBearer(s.f, ["acme"], ["read", "propose"]);
    expect((await s.redact(`entity/${ENTITY}`)).status).toBe(200);
    const response = await s.f.app.request("/v1/links", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ scope: "acme", from_ref: `rule/${RULE}`, to_ref: `entity/${ENTITY}`, type: "concerns", confidence: 0.9, reason: "gehört dazu" }),
    });
    expect(response.status).toBe(409);
    expect(await body(response)).toMatchObject({ error: "redacted", remedy: REMEDY.redacted });
  });
});

describe("a failure after the commit (docs/redaction.md 4.4)", () => {
  /** `VACUUM` fails as on a full disk; every other statement runs. */
  function vacuumFails(db: Db, code: string): { mockRestore(): void } {
    const exec = db.exec.bind(db);
    return vi.spyOn(db, "exec").mockImplementation((sql: string) => {
      if (sql === "VACUUM") throw new Database.SqliteError("database or disk is full", code);
      return exec(sql);
    });
  }

  it("answers 200 with purge pending, logs the code, starts the follow-up run, and the retry finishes it", async () => {
    let runs = 0;
    const backup = { kind: "copy", directory: realpathSync(tempDir("groundnote-copy-")), deadman_url: "https://hc.example.org/x", retention_days: 30, max_plain_bytes: 2 ** 30 };
    const s = await flow(undefined, { config: { backup }, backupRun: () => { runs++; return Promise.resolve({ ok: true, kind: "litestream", ran: false, started_at: NOW.toISOString(), finished_at: NOW.toISOString(), ops: null, scopes: [] }); } });
    const spy = vacuumFails(s.db, "SQLITE_FULL");
    let response: Response;
    try {
      response = await s.redact(`rule/${RULE}`);
    } finally {
      spy.mockRestore();
    }
    expect(response.status).toBe(200);
    expect(await body(response)).toMatchObject({ purge: "pending", backup: "started" });
    await s.f.lock.idle();
    expect(runs).toBe(1);
    expect(s.db.prepare("SELECT count(*) AS n FROM redaction").pluck().get()).toBe(1);
    expect(s.f.stores.scopes.lockReason("acme")).toBeUndefined();
    const line = s.f.logs.find((l) => l.includes("redaction-purge-failed")) ?? "";
    expect(JSON.parse(line)).toMatchObject({ scope: "acme", code: "SQLITE_FULL" });
    expect(s.f.stores.ops.openPurges("acme")).toEqual(["acme-t0001"]);
    retryPendingPurges({ configured: ["acme", "beta"], ops: s.f.stores.ops, lexical: DEFAULT_OPTIONS, backup: { kind: "copy", directory: "/nonexistent", deadman_url: "https://hc.example.org/x", retention_days: 30, max_plain_bytes: 2 ** 30 }, log: jsonLogger(() => undefined, () => NOW), dataDir: s.f.stores.dataDir }, new BackupLock(), (scope) => s.f.stores.scopes.open(scope));
    expect(s.f.stores.ops.openPurges("acme")).toEqual([]);
  });

  it("a purge state that could not be written stays journaled, and the retry takes it as well", async () => {
    const s = await flow();
    const setState = vi.spyOn(s.f.stores.ops, "setPurgeState").mockImplementationOnce(() => {
      throw new Database.SqliteError("disk I/O error", "SQLITE_IOERR");
    });
    const response = await s.redact(`rule/${RULE}`);
    expect(setState).toHaveBeenCalledOnce();
    expect(response.status).toBe(200);
    expect(await body(response)).toMatchObject({ purge: "pending" });
    expect(s.f.stores.ops.pendingPurgeScopes()).toEqual(["acme"]);
    retryPendingPurges({ configured: ["acme", "beta"], ops: s.f.stores.ops, lexical: DEFAULT_OPTIONS, backup: { kind: "copy", directory: "/nonexistent", deadman_url: "https://hc.example.org/x", retention_days: 30, max_plain_bytes: 2 ** 30 }, log: jsonLogger(() => undefined, () => NOW), dataDir: s.f.stores.dataDir }, new BackupLock(), (scope) => s.f.stores.scopes.open(scope));
    expect(s.f.stores.ops.pendingPurgeScopes()).toEqual([]);
    expect(s.f.stores.ops.purgeState("acme-t0001")).toBe("purged");
  });
});

describe("search terms in another scope (docs/redaction.md 4.4)", () => {
  const LOG_ROW = { at: NOW.toISOString(), grant_id: "service:1", channel: "api", operation: "search", outcome: 200, cross_scope: 1, refs: "[]", variants: "{}", stages: '{"a":1}', input_sha256: "c".repeat(64) };

  it("a search over two scopes: the redaction clears the terms in both files, bytes included, and keeps other rows", async () => {
    const s = await flow();
    const { token } = serviceBearer(s.f, ["acme", "beta"], ["read", "propose"]);
    const beta = s.f.stores.scopes.open("beta");
    const searched = await s.f.app.request("/v1/search", { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ scopes: ["acme", "beta"], cross_scope: true, text: s.word }) });
    expect(searched.status).toBe(200);
    insert(beta, "search_log", { ...LOG_ROW, id: "other", terms: '["anderes"]' });
    const betaFiles = (): string[] => filesHolding(join(s.f.stores.dataDir, "scopes"), s.word).filter((file) => file.includes("beta.sqlite"));
    // The positive controls: the term stands in the other file, as a row and as bytes.
    expect(JSON.stringify(beta.prepare("SELECT terms FROM search_log WHERE id <> 'other'").all())).toContain(s.word);
    expect(betaFiles().length).toBeGreaterThan(0);

    const response = await s.redact(`rule/${RULE}`);
    expect(response.status).toBe(200);
    await s.f.lock.idle();
    expect(beta.prepare("SELECT terms, stages FROM search_log WHERE id <> 'other'").all()).toEqual([{ terms: "[]", stages: "[]" }]);
    expect(beta.prepare("SELECT terms, stages FROM search_log WHERE id = 'other'").get()).toEqual({ terms: '["anderes"]', stages: '{"a":1}' });
    expect(betaFiles()).toEqual([]);
    expect(JSON.stringify(await body(response))).not.toContain("beta");
  });

  it("a locked scope is named in the process log, and the redaction answers 200", async () => {
    const s = await flow();
    s.f.stores.scopes.open("beta");
    s.f.stores.scopes.lockAfterFailedRedaction("beta");
    expect((await s.redact(`rule/${RULE}`)).status).toBe(200);
    await s.f.lock.idle();
    const line = s.f.logs.find((l) => l.includes("redaction-foreign-scrub-failed")) ?? "{}";
    expect(JSON.parse(line)).toMatchObject({ scope: "beta", code: "scope-locked" });
  });
});

describe("a tombstone without its row, after a restore of an older copy (docs/redaction.md 3.1)", () => {
  async function restored(): Promise<{ s: Flow; send: (path: string, payload: unknown) => Promise<Response> }> {
    const s = await flow();
    const { token } = serviceBearer(s.f, ["acme"], ["read", "propose"]);
    storeSources(s.f);
    const tombstone = s.db.prepare("INSERT INTO redaction (seq, id, target, category, decided_by, decided_by_identity, redacted_at) VALUES (?, ?, ?, 'other', 'person:1', ?, ?)");
    // The numbers the next rule, entity and link would get from `max(seq) + 1`.
    for (const [i, target] of ["rule/acme-0004", "entity/acme-e0002", "link/acme-l0002"].entries()) {
      tombstone.run(i + 1, `acme-t000${String(i + 1)}`, target, ANNA, NOW.toISOString());
    }
    const send = (path: string, payload: unknown): Promise<Response> =>
      Promise.resolve(s.f.app.request(path, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(payload) }));
    return { s, send };
  }

  it("a new rule gets a number no tombstone names and reads as a rule", async () => {
    const { s, send } = await restored();
    const response = await send("/v1/proposals", proposalBody());
    expect(response.status).toBe(201);
    expect(s.db.prepare("SELECT id FROM rule ORDER BY seq DESC LIMIT 1").pluck().get()).toBe("acme-0005");
    expect(s.db.prepare("SELECT status FROM current_version WHERE rule_id = 'acme-0005'").pluck().get()).toBe("proposed");
  });

  it("a new entity gets a number no tombstone names and reads as an entity", async () => {
    const { s, send } = await restored();
    const response = await send("/v1/entities", { scope: "acme", type: "department", name: "Neue Abteilung", parent_id: null });
    expect(response.status).toBe(201);
    expect(((await body(response)).entity as { id: string; name: string })).toMatchObject({ id: "acme-e0003", name: "Neue Abteilung" });
    expect(s.db.prepare("SELECT name FROM entity_current WHERE id = 'acme-e0003'").pluck().get()).toBe("Neue Abteilung");
  });

  it("a new link gets a number no tombstone names and reads as a link", async () => {
    const { send } = await restored();
    const response = await send("/v1/links", { scope: "acme", from_ref: `rule/${RULE}`, to_ref: `entity/${ENTITY}`, type: "concerns", confidence: 0.9, reason: "gehört dazu" });
    expect(response.status).toBe(201);
    const { link } = (await body(response)) as { link: { id: string; reason: string; redacted?: unknown } };
    expect(link).toMatchObject({ id: "acme-l0003", reason: "gehört dazu" });
    expect(link.redacted).toBeUndefined();
  });
});

describe("read paths (docs/redaction.md 5.6)", () => {
  function service(s: Flow): (path: string) => Promise<Response> {
    const { token, grant } = serviceBearer(s.f, ["acme"], ["read", "propose"]);
    expect(grant).toMatch(/^service:/);
    return (path) => Promise.resolve(s.f.app.request(path, { headers: { authorization: `Bearer ${token}` } }));
  }

  it("a redacted rule reads as Redacted, is in no list and no proposal list; approval shows who", async () => {
    const s = await flow();
    const read = service(s);
    expect((await s.redact(`rule/${CITING}`)).status).toBe(200);
    const redacted = { ref: `rule/${CITING}`, redacted: { at: NOW.toISOString(), category: "confidential" } };
    expect(await body(await read(`/v1/rules/${CITING}`))).toEqual(redacted);
    expect(await body(await read(`/v1/provenance/${CITING}`))).toEqual(redacted);
    const listed = await body(await read("/v1/rules?scope=acme"));
    expect((listed.rules as { rule_id: string }[]).map((r) => r.rule_id)).not.toContain(CITING);
    const page = await s.get(`/approval/rules/${CITING}`);
    const html = await page.text();
    expect(html).toContain("Endgültig gelöscht");
    expect(html).toContain(ANNA);
    expect(html).toContain("Vertraulich");
    expect(html).not.toContain(s.word);
  });

  it("a rule that only lost its source reads normally: marker quote, source Redacted, statement stays", async () => {
    const s = await flow();
    const read = service(s);
    expect((await s.redact(`source/${MAIL}`)).status).toBe(200);
    const redacted = { at: NOW.toISOString(), category: "confidential" };
    const rule = await body(await read(`/v1/rules/${CITING}`));
    const bundle = rule.bundle as { head: { title: string; excerpt: string; link: string | null; source: Record<string, unknown> }; groups: { kind: string; entries: unknown[] }[] };
    expect(bundle.head.title).toContain("Die Aussage bleibt");
    expect(bundle.head.source).toMatchObject({ quote: REDACTED_TEXT, link: null, redacted });
    expect(bundle.groups.find((g) => g.kind === "source")?.entries).toEqual([{ ref: `source/${MAIL}`, redacted }]);
    expect(JSON.stringify(rule)).not.toContain(s.word);
    const provenance = await body(await read(`/v1/provenance/${CITING}`));
    expect(provenance).toMatchObject({ quote: REDACTED_TEXT, source: { ref: `source/${MAIL}`, redacted }, excerpt: null, attachments: [] });
  });

  it("GET /v1/sources/:id: 200 Redacted for the feeder that stored it, the same 404 for anyone else", async () => {
    const s = await flow();
    const { token, grant } = serviceBearer(s.f);
    const other = serviceBearer(s.f);
    insert(s.db, "source", { id: "mail:<own@example.org>", kind: "mail", title: "Betreff", occurred_at: "2026-03-12T10:00:00Z", sender: null, thread: "mail:<own@example.org>", link: null, excerpt: "Inhalt", fulltext_sha256: "c".repeat(64), fetched_at: "2026-03-12T10:00:00Z", feeder: grant });
    expect((await s.redact("source/mail:<own@example.org>")).status).toBe(200);
    const path = `/v1/sources/${encodeURIComponent("mail:<own@example.org>")}?scope=acme`;
    const own = await s.f.app.request(path, { headers: { authorization: `Bearer ${token}` } });
    expect(own.status).toBe(200);
    expect(await body(own)).toEqual({ ref: "source/mail:<own@example.org>", redacted: { at: NOW.toISOString(), category: "confidential" } });
    const foreign = await s.f.app.request(path, { headers: { authorization: `Bearer ${other.token}` } });
    expect(foreign.status).toBe(404);
  });

  it("a redacted entity keeps its place in a path and a tree, and resolve cannot hit it", async () => {
    const s = await flow();
    const read = service(s);
    insert(s.db, "entity", { seq: 2, id: "acme-e0002", scope: "acme", created_at: "2026-03-12T10:00:00Z", created_by: "agent" });
    insert(s.db, "entity_version", { id: "acme-e0002", version: 1, type: "department", name: "Unterabteilung", aliases: "[]", parent_id: ENTITY, status: "unconfirmed", valid_from: "2026-03-12", valid_to: null, evidence: null, change: "create", channel: "mcp", changed_by: "service:1", changed_at: "2026-03-12T10:00:00Z", reason: "angelegt" });
    insert(s.db, "entity_closure", { ancestor_id: "acme-e0002", descendant_id: "acme-e0002", depth: 0 });
    insert(s.db, "entity_closure", { ancestor_id: ENTITY, descendant_id: "acme-e0002", depth: 1 });
    expect((await s.redact(`entity/${ENTITY}`)).status).toBe(200);
    const redacted = { ref: `entity/${ENTITY}`, redacted: { at: NOW.toISOString(), category: "confidential" } };
    expect(await body(await read(`/v1/entities/${ENTITY}/path`))).toEqual(redacted);
    const child = await body(await read("/v1/entities/acme-e0002/path"));
    expect(child.path).toEqual([redacted, expect.objectContaining({ id: "acme-e0002", name: "Unterabteilung" })]);
    const tree = await body(await read("/v1/entities?scope=acme"));
    expect(tree.nodes).toEqual([expect.objectContaining({ ...redacted, id: ENTITY, depth: 1 })]);
    expect((tree.nodes as Record<string, unknown>[])[0]).not.toHaveProperty("name");
    const resolved = await body(await read(`/v1/entities/resolve?scope=acme&q=${s.word}`));
    expect(resolved.candidates).toEqual([]);
    expect(JSON.stringify([child, tree, resolved])).not.toContain(s.word.slice(0, 16) + "x");
  });

  it("a redacted link keeps type and ends; reason and evidence are omitted", async () => {
    const s = await flow();
    const read = service(s);
    const target = `link/${LINK}`;
    expect((await s.redact(target)).status).toBe(200);
    const listed = await body(await read(`/v1/links?scope=acme&ref=rule/${CITING}`));
    const link = (listed.links as Record<string, unknown>[]).find((l) => l.id === LINK);
    expect(link).toMatchObject({ from_ref: `rule/${CITING}`, to_ref: `entity/${ENTITY}`, type: "concerns", redacted: { category: "confidential" } });
    expect(link).not.toHaveProperty("reason");
    expect(link).not.toHaveProperty("evidence");
  });

  it("is not listed as open or pending", async () => {
    const s = await flow();
    pendingEntity(s);
    const before = await (await s.get("/approval/structure?scope=acme")).text();
    expect(before).toContain('id="acme-e0009"');
    expect((await s.redact("entity/acme-e0009")).status).toBe(200);
    expect(await (await s.get("/approval/structure?scope=acme")).text()).not.toContain('id="acme-e0009"');
  });

  it("ref and category are server fields for the model; a Redacted leaves nothing in an untrusted block", () => {
    const value = { ref: `rule/${RULE}`, redacted: { at: NOW.toISOString(), category: "capture-error" } };
    expect(annotateForeign(value)).toEqual({ ...value, signals: [] });
    expect(renderResultForModel(annotateForeign({ ...value, ref: "link/acme-l0001" })).text).toContain("link/acme-l0001");
  });
});

describe("bundles and searches (docs/redaction.md 5.6)", () => {
  const search = (s: Flow, token: string, text: string): Promise<Response> =>
    Promise.resolve(s.f.app.request("/v1/search", { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ scopes: ["acme"], text }) }));
  const at = "2026-03-12T10:00:00Z";

  it("a redacted entity, thread mail and attachment count in the groups as Redacted; head.entities and related do not name them", async () => {
    const s = await flow();
    const { token, grant } = serviceBearer(s.f, ["acme"], ["read", "propose"]);
    pendingEntity(s);
    insert(s.db, "link", { follows_proposal: 0, seq: 5, id: "acme-l0005", from_ref: `rule/${CITING}`, to_ref: "entity/acme-e0009", type: "concerns", origin: "human", confidence: null, reason: "gehört dazu", evidence: null, valid_from: at, valid_to: null, created_at: at, created_by: grant });
    insert(s.db, "source", { id: "mail:<answer@example.org>", kind: "mail", title: "Antwort", occurred_at: at, sender: null, thread: MAIL, link: null, excerpt: "Danke", fulltext_sha256: "e".repeat(64), fetched_at: at, feeder: "service:1" });
    for (const target of ["entity/acme-e0009", "source/mail:<answer@example.org>", `source/${MAIL}`]) expect((await s.redact(target)).status, target).toBe(200);
    const redacted = { at: NOW.toISOString(), category: "confidential" };

    const found = await body(await search(s, token, "Aussage bleibt Löschung"));
    const bundle = (found.bundles as { head: { ref: string; title: string; entities: unknown[]; source: unknown }; groups: { kind: string; count: number; entries: unknown[] }[]; line: string }[]).find((b) => b.head.ref === `rule/${CITING}@2`);
    expect(bundle?.head.title, "the statement stays searchable").toContain("Die Aussage bleibt");
    expect(bundle?.head.source).toMatchObject({ quote: REDACTED_TEXT, redacted });
    expect(bundle?.head.entities).toEqual([]);
    const group = (kind: string): unknown[] | undefined => bundle?.groups.find((g) => g.kind === kind)?.entries;
    expect(group("entity")).toEqual([{ ref: "entity/acme-e0009", redacted }]);
    expect(group("source")).toEqual([{ ref: `source/${MAIL}`, redacted }]);
    expect(group("thread")).toEqual([{ ref: "source/mail:<answer@example.org>", redacted }]);
    expect(JSON.stringify(found)).not.toContain(s.word);

    const compact = compactResponse(SearchResponse.parse(found), (value) => JSON.stringify(value).length);
    expect(compact.bundles.find((b) => b.head.ref === `rule/${CITING}@2`)?.groups.find((g) => g.kind === "entity")?.refs).toEqual(["entity/acme-e0009"]);
    expect(compact.bundles[0]?.head.source).toHaveProperty("redacted");
    expect(compact.related.map((entry) => entry.ref)).not.toContain("entity/acme-e0009");
  });

  it("a head a redaction overtook while stage c was waiting does not leave the search", async () => {
    let redactMidway = false;
    const stage: RerankSearchStage = {
      name: "c",
      timeoutMs: 1000,
      availability: () => null,
      readiness: () => "on",
      start: () => ({
        run: ({ db, candidates }) => {
          if (redactMidway) db.exec(`INSERT INTO redaction (seq, id, target, category, decided_by, decided_by_identity, redacted_at) VALUES (1, 'acme-t0001', 'rule/${RULE}', 'other', 'person:1', '${ANNA}', '${NOW.toISOString()}')`);
          return Promise.resolve({ state: "ran", reason: null, candidates: [...candidates] });
        },
      }),
    };
    const s = await flow(undefined, { stages: { b: null, c: stage } });
    const { token } = serviceBearer(s.f, ["acme"], ["read", "propose"]);
    const heads = async (): Promise<string[]> => ((await body(await search(s, token, s.word))).bundles as { head: { ref: string } }[]).map((b) => b.head.ref);
    expect(await heads(), "positive control").toContain(`rule/${RULE}@2`);
    redactMidway = true;
    expect(await heads()).not.toContain(`rule/${RULE}@2`);
  });

  it("stage c never sends a redacted statement to its provider", async () => {
    const s = await flow();
    const sent: string[][] = [];
    const client: JevClient = {
      score: (input) => {
        sent.push([...input.statements]);
        return Promise.resolve({ ok: true, scores: input.statements.map(() => 1), usage: { calls: 1, unmeteredCalls: 0, inputTokens: 1, outputTokens: 1 } });
      },
    };
    const reranker = { enabled: true, provider: "typesafe", model: "jev-1.14.0", monthly_cap_usd: 5, monthly_cap_usd_per_grant: 1, monthly_cap_usd_agents: 1, timeout_ms: 1000, threshold: 0.5, threshold_proactive: 0.5 } as const;
    const stage = new RerankStage({ reranker, scopes: [{ name: "acme", reranker: true, providers_allowed: ["typesafe"] }], client, ops: s.f.stores.ops, zone: "Europe/Berlin", now: () => NOW, log: jsonLogger(() => undefined, () => NOW) });
    const candidates = [RULE, CITING].map((ruleId, i) => ({ scope: "acme", ruleId, seq: i + 1, version: 2, score: 1 }));
    expect((await s.redact(`rule/${RULE}`)).status).toBe(200);
    const request = stage.start({ query: { text: "lieferzeit", terms: ["lieferzeit"], variants: {}, includeProposals: false, proactive: false }, grantId: "service:1", deadline: Number.MAX_SAFE_INTEGER, signal: new AbortController().signal });
    const outcome = await request.run({ scope: "acme", db: s.db, candidates });
    expect(outcome.state).toBe("ran");
    expect(sent).toHaveLength(1);
    expect(sent[0]).toHaveLength(1);
    expect(sent[0]?.[0]).toContain("Die Aussage bleibt");
  });
});

describe("the pages (docs/redaction.md 5.3)", () => {
  it("P9: entry page, a source without any rule is redacted by form, re-delivery here is source-conflict, into the other scope 201", async () => {
    const s = await flow();
    const { token } = serviceBearer(s.f, ["acme", "beta"], ["read", "propose"]);
    const deliver = (scope: string): Promise<Response> =>
      Promise.resolve(s.f.app.request("/v1/sources", {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify(mailRequest({ scope, attachments: [] })),
      }));
    const id = "mail:<abc@example.org>";
    expect((await deliver("acme")).status).toBe(201);

    const entry = await s.get("/approval/redact?scope=acme");
    expect(entry.status).toBe(200);
    expect(entry.headers.get("content-security-policy")).toContain("form-action 'self'");
    const entryHtml = await entry.text();
    for (const text of ["Endgültig löschen", "Ein endgültig gelöschter Inhalt lässt sich nicht wiederherstellen. Die Zeile bleibt mit einem Grabstein stehen.", "Verweis auf den Gegenstand", "Vorschau anzeigen"]) {
      expect(entryHtml).toContain(text);
    }

    const preview = await s.get(`/approval/redact?scope=acme&target=${encodeURIComponent(`source/${id}`)}`);
    const page = await preview.text();
    for (const text of [
      "Endgültig löschen: Vorschau", "Das wird entfernt", "Das bleibt", "Kennung, Art, Zeitpunkt und der Grabstein bleiben stehen.",
      "Grund", "Löschanspruch", "Vertraulich", "Fehlerfassung, auch falscher Bereich", "Sonstiges",
      "Kein Freitext: Ein Grund könnte den gelöschten Inhalt wiederholen.",
      "Früher geht es nur, wenn der Betreiber den Schlüssel rotiert und den alten vernichtet.",
      "Rotation des Bereichsschlüssels anfordern (nach einem Löschanspruch empfohlen)",
      "Zur Bestätigung den Verweis noch einmal eingeben", "Abbrechen", "Lieferzeit Haken",
    ]) {
      expect(page, text).toContain(text);
    }
    const token2 = /name="preview" value="([^"]+)"/.exec(page)?.[1];
    expect(token2).toBeDefined();

    const done = await s.form({ csrf: s.csrf, preview: token2 ?? "", targets: `source/${id}`, category: "capture-error", confirm: `source/${id}` });
    expect(done.status).toBe(303);
    expect(done.headers.get("location")).toBe("/approval/redactions/acme-t0001?backup=litestream");

    const result = await s.get(done.headers.get("location") ?? "");
    const shown = await result.text();
    for (const text of ["Endgültig gelöscht", "Inhalt und Indizes sind entfernt. Die Litestream-Replik muss der Betreiber neu anlegen.", "Fehlerfassung, auch falscher Bereich", ANNA, "Die Litestream-Replik muss der Betreiber neu anlegen."]) {
      expect(shown, text).toContain(text);
    }

    const again = await deliver("acme");
    expect(again.status).toBe(409);
    expect((await body(again)).error).toBe("source-conflict");
    expect((await deliver("beta")).status).toBe(201);
    expect(s.f.logs.some((line) => line.includes('"reason":"tombstone"'))).toBe(true);
  });

  it("the same source id in two scopes needs scope; each preview speaks of its own file", async () => {
    const s = await flow();
    const beta = s.f.stores.scopes.open("beta");
    const missing = await s.get(`/v1/redactions/preview?target=${encodeURIComponent(`source/${MAIL}`)}`);
    expect(missing.status).toBe(400);
    const none = await s.get(`/v1/redactions/preview?scope=beta&target=${encodeURIComponent(`source/${MAIL}`)}`);
    expect(none.status).toBe(404);
    expect((await s.preview(`source/${MAIL}`)).scope).toBe("acme");
    expect(beta.prepare("SELECT count(*) AS n FROM source").get()).toEqual({ n: 0 });
  });

  it("a ref whose own scope differs is 400, a missing target 404 in German on the page, a manual source and a version no target", async () => {
    const s = await flow();
    const wrong = await s.get(`/v1/redactions/preview?scope=beta&target=rule/${RULE}`);
    expect(wrong.status).toBe(400);
    expect((await body(wrong)).error).toBe("validation-failed");
    const page = await s.get("/approval/redact?scope=acme&target=rule/acme-9999");
    expect(page.status).toBe(404);
    expect(await page.text()).toContain("Diesen Gegenstand gibt es in diesem Bereich nicht.");
    for (const target of ["source/manual:person:1", `rule/${RULE}@1`, "attachment/jamie:canary#1"]) {
      expect((await s.get(`/v1/redactions/preview?scope=acme&target=${encodeURIComponent(target)}`)).status, target).toBe(400);
    }
    expect((await s.get("/approval/redact?scope=acme&target=")).status).toBe(200);
  });

  it("form errors speak German: category, confirmation, expired token", async () => {
    let now = NOW;
    const s = await flow(undefined, { now: () => now });
    const target = `rule/${RULE}`;
    const shown = await s.preview(target);
    const fields = { csrf: s.csrf, preview: String(shown.preview), targets: target, confirm: target };
    const category = await s.form(fields);
    expect(category.status).toBe(400);
    expect(await category.text()).toContain("Bitte einen der vier Gründe wählen.");
    const confirm = await s.form({ ...fields, category: "other", confirm: `rule/${CITING}` });
    expect(await confirm.text()).toContain("Der eingegebene Verweis stimmt nicht mit dem Gegenstand überein.");
    now = new Date(NOW.getTime() + 15 * 60_000);
    const expired = await s.form({ ...fields, category: "other" }, { "cf-access-jwt-assertion": await s.f.sign({ email: ANNA }, { aud: AUD.approval, expiresInS: 3600 }) });
    expect(await expired.text()).toContain("Die Vorschau gilt 15 Minuten und ist abgelaufen. Bitte neu öffnen.");
  });

  it("links only for a grant with redact on the scope", async () => {
    const s = await flow();
    pendingEntity(s);
    const link = "Endgültig löschen";
    const finding = (flowed: Flow): void => {
      const { grant } = serviceBearer(flowed.f);
      insert(flowed.db, "secret_finding", { source_id: MAIL, ruleset: "r1", patterns: "[]", grant_id: grant, channel: "api", found_at: "2026-03-12T10:00:00Z" });
    };
    finding(s);
    const pages = ["/approval", `/approval/rules/${RULE}`, "/approval/structure?scope=acme", "/approval/exceptions?scope=acme"];
    for (const path of pages) expect(await (await s.get(path)).text(), path).toContain(link);
    const without = await flow(["read", "decide"]);
    pendingEntity(without);
    finding(without);
    for (const path of pages) expect(await (await without.get(path)).text(), path).not.toContain(link);
  });
});

describe("the follow-up backup (docs/redaction.md 7.1)", () => {
  function copyConfig(): { directory: string; config: Record<string, unknown> } {
    const directory = join(tempDir(), "copies");
    mkdirSync(directory, { mode: 0o700 });
    return { directory, config: { backup: { kind: "copy", directory, deadman_url: "https://hc.example.org/x", retention_days: 30, max_plain_bytes: 2 ** 30 } } };
  }

  it("does not wait for the run, and its copy holds no canary; the result page reads last_backup_at", async () => {
    const { directory, config } = copyConfig();
    let open = (): void => undefined;
    const gate = new Promise<void>((resolve) => { open = resolve; });
    const held: Snapshot = async (source, target) => {
      await gate;
      await vacuumInto(source, target);
    };
    const holder: { f?: AppFixture; keys?: KeyDirectory } = {};
    const run = (): Promise<RunAnswer> => {
      const f = holder.f;
      if (f === undefined) throw new Error("no fixture");
      return runBackup({ dataDir: f.stores.dataDir, backup: { kind: "copy", directory, deadman_url: "https://hc.example.org/x", retention_days: 30, max_plain_bytes: 2 ** 30 }, configured: ["acme", "beta"], scopes: f.stores.scopes, ops: f.stores.ops, snapshot: held, now: () => NOW, keyDir: holder.keys ?? new KeyDirectory(undefined) });
    };
    const s = await flow(undefined, { config, backupRun: run });
    holder.f = s.f;
    holder.keys = await keyedDirectory(s.f.stores.ops);
    for (const target of [`rule/${RULE}`, "source/jamie:canary", `source/${MAIL}`, `source/${PAGE}`, `entity/${ENTITY}`, `link/${LINK}`, "rule/acme-0003"]) {
      if (target !== `rule/${RULE}`) await s.f.lock.idle();
      const response = await s.redact(target);
      if (target === `rule/${RULE}`) {
        expect(response.status).toBe(200);
        expect((await body(response)).backup).toBe("started");
        expect(s.f.lock.running()).toBe("run");
        const pending = await s.get("/approval/redactions/acme-t0001?backup=started");
        const open1 = await pending.text();
        expect(open1).toContain("Eine neue Sicherung ohne diesen Inhalt wird gerade erstellt.");
        expect(open1).toContain("Noch keine neue Sicherung seit dieser Löschung. Bitte den Betreiber informieren, wenn das so bleibt.");
        expect(await body(await s.redact(`rule/${CITING}`))).toEqual({ error: "backup-running" });
        open();
      }
    }
    await s.f.lock.idle();
    const copy = await unseal(join(directory, "scopes", "acme.sqlite.age"), holder.keys, "acme");
    expect(filesHolding(dirname(copy), s.word)).toEqual([]);
    expect(s.f.stores.ops.getBackupState("acme")?.lastBackupAt).toBe(NOW.toISOString());
    const after = await (await s.get("/approval/redactions/acme-t0001")).text();
    expect(after).toContain("Inhalt und Indizes sind entfernt, die Datei ist bereinigt.");
    expect(after).toContain("Neue Sicherung erstellt:");
    expect(after).not.toContain("Noch keine neue Sicherung");
    expect(s.f.stores.ops.newestRedactionAt("acme")).toBe(NOW.toISOString());
  });

  it.each([
    ["an exception", (): Promise<RunAnswer> => Promise.reject(Object.assign(new Error(`disk full at /secret/path`), { code: "ENOSPC" })), "ENOSPC"],
    ["a failed answer", (): Promise<RunAnswer> => Promise.resolve({ ok: false, kind: "copy", ran: true, started_at: NOW.toISOString(), finished_at: NOW.toISOString(), ops: null, scopes: [] }), "backup-run-failed"],
  ])("%s never reaches the request; the process log says redaction-backup-failed with scope and code", async (_label, run, code) => {
    const { config } = copyConfig();
    const s = await flow(undefined, { config, backupRun: run });
    const response = await s.redact(`rule/${RULE}`);
    expect(response.status).toBe(200);
    expect((await body(response)).backup).toBe("started");
    await s.f.lock.idle();
    const line = s.f.logs.find((l) => l.includes("redaction-backup-failed"));
    expect(JSON.parse(line ?? "{}")).toMatchObject({ scope: "acme", code });
    expect(line).not.toContain("/secret/path");
    expect(await (await s.get("/approval/redactions/acme-t0001")).text()).toContain("Noch keine neue Sicherung seit dieser Löschung.");
  });

  it("the follow-up takes over the lock the redaction holds, so no job gets between them and the clearing always runs", async () => {
    const logs: string[] = [];
    const log = jsonLogger((line) => logs.push(line), () => NOW);
    const lock = new BackupLock();
    const never = (): Promise<RunAnswer> => Promise.reject(new Error("must not run"));
    const litestream = { kind: "litestream", replica: { bucket: "b" } } as unknown as Parameters<typeof startFollowUpBackup>[0]["backup"];
    const cleared: (string | null)[] = [];
    const scrub = (): void => {
      cleared.push(lock.running());
    };
    expect(startFollowUpBackup({ lock, release: held(lock), run: never, backup: litestream, log, scrub, answered: Promise.resolve() }, "acme")).toBe("litestream");
    expect(lock.running()).toBe("redact");
    expect(lock.tryAcquire("probe")).toBeNull();
    await lock.idle();
    expect(cleared).toEqual(["redact"]);
    expect(lock.running()).toBeNull();
    const copy = { kind: "copy", directory: "/nonexistent", deadman_url: "https://hc.example.org/x", retention_days: 30, max_plain_bytes: 2 ** 30 } as const;
    const answer: RunAnswer = { ok: true, kind: "copy", ran: true, started_at: NOW.toISOString(), finished_at: NOW.toISOString(), ops: null, scopes: [] };
    expect(startFollowUpBackup({ lock, release: held(lock), run: () => Promise.resolve(answer), backup: copy, log, scrub, answered: Promise.resolve() }, "acme")).toBe("started");
    expect(lock.running()).toBe("run");
    expect(lock.tryAcquire("probe")).toBeNull();
    await lock.idle();
    expect(cleared).toEqual(["redact", "run"]);
    expect(logs).toEqual([]);
  });

  it("there is no answer for a follow-up that did not start, so no link can name one", () => {
    expect(FollowUpBackup.options).toEqual(["started", "litestream"]);
  });

  it("a failing clearing goes to the process log and the run still starts", async () => {
    const logs: string[] = [];
    const lock = new BackupLock();
    let ran = false;
    const copy = { kind: "copy", directory: "/nonexistent", deadman_url: "https://hc.example.org/x", retention_days: 30, max_plain_bytes: 2 ** 30 } as const;
    const run = (): Promise<RunAnswer> => {
      ran = true;
      return Promise.resolve({ ok: true, kind: "copy", ran: true, started_at: NOW.toISOString(), finished_at: NOW.toISOString(), ops: null, scopes: [] });
    };
    const scrub = (): void => {
      throw new Error("boom with /secret/path");
    };
    startFollowUpBackup({ lock, release: held(lock), run, backup: copy, log: jsonLogger((line) => logs.push(line), () => NOW), scrub, answered: Promise.resolve() }, "acme");
    await lock.idle();
    expect(ran).toBe(true);
    expect(logs.join("")).toContain("redaction-foreign-scrub-failed");
    expect(logs.join("")).not.toContain("/secret/path");
  });

  describe("the clearing of another scope leaves the answer alone (docs/redaction.md 4.4)", () => {
    const HIT = { at: NOW.toISOString(), grant_id: "service:1", channel: "api", operation: "search", outcome: 200, cross_scope: 1, refs: "[]", variants: "{}", stages: '{"a":1}', input_sha256: "c".repeat(64) };
    const termOf = (db: Db): unknown => db.prepare("SELECT terms FROM search_log WHERE id = 'hit'").pluck().get();
    const runAnswer: RunAnswer = { ok: true, kind: "copy", ran: true, started_at: NOW.toISOString(), finished_at: NOW.toISOString(), ops: null, scopes: [] };

    it("the answer first, then the clearing under the lock, then the run on a clean file", async () => {
      const seen: unknown[] = [];
      const opened: Db[] = [];
      const s = await flow(undefined, {
        config: { backup: { kind: "copy", directory: "/nonexistent", deadman_url: "https://hc.example.org/x", retention_days: 30, max_plain_bytes: 2 ** 30 } },
        backupRun: () => {
          seen.push(opened.map(termOf));
          return Promise.resolve(runAnswer);
        },
      });
      const beta = s.f.stores.scopes.open("beta");
      opened.push(beta);
      insert(beta, "search_log", { ...HIT, id: "hit", terms: JSON.stringify([s.word]) });
      expect((await s.redact(`rule/${RULE}`)).status).toBe(200);
      expect(termOf(beta)).toBe(JSON.stringify([s.word]));
      expect(s.f.lock.running()).toBe("run");
      await s.f.lock.idle();
      expect(termOf(beta)).toBe("[]");
      expect(seen).toEqual([["[]"]]);
    });

    it("through a real socket: the response has finished when the first row is cleared", async () => {
      const s = await flow();
      const beta = s.f.stores.scopes.open("beta");
      insert(beta, "search_log", { ...HIT, id: "hit", terms: JSON.stringify([s.word]) });
      let outgoing: ServerResponse | undefined;
      const finished: boolean[] = [];
      const transaction = beta.transaction.bind(beta);
      vi.spyOn(beta, "transaction").mockImplementation(((fn: never) => {
        finished.push(outgoing?.writableFinished === true);
        return transaction(fn);
      }) as never);
      const server = createAdaptorServer({ fetch: (request, env) => {
        outgoing = env.outgoing as ServerResponse;
        return s.f.app.fetch(request, env);
      } });
      await new Promise<void>((resolve) => { server.listen(0, "127.0.0.1", resolve); });
      const { port } = server.address() as AddressInfo;
      const shown = await s.preview(`rule/${RULE}`);
      const target = `rule/${RULE}`;
      const response = await fetch(`http://127.0.0.1:${String(port)}/v1/redactions`, {
        method: "POST",
        headers: { "cf-access-jwt-assertion": s.jwt, "content-type": "application/json", origin: PUBLIC_URL, csrf: s.csrf },
        body: JSON.stringify({ preview: shown.preview, targets: [target], category: "confidential", confirm: target }),
      });
      expect(response.status).toBe(200);
      await response.text();
      await s.f.lock.idle();
      await new Promise<void>((resolve) => { server.close(() => { resolve(); }); });
      expect(finished).toEqual([true]);
      expect(termOf(beta)).toBe("[]");
    });

    describe("a response that never closes while the lock waits for it", () => {
      const COPY = { kind: "copy", directory: "/nonexistent", deadman_url: "https://hc.example.org/x", retention_days: 30, max_plain_bytes: 2 ** 30 } as const;
      interface Env {
        outgoing: ServerResponse;
      }
      interface Scene {
        s: Flow;
        beta: Db;
        runs: () => number;
        request: string;
        client: (handle: (request: Request, env: Env) => Promise<Response>) => Promise<Socket>;
        done: () => Promise<void>;
      }

      /** The redaction through a real socket; the test decides what the server does with each request. */
      async function scene(): Promise<Scene> {
        let runs = 0;
        const s = await flow(undefined, {
          config: { backup: COPY },
          backupRun: () => {
            runs++;
            return Promise.resolve(runAnswer);
          },
        });
        const beta = s.f.stores.scopes.open("beta");
        insert(beta, "search_log", { ...HIT, id: "hit", terms: JSON.stringify([s.word]) });
        const target = `rule/${RULE}`;
        const shown = await s.preview(target);
        const json = JSON.stringify({ preview: shown.preview, targets: [target], category: "confidential", confirm: target });
        const request = `POST /v1/redactions HTTP/1.1\r\nHost: 127.0.0.1\r\ncf-access-jwt-assertion: ${s.jwt}\r\ncontent-type: application/json\r\norigin: ${PUBLIC_URL}\r\ncsrf: ${s.csrf}\r\ncontent-length: ${String(Buffer.byteLength(json))}\r\n\r\n${json}`;
        let server: ReturnType<typeof createAdaptorServer> | undefined;
        const sockets: Socket[] = [];
        return {
          s,
          beta,
          runs: () => runs,
          request,
          client: async (handle) => {
            server = createAdaptorServer({ fetch: (incoming, env) => handle(incoming, env as Env) });
            await new Promise<void>((resolve) => { server?.listen(0, "127.0.0.1", resolve); });
            const { port } = server.address() as AddressInfo;
            const socket = connect(port, "127.0.0.1");
            sockets.push(socket);
            socket.on("error", () => undefined);
            await once(socket, "connect");
            return socket;
          },
          done: async () => {
            for (const socket of sockets) socket.destroy();
            await new Promise<void>((resolve) => { server?.close(() => { resolve(); }); });
          },
        };
      }

      it("the client leaves before the route looks at the response: the lock comes back, clearing and run happen", async () => {
        const c = await scene();
        let handled = (): void => undefined;
        const finished = new Promise<void>((resolve) => { handled = resolve; });
        let closedAtRoute = false;
        const socket: Socket = await c.client(async (request, env) => {
          const text = await request.text();
          socket.destroy();
          if (!env.outgoing.closed) await once(env.outgoing, "close");
          closedAtRoute = env.outgoing.closed;
          const response = await c.s.f.app.fetch(new Request(request.url, { method: "POST", headers: request.headers, body: text }), env);
          handled();
          return response;
        });
        socket.write(c.request);
        await finished;
        await c.s.f.lock.idle();
        expect(closedAtRoute).toBe(true);
        expect(c.s.f.lock.running()).toBeNull();
        expect(c.runs()).toBe(1);
        expect(termOf(c.beta)).toBe("[]");
        await c.done();
      }, 10_000);

      it("the client leaves right after the answer: one run, and the lock comes back", async () => {
        const c = await scene();
        const socket = await c.client((request, env) => Promise.resolve(c.s.f.app.fetch(request, env)));
        socket.write(c.request);
        await once(socket, "data");
        socket.destroy();
        await once(socket, "close");
        await c.s.f.lock.idle();
        expect(c.runs()).toBe(1);
        expect(termOf(c.beta)).toBe("[]");
        expect(c.s.f.lock.running()).toBeNull();
        await c.done();
      });

      it("an answer queued behind a request that hangs, for a client that reads nothing: the limit frees the lock, and exactly once", async () => {
        const c = await scene();
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        try {
          let handled = (): void => undefined;
          const finished = new Promise<void>((resolve) => { handled = resolve; });
          let letGo = (): void => undefined;
          const held = new Promise<void>((resolve) => { letGo = resolve; });
          let closed: Promise<unknown> = Promise.resolve();
          const socket = await c.client(async (request, env) => {
            if (new URL(request.url).pathname === "/held") {
              await held;
              return new Response("held");
            }
            closed = once(env.outgoing, "close");
            const response = await c.s.f.app.fetch(request, env);
            handled();
            return response;
          });
          socket.pause();
          socket.write(`GET /held HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n${c.request}`);
          await finished;
          expect(c.s.f.lock.running()).toBe("run");
          expect(c.runs()).toBe(0);
          expect(termOf(c.beta)).toBe(JSON.stringify([c.s.word]));
          await vi.advanceTimersByTimeAsync(29_999);
          expect(c.s.f.lock.running()).toBe("run");
          await vi.advanceTimersByTimeAsync(1);
          await c.s.f.lock.idle();
          expect(c.runs()).toBe(1);
          expect(termOf(c.beta)).toBe("[]");
          const next = c.s.f.lock.tryAcquire("probe");
          expect(next).not.toBeNull();
          letGo();
          await closed;
          expect(c.s.f.lock.running()).toBe("probe");
          expect(c.runs()).toBe(1);
          next?.();
        } finally {
          vi.useRealTimers();
        }
        await c.done();
      });
    });
  });

  it("a read that fails after the commit is no 500: the tombstones stand, and the key id is only not known", async () => {
    const s = await flow();
    const target = `rule/${RULE}`;
    const shown = await s.preview(target);
    vi.spyOn(s.f.stores.ops, "currentKeyId").mockImplementation(() => {
      throw new Database.SqliteError("disk I/O error", "SQLITE_IOERR");
    });
    const response = await s.post({ preview: shown.preview, targets: [target], category: "confidential", confirm: target });
    expect(response.status).toBe(200);
    expect((await body(response)).old_backups).toMatchObject({ key_id: null });
    expect(s.f.logs.join("")).toContain("redaction-purge-failed");
    vi.restoreAllMocks();
    await s.f.lock.idle();
    expect(s.db.prepare("SELECT count(*) FROM redaction").pluck().get()).toBe(1);
  });

  it("old_backups names the days once a retention is configured", () => {
    const ops = opsFixture().stores.ops;
    expect(oldBackups(ops, "acme", 30, "2026-11-06", "2026-11-06")).toEqual({ oldest_state: "2026-10-07", readable_until: "2026-12-06", key_id: null });
  });
});

describe("a failed scope transaction (docs/redaction.md §7)", () => {
  it("answers 503 scope-locked, serves nothing until a restart replays the journal", async () => {
    const s = await flow();
    const target = `rule/${RULE}`;
    s.db.exec("CREATE TRIGGER audit_breaks BEFORE INSERT ON search_log WHEN NEW.operation = 'redact' BEGIN SELECT RAISE(ABORT, 'audit-broken'); END");
    const response = await s.redact(target);
    expect(response.status).toBe(503);
    expect(await body(response)).toEqual({ error: "scope-locked" });
    expect(s.f.stores.scopes.lockReason("acme")).toBe("redaction-replay-failed");
    expect(s.f.stores.ops.redactionJournal("acme").map((entry) => entry.target)).toEqual([target]);
    expect(s.f.lock.running()).toBeNull();
    expect((await s.get(`/v1/redactions/preview?scope=acme&target=rule/${CITING}`)).status).toBe(503);
    const log = s.f.logs.find((line) => line.includes("redaction-failed"));
    expect(JSON.parse(log ?? "{}")).toMatchObject({ scope: "acme", code: "SQLITE_CONSTRAINT_TRIGGER" });

    const { dataDir } = s.f.stores;
    s.f.close();
    fixtures.splice(fixtures.indexOf(s.f), 1);
    for (const line of s.f.logs) expect(line).not.toMatch(SECRET_FREE_LOG);
    const quiet = jsonLogger(() => undefined, () => NOW);
    const ops = OpsStore.open(dataDir, () => NOW);
    const scopes = new ScopeStore({ dataDir, scopes: ["acme", "beta"], ops, now: () => NOW, log: quiet, afterOpen: (scope, db) => { replayIntoLive({ configured: ["acme", "beta"], ops, lexical: DEFAULT_OPTIONS, backup: { kind: "copy", directory: "/nonexistent", deadman_url: "https://hc.example.org/x", retention_days: 30, max_plain_bytes: 2 ** 30 }, log: quiet, dataDir }, scope, db); } });
    const db = scopes.open("acme");
    expect(db.prepare("SELECT target FROM redaction").pluck().all()).toEqual([target]);
    expect(db.prepare("SELECT statement FROM rule_version WHERE rule_id = ?").pluck().get(RULE)).toBe(REDACTED_TEXT);
    scopes.close();
    ops.close();
  });
});

describe("the search log scrub (docs/redaction.md 4.4)", () => {
  async function search(s: Flow, token: string, text: string): Promise<void> {
    const response = await s.f.app.request("/v1/search", { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ scopes: ["acme"], text }) });
    expect(response.status).toBe(200);
  }

  it("a search for a word only in the excerpt, without a hit, is gone after the redaction; a foreign row stays", async () => {
    const s = await flow();
    const { token } = serviceBearer(s.f, ["acme"], ["read", "propose"]);
    const only = "fluxkompensator";
    insert(s.db, "source", { id: "mail:<only@example.org>", kind: "mail", title: "Keller", occurred_at: "2026-03-12T10:00:00Z", sender: null, thread: "mail:<only@example.org>", link: null, excerpt: `Der ${only} steht im Keller`, fulltext_sha256: "c".repeat(64), fetched_at: "2026-03-12T10:00:00Z", feeder: "service:1" });
    await search(s, token, only);
    await search(s, token, "dachgeschoss");
    const rows = (): { terms: string; variants: string; stages: string; input_sha256: string }[] =>
      s.db.prepare("SELECT terms, variants, stages, input_sha256 FROM search_log WHERE operation = 'search' ORDER BY at, id").all() as never;
    const before = rows();
    expect(before.some((row) => row.terms.includes(only))).toBe(true);
    expect(before.some((row) => row.terms.includes("dachgeschoss"))).toBe(true);
    const preview = await s.preview("source/mail:<only@example.org>");
    expect((preview.affected as Record<string, number>).log_rows).toBe(1);

    const response = await s.redact("source/mail:<only@example.org>");
    expect(response.status).toBe(200);
    expect(((await body(response)).removed as Record<string, number>).log_rows).toBe(1);

    const after = rows();
    expect(JSON.stringify(after)).not.toContain(only);
    expect(after.some((row) => row.terms.includes("dachgeschoss"))).toBe(true);
    expect(after.filter((row) => row.terms === "[]" && row.variants === "[]" && row.stages === "[]")).toHaveLength(1);
    expect(after.map((row) => row.input_sha256).sort()).toEqual(before.map((row) => row.input_sha256).sort());
    expect(s.db.prepare("SELECT input_sha256 FROM search_log WHERE terms = '[]'").pluck().get()).toBeTruthy();
    // The rest stated in §2: whoever searches for it again writes the term anew.
    await search(s, token, only);
    expect(JSON.stringify(rows())).toContain(only);
  });

  const row = { at: "2026-03-12T10:00:00Z", grant_id: "service:1", channel: "api", operation: "search", outcome: 200, cross_scope: 0, stages: '{"a":1}', input_sha256: "c".repeat(64) };
  const seed = (db: Db, id: string, term: string): void => {
    insert(db, "search_log", { ...row, id, refs: "[]", terms: JSON.stringify([term]), variants: "{}" });
  };
  const termsOf = (db: Db, id: string): unknown => db.prepare("SELECT terms FROM search_log WHERE id = ?").pluck().get(id);

  it("every kind of target: names from 3 characters, running text from 4, a foreign row stays", async () => {
    const s = await flow();
    const at = "2026-03-12T10:00:00Z";
    insert(s.db, "link", { follows_proposal: 0, seq: 3, id: "acme-l0003", from_ref: `rule/${RULE}`, to_ref: `entity/${ENTITY}`, type: "concerns", origin: "proposed", confidence: 0.7, reason: "abc Begründungswort", evidence: "belegwort", valid_from: at, valid_to: null, created_at: at, created_by: "service:1" });
    seed(s.db, "link-text", "begründungswort");
    seed(s.db, "link-evidence", "belegwort");
    seed(s.db, "short-text", "abc");
    seed(s.db, "foreign", "fremdwort");
    expect((await s.redact("link/acme-l0003")).status).toBe(200);
    expect(termsOf(s.db, "link-text")).toBe("[]");
    expect(termsOf(s.db, "link-evidence")).toBe("[]");
    expect(termsOf(s.db, "short-text"), "three characters of running text stay").toBe('["abc"]');
    expect(termsOf(s.db, "foreign")).toBe('["fremdwort"]');

    insert(s.db, "source", { id: "jamie:names", kind: "jamie", title: "Tag", occurred_at: at, sender: "Eva", thread: null, link: null, excerpt: null, fulltext_sha256: "d".repeat(64), fetched_at: at, feeder: "service:1" });
    seed(s.db, "short-name", "eva");
    seed(s.db, "two-chars", "ab");
    expect((await s.redact("source/jamie:names")).status).toBe(200);
    expect(termsOf(s.db, "short-name"), "a three-letter name goes").toBe("[]");
    expect(termsOf(s.db, "two-chars")).toBe('["ab"]');
    expect(termsOf(s.db, "foreign")).toBe('["fremdwort"]');
  });

  it("a rule target clears rows with a word of its statement or its keywords, also without a ref", async () => {
    const s = await flow();
    const statement = s.db.prepare("SELECT statement FROM rule_version WHERE rule_id = ? ORDER BY version DESC").pluck().get(RULE) as string;
    expect(statement).toContain(s.word);
    seed(s.db, "statement", s.word);
    seed(s.db, "foreign", "fremdwort");
    expect((await s.redact(`rule/${RULE}`)).status).toBe(200);
    expect(termsOf(s.db, "statement")).toBe("[]");
    expect(termsOf(s.db, "foreign")).toBe('["fremdwort"]');
  });
});

describe("POST /v1/redactions through the listener's idle timeout (D430)", () => {
  it("answers when the compaction takes longer than the idle timeout", { timeout: 15_000 }, async () => {
    const IDLE_MS = 200;
    // A copy backup retries a busy compaction with a wait in between; Litestream gets one attempt and never waits.
    const copy = { kind: "copy", directory: "/nonexistent", deadman_url: "https://hc.example.org/x", retention_days: 30, max_plain_bytes: 2 ** 30 } as const;
    const s = await flow(undefined, {
      config: { backup: copy },
      backupRun: () => Promise.resolve({ ok: true, kind: "litestream", ran: false, started_at: NOW.toISOString(), finished_at: NOW.toISOString(), ops: null, scopes: [] }),
    });
    const exec = s.db.exec.bind(s.db);
    const pragma = s.db.pragma.bind(s.db);
    let vacuums = 0;
    // The first `VACUUM` blocks longer than the idle time and a reader then holds the checkpoint back, so the purge
    // waits before its second attempt, which runs as usual.
    vi.spyOn(s.db, "exec").mockImplementation((sql: string) => {
      if (sql === "VACUUM") {
        vacuums += 1;
        if (vacuums === 1) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, IDLE_MS + 100);
      }
      return exec(sql);
    });
    let heldBack = false;
    vi.spyOn(s.db, "pragma").mockImplementation((source: string, options?: Database.PragmaOptions) => {
      const rows = pragma(source, options);
      if (source !== "wal_checkpoint(TRUNCATE)" || vacuums !== 1 || heldBack) return rows;
      heldBack = true;
      return [{ busy: 1, log: 0, checkpointed: 0 }];
    });
    const listener = await listen(s.f.app.fetch, "127.0.0.1", 0, IDLE_MS);
    onTestFinished(() => listener.close());
    const target = `rule/${RULE}`;
    const shown = await s.preview(target);

    const response = await fetch(`http://127.0.0.1:${String(listener.port)}/v1/redactions`, {
      method: "POST",
      headers: { "cf-access-jwt-assertion": s.jwt, "content-type": "application/json", origin: PUBLIC_URL, csrf: s.csrf },
      body: JSON.stringify({ preview: shown.preview, targets: [target], category: "confidential", confirm: target }),
    });

    expect(response.status).toBe(200);
    expect(await body(response)).toMatchObject({ tombstones: [{ target }] });
    expect(vacuums).toBe(2);
    await s.f.lock.idle();
  });
});
