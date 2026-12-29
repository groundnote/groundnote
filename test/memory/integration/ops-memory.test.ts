import { createHash } from "node:crypto";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { FakeExtractionModel } from "../../../src/contracts/fakes/extraction.js";
import { parseConfig } from "../../../src/config/file.js";
import { batchClient, internalModel, probeModel } from "../../../src/memory/models.js";
import { qualityFingerprint } from "../../../src/memory/ops.js";
import { RULESET } from "../../../src/decision/policy/ruleset.js";
import { PROMPT_VERSION } from "../../../src/extraction/profile.js";
import { searchSettings } from "../../../src/domain/rules.js";
import { ExtractionStatus } from "../../../src/extraction/ops-schemas.js";
import { EvalRunAnswer, EvalStatusAnswer } from "../../../src/ops/cli-eval.js";
import { FeedersStatus, NotionVerification } from "../../../src/ops/schemas.js";
import { startStack, type Stack } from "../../e2e/stack.js";
import { validConfig } from "../../support/config.js";
import { insert } from "../../support/db.js";
import { seedMeeting } from "../extraction/setup.js";
import { captureCase, evalDir, searchCases, writeSet } from "../quality/support.js";

const stacks: Stack[] = [];
afterEach(async () => {
  for (const s of stacks.splice(0)) await s.close();
});

const EXTRACTION = { enabled: true, runner: "external", provider: "local", model: "claude-test", price: { input_usd_per_mtok: 3, output_usd_per_mtok: 15 } };

async function stack(options: Parameters<typeof startStack>[1] = {}): Promise<Stack> {
  const s = await startStack("dev-token", { ...options, config: { memory: { extraction: EXTRACTION }, ...options.config } });
  stacks.push(s);
  expect((await s.ops("/ops/scopes", { name: "acme" })).status).toBe(201);
  return s;
}

describe("the memory routes of the ops socket (docs/memory/extraction.md §6, docs/memory/quality.md)", () => {
  it("answers the extraction status and backfill of a scope, and refuses an unknown one", async () => {
    const s = await stack();
    const status = ExtractionStatus.parse(await (await s.opsGet("/ops/extraction/acme")).json());
    expect(status).toMatchObject({ scope: "acme", enabled: true, overdue: 0 });
    expect(await (await s.ops("/ops/extraction/acme/backfill", {})).json()).toEqual({ scope: "acme", created: 0, secret_requeued: 0 });
    expect(await (await s.ops("/ops/extraction/acme/backfill", { expired: true })).json()).toEqual({ scope: "acme", created: 0, secret_requeued: 0 });
    expect((await s.ops("/ops/extraction/acme/backfill", { expired: "yes" })).status).toBe(400);
    expect((await s.ops("/ops/extraction/acme/backfill", { faults: true })).status).toBe(400);
    expect((await s.opsGet("/ops/extraction/nope")).status).toBe(400);
  });

  it("queues with cut only the scope it names, counts per reason, and a second call queues nothing (D438)", async () => {
    const s = await stack({ scopes: ["acme", "beta"] });
    expect((await s.ops("/ops/scopes", { name: "beta" })).status).toBe(201);
    const { profile_hash: hash } = ExtractionStatus.parse(await (await s.opsGet("/ops/extraction/acme")).json());
    const files = ["acme", "beta"].map((scope) => new Database(join(s.dataDir, "scopes", `${scope}.sqlite`)));
    const at = "2026-03-12T10:00:00Z";
    for (const db of files) {
      seedMeeting(db, "jamie:cut");
      insert(db, "extraction_job", { seq: 1, id: "j-0001", source_id: "jamie:cut", source_version: 1, profile_hash: hash, state: "failed", outcome: JSON.stringify({ state: "failed", error: "token-limit:300000" }), created_at: at, updated_at: at });
    }
    const states = (): unknown[] => files.map((db) => db.prepare("SELECT state FROM extraction_job").pluck().get());
    const preview = await (await s.ops("/ops/extraction/acme/backfill", { cut: true, dry_run: true })).json();
    expect(preview).toMatchObject({ scope: "acme", created: 1, cut: { token_limit: 1 }, dry_run: { versions_without_job: 0, queued_again: 1 } });
    expect(states()).toEqual(["failed", "failed"]);
    expect((await s.ops("/ops/extraction/acme/backfill", { cut: true, expired: true })).status).toBe(400);
    expect(await (await s.ops("/ops/extraction/acme/backfill", { cut: true })).json()).toEqual({ scope: "acme", created: 1, cut: { token_limit: 1, attachments_not_read: 0, token_limit_held: 0, estimate_exhausted: 0, estimate_exhausted_held: 0 } });
    expect(states()).toEqual(["queued", "failed"]);
    expect(await (await s.ops("/ops/extraction/acme/backfill", { cut: true })).json()).toEqual({ scope: "acme", created: 0, cut: { token_limit: 0, attachments_not_read: 0, token_limit_held: 0, estimate_exhausted: 0, estimate_exhausted_held: 0 } });
    expect((await s.ops("/ops/extraction/acme/backfill", { cut: "yes" })).status).toBe(400);
    for (const db of files) db.close();
  });

  it("refuses eval run while the service has no GROUNDNOTE_EVAL_DIR, never a directory from the request", async () => {
    const s = await stack();
    const res = await s.ops("/ops/eval/run", { scope: "acme" });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: "eval-dir-unset" });
    expect((await s.ops("/ops/eval/run", { dir: "/tmp" })).status).toBe(400);
  });

  it("ends a scope incomplete when no runner is there for the probe, and the gate does not move", async () => {
    const dir = evalDir();
    writeSet(dir, "acme", { search: searchCases });
    const s = await stack({ env: { GROUNDNOTE_EVAL_DIR: dir } });
    const run = EvalRunAnswer.parse(await (await s.ops("/ops/eval/run", {})).json());
    expect(run.scopes).toEqual([expect.objectContaining({ scope: "acme", outcome: "incomplete", error: "run-failed", cause: "ProbeUnavailable" })]);
    const status = EvalStatusAnswer.parse(await (await s.opsGet("/ops/eval/status")).json());
    expect(status.scopes[0]).toMatchObject({ scope: "acme", red: [], adoption_paused: false, last: { outcome: "incomplete" } });
  });

  it("measures over the real ports on a copy when a probe is there, and eval check knows the fingerprint", async () => {
    const dir = evalDir();
    writeSet(dir, "acme", { search: searchCases });
    const s = await stack({ env: { GROUNDNOTE_EVAL_DIR: dir }, probe: new FakeExtractionModel([]) });
    const run = EvalRunAnswer.parse(await (await s.ops("/ops/eval/run", { scope: "acme" })).json());
    expect(run.scopes[0]?.outcome).not.toBe("incomplete");
    expect(run.scopes[0]?.metrics.map((m) => m.metric)).toContain("hit_at_5_conversation");
    const { fingerprint } = EvalStatusAnswer.parse(await (await s.opsGet("/ops/eval/status")).json());
    expect(fingerprint).toMatch(/^[0-9a-f]{64}$/);
    const check = await (await s.ops("/ops/eval/check", { scope: "acme", fingerprint })).json();
    expect(check).toEqual({ green: run.scopes[0]?.outcome === "green" });
  });

  it("gives the quality run's prompts the relation kinds of the configuration (D501)", async () => {
    const dir = evalDir();
    writeSet(dir, "acme", { capture: [captureCase] });
    const prompts: string[] = [];
    const probe = { complete: (prompt: { user: string }) => (prompts.push(prompt.user), Promise.resolve({ text: '{"nothing_found": true}', usage: { input_tokens: 1, output_tokens: 1, cost_usd: null } })) };
    const s = await stack({ env: { GROUNDNOTE_EVAL_DIR: dir }, probe, config: { graph: { relation_kinds: ["hersteller", "lager"] } } });
    expect((await s.ops("/ops/eval/run", { scope: "acme" })).status).toBe(200);
    expect(prompts).toHaveLength(1);
    expect(prompts[0]?.split("\n")).toContain("RELATION KINDS hersteller, lager");
  });

  it("lists the memory runners in /ops/feeders and the Notion verification token for the operator", async () => {
    const s = await stack();
    expect(FeedersStatus.parse(await (await s.opsGet("/ops/feeders")).json()).runners).toEqual([]);
    expect(NotionVerification.parse(await (await s.opsGet("/ops/notion/verification")).json())).toEqual({ connectors: [] });
  });
});

describe("the Notion verification token on the ops socket (security review)", () => {
  const SECRET_ENV = "GROUNDNOTE_CONNECTOR_NOTION_ACME_HOOK";
  const NOTION = { id: "acme-notion", kind: "ingest", system: "notion", scope: "acme", roots: ["workspace"], token_env: "GROUNDNOTE_CONNECTOR_NOTION_ACME", webhook_secret_env: SECRET_ENV };
  const TOKEN = "secret_verification_token_value";
  const opsDb = (s: Stack): Database.Database => new Database(join(s.dataDir, "ops.sqlite"));
  const keep = (s: Stack): void => {
    const db = opsDb(s);
    db.prepare("INSERT INTO memory_cursor (owner, stream, value, updated_at) VALUES ('connector:acme-notion', 'webhook-verification', ?, '2026-11-07T10:00:00.000Z')").run(TOKEN);
    db.close();
  };

  it("shows the token while the webhook secret is not set", async () => {
    const s = await stack({ config: { connectors: [NOTION] }, env: { GROUNDNOTE_CONNECTOR_NOTION_ACME: "n".repeat(40) } });
    keep(s);
    expect(NotionVerification.parse(await (await s.opsGet("/ops/notion/verification")).json()).connectors).toEqual([{ connector: "acme-notion", token: TOKEN, received_at: "2026-11-07T10:00:00.000Z" }]);
  });

  it("neither shows nor keeps it once the secret is set", async () => {
    const s = await stack({ config: { connectors: [NOTION] }, env: { GROUNDNOTE_CONNECTOR_NOTION_ACME: "n".repeat(40), [SECRET_ENV]: TOKEN } });
    keep(s);
    expect(NotionVerification.parse(await (await s.opsGet("/ops/notion/verification")).json())).toEqual({ connectors: [] });
    const db = opsDb(s);
    expect(db.prepare("SELECT count(*) AS n FROM memory_cursor WHERE stream = 'webhook-verification'").get()).toEqual({ n: 0 });
    db.close();
  });
});

describe("the model of the internal runner and of the nightly probe (D355)", () => {
  const config = (extraction: Record<string, unknown>) => parseConfig({ ...validConfig(), memory: { extraction: { enabled: true, model: "claude-sonnet-5-5", ...extraction } } });
  const PRICE = { input_usd_per_mtok: 3, output_usd_per_mtok: 15 };
  const deps = { secret: (name: string) => (name === "GROUNDNOTE_EXTRACTION_KEY" ? "k".repeat(40) : undefined), fetch: () => Promise.reject(new Error("no call in this test")) };

  it("refuses runner internal without a price, as without a key", () => {
    expect(() => config({ runner: "internal", api_key_env: "GROUNDNOTE_EXTRACTION_KEY" })).toThrow(/extraction-internal-needs-price/);
  });

  it("internal: the API model with key and price, for the runner and the probe", () => {
    const c = config({ runner: "internal", api_key_env: "GROUNDNOTE_EXTRACTION_KEY", price: PRICE });
    expect(internalModel({ ...deps, config: c, claudeCommand: undefined })).not.toBeNull();
    expect(probeModel({ ...deps, config: c, claudeCommand: "/usr/local/bin/claude" })).not.toBeNull();
    expect(internalModel({ ...deps, secret: () => undefined, config: c, claudeCommand: undefined })).toBeNull();
  });

  it("external: no model in the service, the probe takes the subscription CLI where GROUNDNOTE_CLAUDE names it", () => {
    const c = config({ runner: "external" });
    expect(internalModel({ ...deps, config: c, claudeCommand: "/usr/local/bin/claude" })).toBeNull();
    expect(probeModel({ ...deps, config: c, claudeCommand: "/usr/local/bin/claude" })).not.toBeNull();
    expect(probeModel({ ...deps, config: c, claudeCommand: undefined })).toBeNull();
  });

  it("batch: the client runs in the service beside the subscription runner with the key of api_key_env, also with every scope off and extraction disabled (D415)", () => {
    const withBatch = (on: boolean) =>
      parseConfig({ ...validConfig(), memory: { extraction: { enabled: true, model: "claude-sonnet-5-5", api_key_env: "GROUNDNOTE_EXTRACTION_KEY" }, scopes: { acme: { extraction_batch: on } } } });
    expect(internalModel({ ...deps, config: withBatch(true), claudeCommand: undefined })).toBeNull();
    expect(batchClient({ ...deps, config: withBatch(true), claudeCommand: undefined })).not.toBeNull();
    expect(batchClient({ ...deps, secret: () => undefined, config: withBatch(true), claudeCommand: undefined })).toBeNull();
    // Open batches of a scope switched off, or of a disabled extraction, still need the client to be collected or canceled.
    expect(batchClient({ ...deps, config: withBatch(false), claudeCommand: undefined })).not.toBeNull();
    const disabled = parseConfig({ ...validConfig(), memory: { extraction: { enabled: false, model: "claude-sonnet-5-5", api_key_env: "GROUNDNOTE_EXTRACTION_KEY" } } });
    expect(batchClient({ ...deps, config: disabled, claudeCommand: undefined })).not.toBeNull();
    const openai = parseConfig({ ...validConfig(), memory: { extraction: { enabled: false, provider: "openai", model: "x", api_key_env: "GROUNDNOTE_EXTRACTION_KEY" } } });
    expect(batchClient({ ...deps, config: openai, claudeCommand: undefined })).toBeNull();
  });

  it("a changed search setting is a new fingerprint", () => {
    const settings = (c: ReturnType<typeof config>) => ({ memory: c.memory, scopes: c.scopes, zone: c.zone, connectors: c.connectors, graph: c.graph, ruleset: RULESET });
    const a = config({ runner: "external" });
    const b = parseConfig({ ...validConfig(), search: { ...(validConfig().search as object), min_coverage: 0.9 }, memory: { extraction: { enabled: true, model: "claude-sonnet-5-5" } } });
    expect(qualityFingerprint(settings(a), a)).not.toBe(qualityFingerprint(settings(b), b));
  });

  it("keeps the value it had before D411 for the same config, and still changes with the ruleset (D347)", () => {
    const c = parseConfig({ ...validConfig(), memory: { extraction: { enabled: true, model: "claude-sonnet-5-5" } } });
    const settings = (ruleset: string) => ({ memory: c.memory, scopes: c.scopes, zone: c.zone, connectors: c.connectors, graph: c.graph, ruleset });
    const sha = (value: unknown): string => createHash("sha256").update(JSON.stringify(value)).digest("hex");
    const before = sha({ profile: sha([PROMPT_VERSION, "claude-sonnet-5-5", [...c.memory.extraction.kinds].sort(), RULESET]), search: searchSettings(c) });
    expect(qualityFingerprint(settings(RULESET), c)).toBe(before);
    expect(qualityFingerprint(settings("r999"), c)).not.toBe(before);
  });
});
