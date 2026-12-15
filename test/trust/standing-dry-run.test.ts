import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { vacuumInto } from "../../src/backup/snapshot.js";
import { parseConfig } from "../../src/config/file.js";
import { openConnection, type Db } from "../../src/db/connection.js";
import { SCRATCH_PREFIX } from "../../src/db/scratch.js";
import { rerunApproval, type PageRun, type rerunApprovalOnCopy } from "../../src/decision/policy/approval-rerun.js";
import { countOpenProposals, TRUST_RERUN_LIMIT } from "../../src/decision/policy/trust-refresh.js";
import { absorbCorroborating } from "../../src/domain/kinds/proposal-port.js";
import { searchSettings } from "../../src/domain/rules.js";
import { jsonLogger } from "../../src/log.js";
import { standingDryRun, standingSamplePage, type StandingDryRunParts } from "../../src/main.js";
import { bottomK, DISCARD_COUNT_MAX, STANDING_HITS, type StandingCount, type StandingSampleItem } from "../../src/trust/standing-discard.js";
import type { Head } from "../../src/decision/policy/duplicate-original.js";
import { classifyRow } from "../../src/decision/policy/trust-refresh.js";
import { attest, seed } from "../support/standing-discard.js";
import type { ApprovalRerunAnswer } from "../../src/trust/rerun-schemas.js";
import { validConfig } from "../support/config.js";
import { closeStores, NOW, openStores, tempDir, type Stores } from "../support/db.js";
import { openSources, openStock, stockFollow, stockStatement, templateStatement } from "./standing-dry-run-fixtures.js";

// The count the approval page shows before a standing attestation (Q2 of the cut, D480 S6): the real approval rerun on a
// scratch copy of the scope file, page by page from the first open proposal, stopped at the production cap
// DISCARD_COUNT_MAX (A-9319), read in steps between which the event loop turns (D499). A stub page stands in for the
// rerun where the cap and the steps are proved, so no 5000 proposals are filed.

const opened: Stores[] = [];
afterEach(() => {
  for (const s of opened.splice(0)) closeStores(s);
});

/** A run nobody stops and nobody watches. */
const job = (signal = new AbortController().signal, onPage: (examined: number, of: number) => void = () => undefined) => ({ signal, onPage });

const follow = () => ({ now: NOW, search: searchSettings(parseConfig(validConfig())), approval: undefined, feeders: [], release: undefined, log: jsonLogger(() => undefined, () => NOW), absorb: absorbCorroborating, agentEmails: new Set<string>() });

/** A rerun answer of `examined` proposals, one of them a volume match, that says more remain after `after`. */
function answerOf(scope: string, after: number, examined = TRUST_RERUN_LIMIT): ApprovalRerunAnswer {
  return {
    scope, mode: "manual", run: null, dry_run: true, examined, adopted: [], adopted_by: {}, held: {}, held_exceptions: {}, held_without_exception: 0, held_patterns: {}, held_doubt_sites: {}, held_exception_sets: {},
    held_digit_runs: { by_trigger: {}, by_field: {} }, digit_run_shadow: { would_free: 0, would_leave_no_exception: 0 },
    held_duplicates: { same: { confirmed: 0, open: 0 }, similar: { confirmed: 0, open: 0 }, excluded: {}, truncated: 0, volume: { first: 0, any: 0, excluded: {} }, union: { same_or_volume_first: 0, same_or_volume_any: 0, duplicate_or_volume_first: 0, duplicate_or_volume_any: 0 } },
    discarded: {}, would_discard: {}, would_discard_unattested: { volume: 1 }, discard_held: {}, next_after: after + TRUST_RERUN_LIMIT,
  };
}

/** A rerun page of TRUST_RERUN_LIMIT proposals that always says more remain; with `row` it hands that match to the sample. */
function endless(calls: { after: number }[], row?: Head): typeof rerunApproval {
  return (db, scope, context, request) => {
    calls.push({ after: request.after });
    if (row !== undefined) context.onUnattested?.(row, { ...classifyRow(db, scope, row, context, []), exceptions: ["payment", "volume"] }, ["volume-any"]);
    return answerOf(scope, request.after);
  };
}

/** A page of TRUST_RERUN_LIMIT on the copy, read in `steps` steps, that always says more remain; `onStep` hears each step. */
function endlessPages(calls: { after: number; db: Db }[], steps = 1, onStep: () => void = () => undefined): typeof rerunApprovalOnCopy {
  return (copy, scope, _context, after) => {
    calls.push({ after, db: copy.db });
    // A cap that never stops would loop for ever: fail long before that.
    if (calls.length > DISCARD_COUNT_MAX / TRUST_RERUN_LIMIT + 1) throw new Error("the dry run read past its cap");
    let left = steps;
    const answer = answerOf(scope, after, 0);
    const run: PageRun = {
      step: () => {
        onStep();
        left -= 1;
        answer.examined = Math.round((TRUST_RERUN_LIMIT * (steps - left)) / steps);
        return left === 0;
      },
      answer: () => answer,
    };
    return run;
  };
}

/** The job over the scope `acme` of `stores`, as the page starts it. */
function runJob(stores: Stores, parts: StandingDryRunParts = {}, signal?: AbortSignal, onPage?: (examined: number, of: number) => void, open: () => Db | undefined = () => stores.scopes.open("acme")): Promise<StandingCount> {
  return standingDryRun(stockFollow, stores.scopes.dataDir, parts)(open, stores.scopes.path("acme"), "acme", job(signal, onPage));
}

const copies = (stores: Stores): string[] => readdirSync(stores.scopes.dataDir).filter((name) => name.startsWith(SCRATCH_PREFIX));

/** Per hit and in all what a run of pages from 0 on counts. */
interface Tally {
  hits: StandingCount["hits"];
  examined: number;
}

function tally(pages: (after: number) => ApprovalRerunAnswer): Tally {
  const out: Tally = { hits: {}, examined: 0 };
  for (let after: number | null = 0; after !== null; ) {
    const answer = pages(after);
    out.examined += answer.examined;
    for (const counts of [answer.would_discard_unattested, answer.would_discard, answer.discarded]) {
      for (const hit of STANDING_HITS) if (counts[hit] !== undefined) out.hits[hit] = (out.hits[hit] ?? 0) + counts[hit];
    }
    after = answer.next_after;
  }
  return out;
}

/** The real approval rerun of the tick and the ops route, pages of 200 from 0 on, on a file copy of the scope. */
async function realRerun(stores: Stores): Promise<Tally> {
  const path = join(tempDir(), "reference.sqlite");
  await vacuumInto(stores.scopes.path("acme"), path);
  const db = openConnection(path, { mustExist: true });
  try {
    return tally((after) => rerunApproval(db, "acme", stockFollow(), { after, dryRun: false, startedBy: "ops" }));
  } finally {
    db.close();
  }
}

/** The count up to 0.5.2: the dry run's pages of 200 on the live file, each rolled back. */
const pagedDryRun = (db: Db): Tally => tally((after) => rerunApproval(db, "acme", stockFollow(), { after, dryRun: true, startedBy: "ops" }));

describe("the standing count before an attestation (D480 S6, A-9319)", () => {
  it("stops at DISCARD_COUNT_MAX by default and names the count a lower bound", async () => {
    const stores = openStores(tempDir());
    opened.push(stores);
    stores.scopes.create("acme");
    const calls: { after: number; db: Db }[] = [];
    const count = await runJob(stores, { page: endlessPages(calls) });
    expect(DISCARD_COUNT_MAX).toBe(5000);
    expect(count).toEqual({ hits: { volume: DISCARD_COUNT_MAX / TRUST_RERUN_LIMIT }, examined: DISCARD_COUNT_MAX, capped: true });
    expect(calls.map((call) => call.after)).toEqual(Array.from({ length: DISCARD_COUNT_MAX / TRUST_RERUN_LIMIT }, (_, i) => i * TRUST_RERUN_LIMIT));
    // Every page on one copy, none on the live file.
    expect(new Set(calls.map((call) => call.db.name)).size).toBe(1);
    expect(calls[0]?.db.name).not.toBe(stores.scopes.path("acme"));
    expect(copies(stores)).toEqual([]);
  });

  // In one synchronous run the native memory of every page stayed until the run ended (P-13386, D497), and a page of 200
  // held the process for about 6 s in production (D499): between every two steps the event loop has to turn, so each step
  // queues a callback of the next turn, and a single yield a page stays red.
  it("turns the event loop between every two steps, inside a page too (D499)", async () => {
    const stores = openStores(tempDir());
    opened.push(stores);
    stores.scopes.create("acme");
    const order: string[] = [];
    const calls: { after: number; db: Db }[] = [];
    const onStep = (): void => {
      order.push("step");
      setImmediate(() => order.push("turn"));
    };
    const count = await runJob(stores, { countMax: 2 * TRUST_RERUN_LIMIT, page: endlessPages(calls, 3, onStep) });
    expect(count).toEqual({ hits: { volume: 2 }, examined: 2 * TRUST_RERUN_LIMIT, capped: true });
    expect(order).toEqual(Array.from({ length: 6 }, () => ["step", "turn"]).flat().slice(0, 11));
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

// The job counts what the real rerun of the scope as it stood at the start would discard (D499): its pages commit on the
// copy, so a later page reads what an earlier one adopted, and a page classifies its 400 heads, as the tick's does.
describe("the standing count is the real rerun's (D499)", () => {
  it("counts what the real rerun counts in pages of 200 from the start, over more than one page", async () => {
    // Three sources of 80 proposals each: from the 31st on a source's proposals are held by `volume`.
    const { stores } = openStock(3, 80);
    opened.push(stores);
    const real = await realRerun(stores);
    expect(real.examined).toBe(240);
    expect(real.hits.volume).toBeGreaterThan(0);
    const count = await runJob(stores);
    expect(count).toEqual({ hits: real.hits, examined: real.examined, capped: false });
  }, 60_000);

  it("finds the fit original behind more than 20 held heads that say the same (`duplicate`)", async () => {
    const { stores, db, templates, add } = openSources(2);
    opened.push(stores);
    const [a, b] = templates as [string, string];
    const same = "Die Muttern der Reihe Q kommen aus dem Lager Mitte.";
    db.transaction(() => {
      // Source a over the extraction's bound, so each further version is held by `volume` too.
      for (let i = 1; i <= 35; i += 1) add(a, stockStatement(1000 + i, 0, i));
      for (let i = 0; i < 22; i += 1) add(a, same);
      add(b, same);
      add(a, same);
    })();
    const real = await realRerun(stores);
    const count = await runJob(stores);
    expect(count.hits.duplicate).toBe(real.hits.duplicate);
    expect(count.hits.duplicate).toBeGreaterThan(0);
  }, 60_000);

  // The original in the first page, its duplicate in the second: a page of the real rerun reads its own index of the
  // scope's statements and classifies the original again as a head. A proposal with a younger open duplicate is held
  // by `contra-duplicate` itself (§5.4 reads open proposals too), so the rows of `resolve()` never adopt it before.
  it("counts a duplicate in the second page behind its original in the first as the real rerun does (#2 and #205)", async () => {
    const { stores, db, templates, add } = openSources(2);
    opened.push(stores);
    const [a] = templates as [string, string];
    db.transaction(() => {
      for (let i = 1; i <= 202; i += 1) add(a, stockStatement(2000 + i, 0, i));
      add(a, templateStatement(1));
    })();
    const real = await realRerun(stores);
    expect(real.examined).toBe(205);
    const count = await runJob(stores);
    expect(count.hits).toEqual(real.hits);
    expect(count.hits.duplicate).toBe(1);
    expect(pagedDryRun(db).hits).toEqual(real.hits);
  }, 60_000);
});

describe("the standing count reads what earlier pages adopted (D499, review R5)", () => {
  // `contra-overlap` reads confirmed rules only (§5.4): a proposal of the second page that shares a relation and a keyword
  // with one the first page adopts is held by `contradiction` as well in the real rerun, no longer by `volume` first. A
  // dry run's page rolls the adoption back, so the next page reads the rule open and counts the `volume` hit.
  it("counts as the real rerun where an adoption of the first page changes a hit of the second, unlike rolled-back pages", async () => {
    const { stores, db, templates, add } = openSources(2);
    opened.push(stores);
    const [a, b] = templates as [string, string];
    const about = { relations: [{ kind: "lager", name: "Lager Mitte", ref: null }], keywords: ["muttern"] };
    db.transaction(() => {
      add(b, "Die Muttern der Reihe Q kommen aus dem Lager Mitte.", about);
      for (let i = 1; i <= 205; i += 1) add(a, stockStatement(4000 + i, 0, i));
      add(a, "Die Muttern der Reihe Q liefert das Lager Mitte montags.", about);
    })();
    const real = await realRerun(stores);
    const count = await runJob(stores);
    const paged = pagedDryRun(db);
    expect(count.hits).toEqual(real.hits);
    // Rolled-back pages count the proposal of the second page under `volume` too; both under `volume-any`.
    expect(paged.hits).toEqual({ ...real.hits, volume: (real.hits.volume ?? 0) + 1 });
  }, 60_000);
});

// The job reads only a copy and removes it (D499): the live file is the same after the run, also after an error and a stop.
describe("the standing count leaves the live file as it was (D499)", () => {
  it("writes nothing to the live file and leaves no copy, after a run, an error and a stop", async () => {
    const { stores, db } = openStock(2, 40);
    opened.push(stores);
    const live = (): string => JSON.stringify(db.prepare("SELECT r.id, c.version, c.status FROM rule r JOIN current_version c ON c.rule_id = r.id ORDER BY r.seq").all());
    const before = live();
    const versions = (): number => db.prepare("SELECT count(*) FROM rule_version").pluck().get() as number;
    const count = versions();
    db.pragma("wal_checkpoint(TRUNCATE)");
    const bytes = readFileSync(stores.scopes.path("acme"));
    const done = await runJob(stores);
    expect(done.examined).toBe(80);
    expect(Object.keys(done.hits).length).toBeGreaterThan(0);
    expect(live()).toBe(before);
    expect(versions()).toBe(count);
    db.pragma("wal_checkpoint(TRUNCATE)");
    expect(readFileSync(stores.scopes.path("acme")).equals(bytes)).toBe(true);
    expect(copies(stores)).toEqual([]);

    const failing: typeof rerunApprovalOnCopy = () => {
      expect(copies(stores)).toHaveLength(1);
      throw new Error("page failed");
    };
    await expect(runJob(stores, { page: failing })).rejects.toThrow("page failed");
    expect(copies(stores)).toEqual([]);

    const abort = new AbortController();
    const calls: { after: number; db: Db }[] = [];
    await expect(runJob(stores, { page: endlessPages(calls, 5, () => {
      abort.abort();
    }) }, abort.signal)).rejects.toThrow(/abort/i);
    expect(calls).toHaveLength(1);
    expect(copies(stores)).toEqual([]);
    expect(live()).toBe(before);
  }, 60_000);
});

// The dry run as a job of the page (D498): it stops before a step, never inside one, and reads the live file to know when.
describe("the standing count as a job: where it stops (D498)", () => {
  it("reads nothing after the signal, tells each page's total and reads nothing before the request's turn ended", async () => {
    const stores = openStores(tempDir());
    opened.push(stores);
    stores.scopes.create("acme");
    const calls: { after: number; db: Db }[] = [];
    const abort = new AbortController();
    seed(stores.scopes.open("acme"));
    const open = countOpenProposals(stores.scopes.open("acme"));
    expect(open).toBeGreaterThan(0);
    const heard: [number, number][] = [];
    const run = runJob(stores, { page: endlessPages(calls, 1, () => {
      abort.abort();
    }) }, abort.signal, (n, of) => {
      heard.push([n, of]);
    });
    // The request that starts the run answers before anything is read.
    expect(calls).toEqual([]);
    expect(heard).toEqual([]);
    await expect(run).rejects.toThrow(/abort/i);
    expect(calls).toHaveLength(1);
    // First the bound it reads against, the open proposals of the scope at the start; then each page's total, never below it.
    expect(heard).toEqual([[0, open], [TRUST_RERUN_LIMIT, Math.max(open, TRUST_RERUN_LIMIT)]]);
  });

  it("ends before the next step once a standing policy is active, and once the scope file is gone", async () => {
    const stores = openStores(tempDir());
    opened.push(stores);
    stores.scopes.create("acme");
    const db = stores.scopes.open("acme");
    const calls: { after: number; db: Db }[] = [];
    await expect(runJob(stores, { page: endlessPages(calls, 3, () => attest(db, "duplicate")) })).rejects.toMatchObject({ name: "already-active" });
    expect(calls).toHaveLength(1);
    expect(copies(stores)).toEqual([]);
    const other = openStores(tempDir());
    opened.push(other);
    other.scopes.create("acme");
    let gone = false;
    const closing = endlessPages(calls, 3, () => {
      gone = true;
    });
    await expect(runJob(other, { page: closing }, undefined, undefined, () => (gone ? undefined : other.scopes.open("acme")))).rejects.toMatchObject({ name: "scope-closed" });
    expect(calls).toHaveLength(2);
    expect(copies(other)).toEqual([]);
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
      return { ...answerOf(scope, request.after), examined: end - request.after, next_after: end < total ? end : null };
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
