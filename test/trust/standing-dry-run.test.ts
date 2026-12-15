import { afterEach, describe, expect, it } from "vitest";
import { parseConfig } from "../../src/config/file.js";
import { rerunApproval } from "../../src/decision/policy/approval-rerun.js";
import { countOpenProposals, TRUST_RERUN_LIMIT } from "../../src/decision/policy/trust-refresh.js";
import { absorbCorroborating } from "../../src/domain/kinds/proposal-port.js";
import { searchSettings } from "../../src/domain/rules.js";
import { jsonLogger } from "../../src/log.js";
import { STANDING_DRY_RUN_PAGE, standingDryRun, standingSamplePage } from "../../src/main.js";
import { bottomK, DISCARD_COUNT_MAX, type StandingSampleItem } from "../../src/trust/standing-discard.js";
import type { Head } from "../../src/decision/policy/duplicate-original.js";
import { classifyRow } from "../../src/decision/policy/trust-refresh.js";
import { attest, seed } from "../support/standing-discard.js";
import type { ApprovalRerunAnswer } from "../../src/trust/rerun-schemas.js";
import { validConfig } from "../support/config.js";
import { closeStores, NOW, openStores, tempDir, type Stores } from "../support/db.js";
import { openStock, stockFollow } from "./standing-dry-run-fixtures.js";

// The count the approval page shows before a standing attestation (Q2 of the cut, D480 S6) stops at the production cap,
// DISCARD_COUNT_MAX, read in pages of the approval rerun (A-9319). A stub page stands in for the rerun, so the cap is
// proved without filing 5000 proposals.

const opened: Stores[] = [];
afterEach(() => {
  for (const s of opened.splice(0)) closeStores(s);
});

/** A run nobody stops and nobody watches. */
const job = (signal = new AbortController().signal, onPage: (examined: number, of: number) => void = () => undefined) => ({ signal, onPage });

const follow = () => ({ now: NOW, search: searchSettings(parseConfig(validConfig())), approval: undefined, feeders: [], release: undefined, log: jsonLogger(() => undefined, () => NOW), absorb: absorbCorroborating, agentEmails: new Set<string>() });

/**
 * A rerun page of TRUST_RERUN_LIMIT proposals, one of them a volume match, that always says more remain; with `row` it
 * hands that match to the sample's `onUnattested`, as the real rerun does.
 */
function endless(calls: { after: number }[], row?: Head): typeof rerunApproval {
  return (db, scope, context, request) => {
    calls.push({ after: request.after });
    if (row !== undefined) context.onUnattested?.(row, { ...classifyRow(db, scope, row, context, []), exceptions: ["payment", "volume"] }, ["volume-any"]);
    // A cap that never stops would loop for ever: fail long before that.
    if (calls.length > DISCARD_COUNT_MAX / TRUST_RERUN_LIMIT + 1) throw new Error("the dry run read past its cap");
    const page: ApprovalRerunAnswer = {
      scope, mode: "manual", run: null, dry_run: true, examined: TRUST_RERUN_LIMIT, adopted: [], adopted_by: {}, held: {}, held_exceptions: {}, held_without_exception: 0, held_patterns: {}, held_doubt_sites: {}, held_exception_sets: {},
      held_digit_runs: { by_trigger: {}, by_field: {} }, digit_run_shadow: { would_free: 0, would_leave_no_exception: 0 },
      held_duplicates: { same: { confirmed: 0, open: 0 }, similar: { confirmed: 0, open: 0 }, excluded: {}, truncated: 0, volume: { first: 0, any: 0, excluded: {} }, union: { same_or_volume_first: 0, same_or_volume_any: 0, duplicate_or_volume_first: 0, duplicate_or_volume_any: 0 } },
      discarded: {}, would_discard: {}, would_discard_unattested: { volume: 1 }, discard_held: {}, next_after: request.after + TRUST_RERUN_LIMIT,
    };
    return page;
  };
}

describe("the standing count before an attestation (D480 S6, A-9319)", () => {
  it("stops at DISCARD_COUNT_MAX by default and names the count a lower bound", async () => {
    const stores = openStores(tempDir());
    opened.push(stores);
    stores.scopes.create("acme");
    const calls: { after: number }[] = [];
    const count = await standingDryRun(follow, undefined, endless(calls))(() => stores.scopes.open("acme"), "acme", job());
    expect(DISCARD_COUNT_MAX).toBe(5000);
    expect(count).toEqual({ hits: { volume: DISCARD_COUNT_MAX / TRUST_RERUN_LIMIT }, examined: DISCARD_COUNT_MAX, capped: true });
    expect(calls).toHaveLength(DISCARD_COUNT_MAX / TRUST_RERUN_LIMIT);
    expect(calls.at(-1)?.after).toBe(DISCARD_COUNT_MAX - TRUST_RERUN_LIMIT);
  });

  // In one synchronous run the native memory of every page stayed until the run ended, and the container was killed at
  // about 2700 open proposals (P-13386, as the sample in D496): between every two pages the event loop has to turn, so
  // each page queues a callback of the next turn, and a single yield for the whole run stays red.
  it("turns the event loop between every two pages, so the count is no single synchronous run (P-13386, D497)", async () => {
    const stores = openStores(tempDir());
    opened.push(stores);
    stores.scopes.create("acme");
    const order: string[] = [];
    const calls: { after: number }[] = [];
    const page = endless(calls);
    const counted: typeof rerunApproval = (db, scope, context, request) => {
      order.push(`page ${String(request.after)}`);
      setImmediate(() => order.push("turn"));
      return page(db, scope, context, request);
    };
    const count = await standingDryRun(follow, 3 * TRUST_RERUN_LIMIT, counted)(() => stores.scopes.open("acme"), "acme", job());
    expect(count).toEqual({ hits: { volume: 3 }, examined: 3 * TRUST_RERUN_LIMIT, capped: true });
    expect(order).toEqual(["page 0", "turn", `page ${String(TRUST_RERUN_LIMIT)}`, "turn", `page ${String(2 * TRUST_RERUN_LIMIT)}`]);
  });

  it("the sample reads one page per call and names the page's matches and where the next starts (A-9955)", () => {
    const stores = openStores(tempDir());
    opened.push(stores);
    stores.scopes.create("acme");
    const db = stores.scopes.open("acme");
    const [id] = seed(db);
    const row = db.prepare("SELECT c.*, r.seq AS seq FROM rule r JOIN current_version c ON c.rule_id = r.id WHERE r.id = ?").get(id) as Head;
    const calls: { after: number }[] = [];
    const answer = standingSamplePage(db, "acme", follow, { hit: "volume-any", limit: 5, seed: 3, after: 400 }, endless(calls, row));
    expect(answer).toMatchObject({ hit: "volume-any", seed: 3, examined: TRUST_RERUN_LIMIT, matched: 1, next_after: 400 + TRUST_RERUN_LIMIT });
    expect(answer.sample).toEqual([expect.objectContaining({ rule_id: id, exceptions: ["payment", "volume"], volume_at: 1 })]);
    // One page per call (A-9955): the host's memory and time do not grow with the stock; the CLI asks the next.
    expect(calls).toEqual([{ after: 400 }]);
  });
});

// The job reads short pages so the HTTP process answers between them (D499): its count must stay the rerun's of a full
// page, which the CLI and the real rerun read.
describe("the standing count in short pages (D499)", () => {
  it("reads STANDING_DRY_RUN_PAGE a page and counts what one full rerun page counts", async () => {
    // Two sources of 35 proposals each: from the 31st on a source's proposals are held by `volume`.
    const { stores, db } = openStock(2, 35);
    opened.push(stores);
    const full = rerunApproval(db, "acme", stockFollow(), { after: 0, dryRun: true, startedBy: "ops" });
    expect(full).toMatchObject({ examined: 70, next_after: null, would_discard: {} });
    const sizes: (number | undefined)[] = [];
    const counted: typeof rerunApproval = (d, scope, context, request) => {
      sizes.push(request.pageSize);
      return rerunApproval(d, scope, context, request);
    };
    const count = await standingDryRun(stockFollow, undefined, counted)(() => db, "acme", job());
    expect(sizes).toEqual(Array.from({ length: 70 / STANDING_DRY_RUN_PAGE }, () => STANDING_DRY_RUN_PAGE));
    expect(count).toEqual({ hits: full.would_discard_unattested, examined: 70, capped: false });
    expect(count.hits.volume).toBeGreaterThan(0);
  });
});

// The dry run as a job of the page (D498): it stops before a page, never inside one, so a page's transaction always rolls back.
describe("the standing count as a job: where it stops (D498)", () => {
  it("reads no page after the signal, tells each page's total and reads none before the request's turn ended", async () => {
    const stores = openStores(tempDir());
    opened.push(stores);
    stores.scopes.create("acme");
    const calls: { after: number }[] = [];
    const abort = new AbortController();
    const page = endless(calls);
    seed(stores.scopes.open("acme"));
    const open = countOpenProposals(stores.scopes.open("acme"));
    expect(open).toBeGreaterThan(0);
    const heard: [number, number][] = [];
    const run = standingDryRun(follow, undefined, (db, scope, context, request) => {
      abort.abort();
      return page(db, scope, context, request);
    })(() => stores.scopes.open("acme"), "acme", job(abort.signal, (n, of) => { heard.push([n, of]); }));
    // The request that starts the run answers before its first page.
    expect(calls).toEqual([]);
    await expect(run).rejects.toThrow(/abort/i);
    expect(calls).toEqual([{ after: 0 }]);
    // First the bound it reads against, the open proposals of the scope; then each page's total, the bound never below it.
    expect(heard).toEqual([[0, open], [TRUST_RERUN_LIMIT, Math.max(open, TRUST_RERUN_LIMIT)]]);
  });

  it("ends before the next page once a standing policy is active, and once the scope file is gone", async () => {
    const stores = openStores(tempDir());
    opened.push(stores);
    stores.scopes.create("acme");
    const db = stores.scopes.open("acme");
    const calls: { after: number }[] = [];
    const page = endless(calls);
    const activating: typeof rerunApproval = (d, scope, context, request) => {
      const answer = page(d, scope, context, request);
      attest(db, "duplicate");
      return answer;
    };
    await expect(standingDryRun(follow, undefined, activating)(() => db, "acme", job())).rejects.toMatchObject({ name: "already-active" });
    expect(calls).toEqual([{ after: 0 }]);
    await expect(standingDryRun(follow, undefined, page)(() => undefined, "acme", job())).rejects.toMatchObject({ name: "scope-closed" });
    expect(calls).toHaveLength(1);
  });
});

describe("the sample's draw over pages (A-9955)", () => {
  /** A dry run over `total` matches read in pages of `size` by the rerun's cursor, each handed to `onUnattested`. */
  function stock(row: Head, total: number, size: number, calls: number[]): typeof rerunApproval {
    return (db, scope, context, request) => {
      calls.push(request.after);
      const classification = { ...classifyRow(db, scope, row, context, []), exceptions: ["volume" as const] };
      const end = Math.min(request.after + size, total);
      for (let i = request.after; i < end; i += 1) context.onUnattested?.({ ...row, rule_id: `acme-${String(i)}` }, classification, ["volume-any"]);
      return { ...endless([])(db, scope, context, request), examined: end - request.after, next_after: end < total ? end : null };
    };
  }

  /** The pages one after the other and their smallest keys kept, as the CLI puts them together. */
  function drawn(size: number, seedValue: number, limit: number): { ids: string[]; matched: number; calls: number[] } {
    const stores = openStores(tempDir());
    opened.push(stores);
    stores.scopes.create("acme");
    const db = stores.scopes.open("acme");
    const [id] = seed(db);
    const row = db.prepare("SELECT c.*, r.seq AS seq FROM rule r JOIN current_version c ON c.rule_id = r.id WHERE r.id = ?").get(id) as Head;
    const calls: number[] = [];
    let sample: StandingSampleItem[] = [];
    let matched = 0;
    for (let after: number | null = 0; after !== null; ) {
      const page = standingSamplePage(db, "acme", follow, { hit: "volume-any", limit, seed: seedValue, after }, stock(row, 450, size, calls));
      expect(page.sample.length).toBeLessThanOrEqual(limit);
      matched += page.matched;
      sample = bottomK([...sample, ...page.sample], seedValue, limit);
      after = page.next_after;
    }
    return { ids: sample.map((item) => item.rule_id), matched, calls };
  }

  it("draws the same with the same seed whatever the page size, at most the limit, one call per page", () => {
    const at200 = drawn(200, 7, 30);
    const at50 = drawn(50, 7, 30);
    expect(at200.calls).toEqual([0, 200, 400]);
    expect(at50.calls).toHaveLength(9);
    expect(at200.matched).toBe(450);
    expect(at50.matched).toBe(450);
    expect(at200.ids).toHaveLength(30);
    expect(new Set(at200.ids).size).toBe(30);
    expect(at50.ids).toEqual(at200.ids);
    expect(drawn(200, 7, 30).ids).toEqual(at200.ids);
    // Not the first ones read, and another seed draws another sample.
    expect(at200.ids).not.toEqual(Array.from({ length: 30 }, (_, i) => `acme-${String(i)}`));
    expect(drawn(200, 8, 30).ids).not.toEqual(at200.ids);
  });
});
