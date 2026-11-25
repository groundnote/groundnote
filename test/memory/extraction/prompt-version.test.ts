import { afterEach, describe, expect, it } from "vitest";
import { profileHash } from "../../../src/contracts/extraction.js";
import { extractionBackfill, extractionStatus } from "../../../src/extraction/ops.js";
import { currentProfileHash, profileOf, PROMPT_VERSION, SUPERSEDED_WITHOUT_REEXTRACTION } from "../../../src/extraction/profile.js";
import { insert } from "../../support/db.js";
import { seedMeeting, SOURCE, world, type World } from "./setup.js";

const worlds: World[] = [];
afterEach(() => {
  for (const w of worlds.splice(0)) w.close();
});

const AT = "2026-03-12T10:00:00Z";

/*
 * D476: p5 must name p4 as superseded (finding A-244), else every version extracted under p4 runs again and costs
 * the store's price a second time; p3 stays listed, since a version extracted only under p3 would run again too.
 */
describe("p5 supersedes p4 and p3 without re-extraction (D476)", () => {
  it("names p4 and p3 as superseded", () => {
    expect([PROMPT_VERSION, ...SUPERSEDED_WITHOUT_REEXTRACTION]).toEqual(["p5", "p4", "p3"]);
  });
  it("creates no job for a version ended under p4 or p3, carries an open p4 job over to p5, and reports no re-extraction", async () => {
    const w = world();
    worlds.push(w);
    const profile = profileOf(w.settings);
    if (profile === null) throw new Error("profile expected");
    const p4 = profileHash({ ...profile, prompt_version: "p4" });
    const p3 = profileHash({ ...profile, prompt_version: "p3" });
    seedMeeting(w.db, SOURCE);
    seedMeeting(w.db, "jamie:m2");
    seedMeeting(w.db, "jamie:m3");
    seedMeeting(w.db, "jamie:m4");
    insert(w.db, "extraction_job", { seq: 1, id: "acme-j0001", source_id: SOURCE, source_version: 1, profile_hash: p4, state: "done", outcome: JSON.stringify({ state: "done", entries: 1 }), created_at: AT, updated_at: AT });
    insert(w.db, "extraction_job", { seq: 2, id: "acme-j0002", source_id: "jamie:m2", source_version: 1, profile_hash: p4, state: "empty", outcome: JSON.stringify({ state: "empty" }), created_at: AT, updated_at: AT });
    insert(w.db, "extraction_job", { seq: 3, id: "acme-j0003", source_id: "jamie:m3", source_version: 1, profile_hash: p3, state: "done", outcome: JSON.stringify({ state: "done", entries: 2 }), created_at: AT, updated_at: AT });
    insert(w.db, "extraction_job", { seq: 4, id: "acme-j0004", source_id: "jamie:m4", source_version: 1, profile_hash: p4, state: "queued", outcome: null, created_at: AT, updated_at: AT });
    const claimed = await w.service.claim({ runner: "mini", scopes: ["acme"], limit: 5 });
    expect(claimed.map((j) => (j as { job: string }).job)).toEqual(["acme-j0004"]);
    expect(w.db.prepare("SELECT id, profile_hash, state FROM extraction_job ORDER BY seq").all()).toEqual([
      { id: "acme-j0001", profile_hash: p4, state: "done" },
      { id: "acme-j0002", profile_hash: p4, state: "empty" },
      { id: "acme-j0003", profile_hash: p3, state: "done" },
      { id: "acme-j0004", profile_hash: currentProfileHash(w.settings), state: "claimed" },
    ]);
    expect(extractionStatus(w.db, "acme", w.settings, w.now.at).reextraction).toEqual({ open: 0, done: 0 });
  });
});

describe("p4 supersedes p3 without re-extraction (D436, option C)", () => {
  it("keeps an ended p3 job as the result of its version, carries an open one over to the current version, and reports no re-extraction", async () => {
    const w = world();
    worlds.push(w);
    const profile = profileOf(w.settings);
    if (profile === null) throw new Error("profile expected");
    const p3 = profileHash({ ...profile, prompt_version: "p3" });
    seedMeeting(w.db, SOURCE);
    seedMeeting(w.db, "jamie:m2");
    insert(w.db, "extraction_job", { seq: 1, id: "acme-j0001", source_id: SOURCE, source_version: 1, profile_hash: p3, state: "done", outcome: JSON.stringify({ state: "done", entries: 1 }), created_at: AT, updated_at: AT });
    insert(w.db, "extraction_job", { seq: 2, id: "acme-j0002", source_id: "jamie:m2", source_version: 1, profile_hash: p3, state: "queued", outcome: null, created_at: AT, updated_at: AT });
    const claimed = await w.service.claim({ runner: "mini", scopes: ["acme"], limit: 5 });
    expect(claimed.map((j) => (j as { job: string }).job)).toEqual(["acme-j0002"]);
    const rows = w.db.prepare("SELECT id, profile_hash, state FROM extraction_job ORDER BY seq").all();
    expect(rows).toEqual([
      { id: "acme-j0001", profile_hash: p3, state: "done" },
      { id: "acme-j0002", profile_hash: currentProfileHash(w.settings), state: "claimed" },
    ]);
    expect(extractionStatus(w.db, "acme", w.settings, w.now.at).reextraction).toEqual({ open: 0, done: 0 });
  });
  it("carries over a p3 job claimed at the switch once its lease ran out, instead of ending it as profile-replaced (R1)", async () => {
    const w = world();
    worlds.push(w);
    const profile = profileOf(w.settings);
    if (profile === null) throw new Error("profile expected");
    const p3 = profileHash({ ...profile, prompt_version: "p3" });
    seedMeeting(w.db, SOURCE);
    // Claimed by the runner of the old process when the server restarts with p4; its lease ran out.
    insert(w.db, "extraction_job", { seq: 1, id: "acme-j0001", source_id: SOURCE, source_version: 1, profile_hash: p3, state: "claimed", attempts: 0, lease_sha256: "a".repeat(64), runner: "internal", lease_until: "2000-01-01T00:00:00Z", outcome: null, created_at: AT, updated_at: AT });
    await w.service.claim({ runner: "mini", scopes: ["acme"], limit: 5 });
    const rows = w.db.prepare("SELECT id, profile_hash, state FROM extraction_job ORDER BY seq").all();
    expect(rows).toEqual([{ id: "acme-j0001", profile_hash: currentProfileHash(w.settings), state: "retry_wait" }]);
  });
});

/** What a `p4` job at the switch comes to (D476, review R2 and R5): nothing ended starts by itself, nothing lost is out of reach. */
describe("the p4 jobs at the switch to p5", () => {
  type Seed = [source: string, hash: "p3" | "p4" | "p5", state: string, more?: Record<string, unknown>];
  interface Switched {
    w: World;
    hash: Record<"p3" | "p4" | "p5", string>;
  }

  function switched(seeds: Seed[]): Switched {
    const w = world();
    worlds.push(w);
    const profile = profileOf(w.settings);
    if (profile === null) throw new Error("profile expected");
    const of = (version: string): string => profileHash({ ...profile, prompt_version: version });
    const hash = { p3: of("p3"), p4: of("p4"), p5: of("p5") };
    for (const source of new Set(seeds.map(([s]) => s))) seedMeeting(w.db, source);
    seeds.forEach(([source, version, state, more], i) => {
      const id = `acme-j${String(i + 1).padStart(4, "0")}`;
      insert(w.db, "extraction_job", { seq: i + 1, id, source_id: source, source_version: 1, profile_hash: hash[version], state, outcome: null, created_at: AT, updated_at: AT, ...more });
    });
    return { w, hash };
  }

  const failed = (error: string): Record<string, unknown> => ({ outcome: JSON.stringify({ state: "failed", error }) });
  const rejected = (code: string, ruleset: string): Record<string, unknown> => ({ outcome: JSON.stringify({ state: "rejected_output", issues: ["x"] }), rejected_code: code, rejected_ruleset: ruleset });
  const skipped = { outcome: JSON.stringify({ state: "skipped", reason: "version-replaced" }) };
  const p5Sources = ({ w, hash }: Switched): unknown[] => w.db.prepare("SELECT source_id FROM extraction_job WHERE profile_hash = ? ORDER BY source_id").pluck().all(hash.p5);

  /** Every state a p4 job can have ended in; the rejections under the active ruleset and under another. */
  function ended(ruleset: string): Seed[] {
    return [
      ["jamie:done", "p4", "done", { outcome: JSON.stringify({ state: "done", entries: 1 }) }],
      ["jamie:empty", "p4", "empty", { outcome: JSON.stringify({ state: "empty" }) }],
      ["jamie:skipped", "p4", "skipped", skipped],
      ["jamie:refused", "p4", "rejected_output", rejected("invalid-output", "r1")],
      ["jamie:secret-now", "p4", "rejected_output", rejected("secret-detected", ruleset)],
      ["jamie:limit", "p4", "failed", failed("token-limit:400000")],
      ["jamie:estimate", "p4", "failed", failed("token-estimate-exhausted:48000")],
      ["jamie:lease", "p4", "failed", failed("lease-expired")],
      ["jamie:deliver", "p4", "failed", failed("deliver-failed:TypeError")],
      ["jamie:replaced", "p4", "failed", failed("profile-replaced")],
      ["jamie:batch", "p4", "failed", failed("batch-unreadable")],
      ["jamie:secret-old", "p4", "rejected_output", rejected("secret-detected", "r1")],
    ];
  }

  it("starts none of the ended p4 jobs by itself at the first claim", async () => {
    const s = switched(ended(world0()));
    expect(await s.w.service.claim({ runner: "mini", scopes: ["acme"], limit: 50 })).toEqual([]);
    expect(p5Sources(s)).toEqual([]);
  });

  it("gives the operator's backfill the failed and the secret rejections of another ruleset, with --expired the lost leases, and no result", () => {
    const s = switched(ended(world0()));
    const p4Before = s.w.db.prepare("SELECT * FROM extraction_job WHERE profile_hash = ? ORDER BY seq").all(s.hash.p4);
    expect(extractionBackfill(s.w.db, "acme", s.w.settings, s.w.now.at, { dry_run: true })).toMatchObject({ created: 4, dry_run: { versions_without_job: 4 } });
    expect(p5Sources(s)).toEqual([]);
    expect(extractionBackfill(s.w.db, "acme", s.w.settings, s.w.now.at)).toEqual({ scope: "acme", created: 4, secret_requeued: 1 });
    expect(p5Sources(s)).toEqual(["jamie:batch", "jamie:deliver", "jamie:replaced", "jamie:secret-old"]);
    expect(extractionBackfill(s.w.db, "acme", s.w.settings, s.w.now.at, { expired: true })).toEqual({ scope: "acme", created: 1, secret_requeued: 0 });
    expect(p5Sources(s)).toEqual(["jamie:batch", "jamie:deliver", "jamie:lease", "jamie:replaced", "jamie:secret-old"]);
    expect(extractionBackfill(s.w.db, "acme", s.w.settings, s.w.now.at, { expired: true })).toEqual({ scope: "acme", created: 0, secret_requeued: 0 });
    expect(s.w.db.prepare("SELECT * FROM extraction_job WHERE profile_hash = ? ORDER BY seq").all(s.hash.p4)).toEqual(p4Before);
  });

  it("counts a secret rejection of another ruleset under p3 or p4 in secret_requeued (D485)", () => {
    const s = switched([
      ["jamie:secret-p3", "p3", "rejected_output", rejected("secret-detected", "r1")],
      ["jamie:secret-p4", "p4", "rejected_output", rejected("secret-detected", "r1")],
      ["jamie:deliver", "p4", "failed", failed("deliver-failed:TypeError")],
    ]);
    const dry = extractionBackfill(s.w.db, "acme", s.w.settings, s.w.now.at, { dry_run: true });
    expect(dry).toMatchObject({ created: 3, secret_requeued: 2 });
    expect(extractionBackfill(s.w.db, "acme", s.w.settings, s.w.now.at)).toEqual({ scope: "acme", created: 3, secret_requeued: 2 });
    expect(p5Sources(s)).toEqual(["jamie:deliver", "jamie:secret-p3", "jamie:secret-p4"]);
    expect(extractionBackfill(s.w.db, "acme", s.w.settings, s.w.now.at)).toEqual({ scope: "acme", created: 0, secret_requeued: 0 });
  });

  it("counts a secret rejection requeued in place under p5, and not a new job the scope's provider skips (D485, review R1)", () => {
    const inPlace = switched([["jamie:secret-p5", "p5", "rejected_output", rejected("secret-detected", "r1")]]);
    expect(extractionBackfill(inPlace.w.db, "acme", inPlace.w.settings, inPlace.w.now.at)).toEqual({ scope: "acme", created: 1, secret_requeued: 1 });
    const s = switched([["jamie:secret-p3", "p3", "rejected_output", rejected("secret-detected", "r1")]]);
    const closed = { ...s.w.settings, scopes: s.w.settings.scopes.map((x) => (x.name === "acme" ? { ...x, providers_allowed: [] } : x)) };
    expect(extractionBackfill(s.w.db, "acme", closed, s.w.now.at)).toEqual({ scope: "acme", created: 1, secret_requeued: 0 });
    expect(s.w.db.prepare("SELECT state FROM extraction_job WHERE profile_hash = ?").pluck().all(s.hash.p5)).toEqual(["skipped"]);
  });

  it("names the failed p4 jobs in the status until their version has a p5 job", () => {
    const s = switched(ended(world0()));
    const status = (): Record<string, number> => extractionStatus(s.w.db, "acme", s.w.settings, s.w.now.at).failed;
    expect(status()).toEqual({ "batch-unreadable": 1, "deliver-failed:TypeError": 1, "lease-expired": 1, "profile-replaced": 1, "token-estimate-exhausted:48000": 1, "token-limit:400000": 1 });
    extractionBackfill(s.w.db, "acme", s.w.settings, s.w.now.at, { expired: true });
    expect(status()).toEqual({ "token-estimate-exhausted:48000": 1, "token-limit:400000": 1 });
  });

  it("reads the newest superseded job: a p3 failure a p4 run answered starts nothing, neither plain nor with --cut", () => {
    const done = { outcome: JSON.stringify({ state: "done", entries: 1 }) };
    const s = switched([
      ["jamie:cut", "p3", "failed", failed("token-limit:100000")],
      ["jamie:cut", "p4", "done", done],
      ["jamie:part", "p3", "done", { outcome: JSON.stringify({ state: "done", entries: 1, attachments_not_read: [2] }) }],
      ["jamie:part", "p4", "done", done],
      ["jamie:lost", "p3", "failed", failed("deliver-failed:TypeError")],
      ["jamie:lost", "p4", "empty", { outcome: JSON.stringify({ state: "empty" }) }],
    ]);
    expect(extractionBackfill(s.w.db, "acme", s.w.settings, s.w.now.at, { cut: true }).created).toBe(0);
    expect(extractionBackfill(s.w.db, "acme", s.w.settings, s.w.now.at, { expired: true }).created).toBe(0);
    expect(extractionStatus(s.w.db, "acme", s.w.settings, s.w.now.at).failed).toEqual({});
  });

  it("carries queued, retry_wait and budget over, leaves a running claim alone until its lease ran out", async () => {
    const s = switched([
      ["jamie:queued", "p4", "queued"],
      ["jamie:retry", "p4", "retry_wait", { attempts: 1, next_attempt_at: "2099-01-01T00:00:00Z" }],
      ["jamie:budget", "p4", "budget", { outcome: JSON.stringify({ state: "budget", reason: "job-limit", need: 999_999_999 }), need_tokens: 999_999_999, windows: 1 }],
      ["jamie:running", "p4", "claimed", { lease_sha256: "a".repeat(64), runner: "mini", lease_until: "2099-01-01T00:00:00Z" }],
    ]);
    const rows = (): unknown[] => s.w.db.prepare("SELECT source_id, profile_hash, state FROM extraction_job ORDER BY seq").all();
    await s.w.service.claim({ runner: "mini", scopes: ["acme"], limit: 50 });
    const carried = [
      { source_id: "jamie:queued", profile_hash: s.hash.p5, state: "claimed" },
      { source_id: "jamie:retry", profile_hash: s.hash.p5, state: "retry_wait" },
      { source_id: "jamie:budget", profile_hash: s.hash.p5, state: "budget" },
    ];
    expect(rows()).toEqual([...carried, { source_id: "jamie:running", profile_hash: s.hash.p4, state: "claimed" }]);
    s.w.db.prepare("UPDATE extraction_job SET lease_until = '2000-01-01T00:00:00Z' WHERE source_id = 'jamie:running'").run();
    await s.w.service.claim({ runner: "mini", scopes: ["acme"], limit: 50 });
    expect(rows()).toEqual([...carried, { source_id: "jamie:running", profile_hash: s.hash.p5, state: "retry_wait" }]);
  });

  /** The ruleset the worlds of this file run under. */
  function world0(): string {
    const w = world();
    worlds.push(w);
    return w.settings.ruleset;
  }
});
