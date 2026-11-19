import { describe, expect, it } from "vitest";
import { runCli } from "../../../src/ops/cli-run.js";
import type { OpsCall } from "../../../src/ops/cli-io.js";
import { checkMemory, type MemoryFacts } from "../../../src/ops/doctor/memory-checks.js";
import { tempDir } from "../../support/db.js";

interface Result {
  code: number;
  out: string;
  err: string;
  calls: { method: string; path: string; body: unknown }[];
}

async function run(argv: string[], body: unknown): Promise<Result> {
  const dir = tempDir("groundnote-cli-memory-");
  const result: Result = { code: -1, out: "", err: "", calls: [] };
  const ops: OpsCall = (method, path, sent) => {
    result.calls.push({ method, path, body: sent });
    return Promise.resolve({ status: 200, body });
  };
  result.code = await runCli(argv, {
    env: {},
    stdout: (t) => {
      result.out += t;
    },
    stderr: (t) => {
      result.err += t;
    },
    serve: () => Promise.resolve(),
    cwd: dir,
    home: dir,
    ops,
  });
  return result;
}

const QUIET_KINDS = {
  jamie: { max_tokens_per_job: 400_000, reserve_usd_job: 8, open: 1, token_limit: { "100000": 13 }, estimate_exhausted: {}, job_limit: {} },
  mail: { max_tokens_per_job: 1_000_000, reserve_usd_job: 20, open: 0, token_limit: {}, estimate_exhausted: {}, job_limit: {} },
  chat: { max_tokens_per_job: 400_000, reserve_usd_job: 8, open: 0, token_limit: {}, estimate_exhausted: {}, job_limit: {} },
  notion: { max_tokens_per_job: 400_000, reserve_usd_job: 8, open: 0, token_limit: {}, estimate_exhausted: {}, job_limit: {} },
};
const STATUS = {
  scope: "acme",
  enabled: true,
  profile_hash: "a".repeat(64),
  states: { queued: 1 },
  overdue: 2,
  reextraction: { open: 0, done: 0 },
  batches: { open: 0, oldest_submitted_at: null as string | null, undeleted: 0, lost: 0, failing: [] as { id: string; failures: number; last_error: string | null }[] },
  over_volume: 0,
  failed: { "deliver-failed:TypeError": 1, "token-limit:400000": 2, "token-limit:100000": 13 },
  spent_usd_month: 0,
  cap_usd_month: 20,
  max_tokens_per_job: 400_000,
  estimate_mark: 104_000,
  reserve_usd_job: 8,
  source_kinds: { ...QUIET_KINDS, jamie: { ...QUIET_KINDS.jamie, token_limit: { "400000": 2, "100000": 13 }, job_limit: {} } },
};
const FP = "b".repeat(64);
const TOKEN = "secret_verification_token_value";

describe("the memory commands of the CLI go over the ops routes the integration added", () => {
  it("extraction status and backfill; status exits 1 while a job is overdue", async () => {
    const status = await run(["extraction", "status", "acme"], STATUS);
    expect(status.calls).toEqual([{ method: "GET", path: "/ops/extraction/acme", body: undefined }]);
    expect(status.code).toBe(1);
    const backfill = await run(["extraction", "backfill", "acme", "--json"], { scope: "acme", created: 3 });
    expect(backfill.calls).toEqual([{ method: "POST", path: "/ops/extraction/acme/backfill", body: {} }]);
    expect(JSON.parse(backfill.out)).toEqual({ scope: "acme", created: 3 });
    const expired = await run(["extraction", "backfill", "acme", "--expired"], { scope: "acme", created: 1 });
    expect(expired.calls).toEqual([{ method: "POST", path: "/ops/extraction/acme/backfill", body: { expired: true } }]);
    const answer = { scope: "acme", created: 2, cut: { token_limit: 1, attachments_not_read: 1, token_limit_held: 0, estimate_exhausted: 0, estimate_exhausted_held: 0 } };
    const cut = await run(["extraction", "backfill", "acme", "--cut", "--json"], answer);
    expect(cut.calls).toEqual([{ method: "POST", path: "/ops/extraction/acme/backfill", body: { cut: true } }]);
    expect(JSON.parse(cut.out)).toEqual(answer);
    expect(expired.code).toBe(0);
    const preview = { ...answer, dry_run: { versions_without_job: 1, queued_again: 1, over_limit: 0, need_tokens: 30_000, max_usd: 0.6, estimate_usd: 0.2 } };
    const dry = await run(["extraction", "backfill", "acme", "--cut", "--dry-run", "--json"], preview);
    expect(dry.calls).toEqual([{ method: "POST", path: "/ops/extraction/acme/backfill", body: { cut: true, dry_run: true } }]);
    expect(JSON.parse(dry.out)).toEqual(preview);
    // Without --json the person sees the bound and the estimate side by side (D446).
    const shown = await run(["extraction", "backfill", "acme", "--cut", "--dry-run"], preview);
    expect(shown.err).toContain("max_usd");
    expect(shown.err).toContain("estimate_usd");
    const both = await run(["extraction", "backfill", "acme", "--cut", "--expired"], answer);
    expect(both.calls).toEqual([]);
    expect(both.code).not.toBe(0);
  });

  it("eval run, status and check", async () => {
    const run1 = await run(["eval", "run", "--scope", "acme"], { scopes: [] });
    expect(run1.calls).toEqual([{ method: "POST", path: "/ops/eval/run", body: { scope: "acme" } }]);
    const status = await run(["eval", "status"], { fingerprint: FP, scopes: [] });
    expect(status.calls[0]?.path).toBe("/ops/eval/status");
    expect(status.err).toContain(FP);
    const check = await run(["eval", "check", "--scope", "acme", "--fingerprint", FP], { green: true });
    expect(check.calls).toEqual([{ method: "POST", path: "/ops/eval/check", body: { scope: "acme", fingerprint: FP } }]);
    expect(check.code).toBe(0);
  });

  it("notion verification prints the token for the operator", async () => {
    const r = await run(["notion", "verification"], { connectors: [{ connector: "notion-main", token: TOKEN, received_at: "2026-11-07T10:00:00.000Z" }] });
    expect(r.calls[0]?.path).toBe("/ops/notion/verification");
    expect(r.out).toContain(TOKEN);
  });
});

describe("doctor lines of the memory phase", () => {
  const NOW = new Date("2026-11-07T12:00:00.000Z");
  const facts = (over: Partial<MemoryFacts>): MemoryFacts => ({ asked: true, runners: [], extraction: [], quality: { fingerprint: null, scopes: [] }, verification: { connectors: [] }, now: NOW, ...over });
  const byId = (findings: ReturnType<typeof checkMemory>) => Object.fromEntries(findings.map((f) => [f.id, f]));

  it("fails on an overdue job, a failing runner and a red metric; warns on a waiting token without printing it", () => {
    const f = byId(
      checkMemory(
        facts({
          runners: [{ owner: "feeder:gmail-a", kind: "gmail", scopes: ["acme"], last_success_at: null, failing: "auth-failed", items: { present: 0, gone: 0 }, pending: 0, counters: {} }],
          extraction: [STATUS],
          quality: { fingerprint: null, scopes: [{ scope: "acme", red: ["capture_precision"], adoption_paused: false, proactive_paused: false, last: { outcome: "red", finished_at: "2026-11-07T03:30:00.000Z" } }] },
          verification: { connectors: [{ connector: "notion-main", token: TOKEN, received_at: "2026-11-07T10:00:00.000Z" }] },
        }),
      ),
    );
    expect(f["memory-runners"]?.status).toBe("fail");
    expect(f["extraction-overdue"]).toMatchObject({ status: "fail", message: "acme: 2 overdue" });
    expect(f["extraction-failed"]).toMatchObject({ status: "warn", message: "acme: 1 deliver-failed:TypeError" });
    expect(f["extraction-failed"]?.remedy).not.toContain("--expired");
    expect(f["extraction-token-limit"]).toMatchObject({ status: "warn", message: "acme: 2 jamie job(s) ended at max_tokens_per_job.jamie 400000" });
    expect(f["extraction-token-limit"]?.remedy).toContain("memory.extraction.max_tokens_per_job.<kind>");
    expect(f.quality?.status).toBe("fail");
    expect(f["notion-verification"]?.status).toBe("warn");
    expect(JSON.stringify(f)).not.toContain(TOKEN);
  });

  it("warns on extraction-failed while jobs of the current profile stand as failed(lease-expired), with backfill --expired as remedy", () => {
    const expired = byId(checkMemory(facts({ extraction: [{ ...STATUS, overdue: 0, failed: { "lease-expired": 2, "token-limit:100000": 13 } }] })));
    expect(expired["extraction-failed"]).toMatchObject({ status: "warn", message: "acme: 2 lease-expired" });
    expect(expired["extraction-failed"]?.remedy).toContain("groundnote extraction backfill <scope> --expired");
    expect(expired["extraction-failed"]?.remedy).not.toContain("extraction-deliver-failed");
    const both = byId(checkMemory(facts({ extraction: [{ ...STATUS, overdue: 0, failed: { "deliver-failed:TypeError": 1, "lease-expired": 1 } }] })));
    expect(both["extraction-failed"]).toMatchObject({ status: "warn", message: "acme: 1 deliver-failed:TypeError; acme: 1 lease-expired" });
    expect(both["extraction-failed"]?.remedy).toContain("extraction-deliver-failed");
    expect(both["extraction-failed"]?.remedy).toContain("--expired");
  });

  it("warns on extraction-token-limit per kind: a mail failure at 1000000 warns, a meeting's at 100000 stays quiet under 400000", () => {
    const kinds = { ...QUIET_KINDS, mail: { ...QUIET_KINDS.mail, token_limit: { "1000000": 3 }, job_limit: {} } };
    const f = byId(checkMemory(facts({ extraction: [{ ...STATUS, overdue: 0, source_kinds: kinds }] })));
    expect(f["extraction-token-limit"]).toMatchObject({ status: "warn", message: "acme: 3 mail job(s) ended at max_tokens_per_job.mail 1000000" });
  });

  it("warns on extraction-estimate-exhausted only for jobs that ran out of the very estimate in force, naming the estimate and not the limit (D451)", () => {
    const kinds = { ...QUIET_KINDS, mail: { ...QUIET_KINDS.mail, estimate_exhausted: { "128000": 3, "104000": 2, "48000": 5 } } };
    const f = byId(checkMemory(facts({ extraction: [{ ...STATUS, overdue: 0, source_kinds: kinds }] })));
    expect(f["extraction-estimate-exhausted"]).toMatchObject({ status: "warn", message: "acme: 2 mail job(s) ran out of their estimate below max_tokens_per_job.mail" });
    expect(f["extraction-estimate-exhausted"]?.remedy).toContain("EXTERNAL_INPUT_FACTOR");
    expect(f["extraction-estimate-exhausted"]?.remedy).not.toContain("raise memory.extraction.max_tokens_per_job");
    expect(f["extraction-token-limit"]?.status).toBe("ok");
  });

  it("warns on extraction-job-limit while mail jobs wait for their limit (D436), with the largest need, and is ok without", () => {
    const kinds = { ...QUIET_KINDS, mail: { ...QUIET_KINDS.mail, job_limit: { "180000": 2, "240000": 1 } } };
    const f = byId(checkMemory(facts({ extraction: [{ ...STATUS, overdue: 0, source_kinds: kinds }] })));
    expect(f["extraction-job-limit"]).toMatchObject({
      status: "warn",
      message: `acme: 3 mail job(s) need up to 240000 tokens, over max_tokens_per_job.mail ${String(QUIET_KINDS.mail.max_tokens_per_job)} or 200 windows`,
    });
    expect(f["extraction-job-limit"]?.remedy).toContain("the jobs run on their own");
    expect(byId(checkMemory(facts({ extraction: [{ ...STATUS, overdue: 0, source_kinds: QUIET_KINDS }] })))["extraction-job-limit"]?.status).toBe("ok");
  });

  it("fails extraction-cap while an open job's reservation of its kind is above the cap, since it would never start; a cap of 0 pauses", () => {
    const heavy = (open: number) => ({ ...QUIET_KINDS, jamie: { ...QUIET_KINDS.jamie, reserve_usd_job: 20, open } });
    const over = byId(checkMemory(facts({ extraction: [{ ...STATUS, cap_usd_month: 10, source_kinds: heavy(1) }] })));
    expect(over["extraction-cap"]).toMatchObject({ status: "fail", message: "acme: one jamie job reserves 20.00 USD, the cap is 10.00 USD" });
    expect(over["extraction-cap"]?.remedy).toContain("max_tokens_per_job.jamie");
    expect(byId(checkMemory(facts({ extraction: [{ ...STATUS, cap_usd_month: 10, source_kinds: heavy(0) }] })))["extraction-cap"]?.status).toBe("ok");
    expect(byId(checkMemory(facts({ extraction: [{ ...STATUS, cap_usd_month: 0, source_kinds: heavy(1) }] })))["extraction-cap"]?.status).toBe("ok");
    expect(byId(checkMemory(facts({ extraction: [{ ...STATUS, cap_usd_month: 8, source_kinds: QUIET_KINDS }] })))["extraction-cap"]?.status).toBe("ok");
  });

  it("warns on extraction-overdue while a re-extraction after a profile change moves, and fails only once it stands still", () => {
    const moving = byId(checkMemory(facts({ extraction: [{ ...STATUS, overdue: 0, reextraction: { open: 40, done: 12 } }] })));
    expect(moving["extraction-overdue"]).toMatchObject({ status: "warn", message: "acme: re-extraction after a profile change, 40 open, 12 done" });
    const stalled = byId(checkMemory(facts({ extraction: [{ ...STATUS, overdue: 40, reextraction: { open: 40, done: 12 } }] })));
    expect(stalled["extraction-overdue"]).toMatchObject({ status: "fail", message: "acme: 40 overdue" });
  });

  it("warns on extraction-batch for a batch past 25 hours, one not deleted or lost; open batches in time are ok", () => {
    const batches = (b: Partial<typeof STATUS.batches>) => ({ ...STATUS, overdue: 0, batches: { ...STATUS.batches, ...b } });
    const inTime = byId(checkMemory(facts({ extraction: [batches({ open: 1, oldest_submitted_at: "2026-11-07T02:00:00.000Z" })] })));
    expect(inTime["extraction-batch"]).toMatchObject({ status: "ok", message: "acme: 1 open (oldest 10 h), 0 not deleted, 0 lost" });
    const late = byId(checkMemory(facts({ extraction: [batches({ open: 1, oldest_submitted_at: "2026-11-06T10:00:00.000Z" })] })));
    expect(late["extraction-batch"]).toMatchObject({ status: "warn", message: "acme: 1 open (oldest 26 h), 0 not deleted, 0 lost" });
    expect(byId(checkMemory(facts({ extraction: [batches({ undeleted: 1 })] })))["extraction-batch"]).toMatchObject({
      status: "warn",
      message: "acme: 0 open (oldest 0 h), 1 not deleted (no new batch until deleted), 0 lost",
    });
    expect(byId(checkMemory(facts({ extraction: [batches({ lost: 1 })] })))["extraction-batch"]?.status).toBe("warn");
  });

  it("fails extraction-batch once an open batch failed 10 steps in a row, naming scope, batch, count and last error", () => {
    const failing = (failures: number) => ({ ...STATUS, overdue: 0, batches: { ...STATUS.batches, open: 1, failing: [{ id: "b1f2", failures, last_error: "SqliteError:SQLITE_CONSTRAINT_CHECK" }] } });
    expect(byId(checkMemory(facts({ extraction: [failing(9)] })))["extraction-batch"]?.status).toBe("ok");
    expect(byId(checkMemory(facts({ extraction: [failing(10)] })))["extraction-batch"]).toMatchObject({
      status: "fail",
      message: "acme: batch b1f2 failed 10 steps in a row (last SqliteError:SQLITE_CONSTRAINT_CHECK)",
      remedy: expect.stringContaining("extraction-batch-call-failed") as unknown,
    });
  });

  it("skips every line without an answer of the ops socket, and is ok when all is quiet", () => {
    expect(checkMemory(facts({ asked: false })).every((x) => x.status === "skip")).toBe(true);
    const quiet = byId(checkMemory(facts({ extraction: [{ ...STATUS, overdue: 0, failed: { "profile-replaced": 3, "token-limit:100000": 13, "token-limit": 1 }, source_kinds: QUIET_KINDS }] })));
    expect(quiet["extraction-overdue"]?.status).toBe("ok");
    expect(quiet["extraction-failed"]?.status).toBe("ok");
    expect(quiet["extraction-token-limit"]?.status).toBe("ok");
    expect(quiet["extraction-job-limit"]?.status).toBe("ok");
    expect(quiet["extraction-cap"]?.status).toBe("ok");
    expect(quiet["extraction-batch"]?.status).toBe("ok");
    expect(quiet["notion-verification"]?.status).toBe("ok");
  });
});
