import { randomInt } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { setImmediate as nextTurn } from "node:timers/promises";
import { agentEmailsOf } from "./config/file.js";
import { performance } from "node:perf_hooks";
import { z } from "zod";
import { accessKeySet } from "./auth/access-jwt.js";
import { agentApplicationEmails, authSettings } from "./auth/credentials.js";
import { lexicalOptions } from "./config/lexical.js";
import { loadStartup, onRootDevice } from "./config/startup.js";
import type { RawEnv } from "./config/env.js";
import { OpsStore, readDiscardedKeyIds } from "./db/ops-store.js";
import { ScopeLockedError, ScopeNotCreatedError, ScopeStore, scopeFile } from "./db/scope-store.js";
import type { Db } from "./db/connection.js";
import { sampleJudgeOf, type ApprovalConfig } from "./config/approval.js";
import { dueToExpire, expireProposals } from "./decision/policy/expire.js";
import { heldByBound, type Head } from "./decision/policy/duplicate-original.js";
import { rerunApproval, rerunApprovalOnCopy } from "./decision/policy/approval-rerun.js";
import type { Classification } from "./decision/policy/classify.js";
import { activeStandingPolicy, bottomK, DISCARD_COUNT_MAX, STANDING_HITS, StandingRunEnded, type StandingCount, type StandingDryRun, type StandingHit, type StandingSampleItem, type StandingSamplePage, type StandingSampleRequest } from "./trust/standing-discard.js";
import { rejudgeQuotes, type RejudgeDeps } from "./decision/policy/quote-rejudge.js";
import { supportAskCost } from "./extraction/support.js";
import { spentByGrantThisMonthUsd } from "./search/rerank/budget.js";
import { drawSample, releaseBrake } from "./decision/policy/sample.js";
import { judgeStatus } from "./decision/policy/sample-judge.js";
import { applyDiscardPolicies, type DiscardApplyContext } from "./decision/discard-apply.js";
import { attestDiscardPolicy, draftDiscardPolicy, previewDiscardPolicy, revokeDiscardPolicy, withdrawDiscardPolicy } from "./decision/discard-attest.js";
import { attestStandingDiscard, revokeStandingDiscard, standingCallDiscarder, standingDiscarder, type StandingDiscardContext } from "./decision/standing-discard.js";
import { personStillDecides } from "./auth/scope-check.js";
import type { DiscardOps, OpsDeps, StandingOps } from "./ops/app.js";
import { countOpenProposals, rerunTrust, type TrustRerunContext } from "./decision/policy/trust-refresh.js";
import { absorbCorroborating } from "./domain/kinds/proposal-port.js";
import { searchSettings } from "./domain/rules.js";
import { FeederCounters } from "./feeders/ops-tables.js";
import { feederWorker, type FeederWorker } from "./feeders/worker.js";
import { createApp } from "./http/app.js";
import { listen } from "./http/listen.js";
import { jsonLogger } from "./log.js";
import { createOpsApp, startOpsListener } from "./ops/app.js";
import { BackupLock } from "./backup/lock.js";
import { StandingJobs } from "./approval/standing-jobs.js";
import { INSTANCE_KEY, KeyDirectory } from "./keys/directory.js";
import { fileTokenVault, type VaultCipher } from "./feeders/token-vault.js";
import { decryptBuffer, encryptBuffer, encryptToRecipients, hasAgeHeader, Undecryptable } from "./keys/age.js";
import { probeBackups } from "./backup/probe.js";
import { runBackup } from "./backup/run.js";
import type { RunAnswer } from "./backup/schemas.js";
import { spawnRunner } from "./backup/runner.js";
import { vacuumInto, type Snapshot } from "./backup/snapshot.js";
import { scratchCopy, sweepScratch } from "./db/scratch.js";
import { rerankerScopes, type Config } from "./config/file.js";
import type { Logger } from "./log.js";
import { jevClient } from "./search/rerank/jev-client.js";
import { RerankStage } from "./search/rerank/stage-c.js";
import type { SearchStages } from "./search/search.js";
import type { VectorIndexer } from "./search/semantic/indexer.js";
import { scopeStoreOptions, semanticStage } from "./runtime/scope-wiring.js";
import { readSealedReport, type SealedOps } from "./ops/sealed-app.js";
import { chainKeys, listEpochs, type EpochOut } from "./sealed/chain-store.js";
import { nodeReportFs } from "./sealed/integrity-report.js";
import { newestManifest } from "./sealed/manifest-store.js";
import { callerStoreFor } from "./sealed/caller-store.js";
import { HolderJournals } from "./sealed/holder-journal.js";
import { ChannelPresence, NonceWindow, SpawnBudget, StrangerChecks, type KeyholderChannelView } from "./sealed/channel.js";
import { removedSealedScopes } from "./sealed/scope-guard.js";
import { IMAGE_SSH_KEYGEN, resolveSshKeygen, verifySshSignature } from "./sealed/ssh-signature.js";
import { channelHolderOf, hostFacts, openKeyholderChannel } from "./http/keyholder-channel.js";
import { readChannelTls } from "./keys/channel-tls.js";
import { StartupError } from "./config/errors.js";
import { verifyBackups } from "./backup/verify.js";
import { EXTRACTION_GRANT } from "./contracts/extraction.js";
import { memoryRuntime, SUPPORT_GRANT, type MemoryRuntime } from "./memory/runtime.js";
import { probeModel } from "./memory/models.js";
import { memoryOps } from "./memory/ops.js";
import { removeWorkLeftovers, replayIntoLive, retryPendingPurges, type ReplayDeps } from "./redaction/replay.js";

export interface Running {
  publicPort: number;
  opsSocket: string;
  close(): Promise<void>;
}

/** A compaction a reader held back is tried again at this interval (docs/redaction.md 4.4). */
const PURGE_RETRY_MS = 60_000;
const EXPIRY_TICK_MS = 3_600_000;

const PackageJson = z.object({ version: z.string().min(1) });

function packageVersion(): string {
  const raw: unknown = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  return PackageJson.parse(raw).version;
}

/**
 * Stage c (docs/search/stages-b-c.md §7–§9). Built always, so a scope that switches it on without
 * allowing `typesafe` reports `not-allowed`; the client exists only when a scope can run it, and then
 * startup has already required the key.
 */
function rerankStage(config: Config, apiKey: string | null, ops: OpsStore, log: Logger, now: () => Date): RerankStage {
  const reranker = config.search.reranker;
  const client =
    reranker.enabled && apiKey !== null && rerankerScopes(config).length > 0
      ? jevClient({ apiKey, model: reranker.model, fetch: (input, init) => fetch(input, init), now: () => performance.now() })
      : null;
  return new RerankStage({ reranker, scopes: config.scopes, client, asker: client, ops, zone: config.zone, now, log });
}

const FEEDER_TICK_MS = 30_000;

/** The one timer of the feeders; a failed tick is logged and the next one tries again. */
function startFeederTimer(worker: FeederWorker, log: Logger): () => Promise<void> {
  const timer = setInterval(() => {
    worker.tick().catch((error: unknown) => {
      log.error("feeder-tick-failed", { name: error instanceof Error ? error.name : typeof error });
    });
  }, FEEDER_TICK_MS);
  timer.unref();
  return () => {
    clearInterval(timer);
    return worker.stop();
  };
}

/** The memory passes and the runners of package `sources` (docs/memory.md §12): settle, judge, ingest. */
const MEMORY_TICK_MS = 60_000;

/**
 * The expiry of untouched proposals (docs/approval-modes.md §7.2, D393): every hour, the first tick one hour after
 * start, one transaction per scope. Not at start, so the number `doctor` names on `approval-expiry` after an update
 * is what the first tick lets expire, with an hour to read it. The only caller of `expireProposals`. A scope not
 * created or locked waits for the next tick; a scope that fails is logged and the others still run, so the process
 * lives on.
 */
export function startExpiryTimer(scopes: ScopeStore, configured: readonly string[], approval: ApprovalConfig | undefined, now: () => Date, log: Logger): NodeJS.Timeout {
  const tick = (): void => {
    for (const scope of configured) {
      try {
        const db = openForExpiry(scopes, scope);
        if (db === null) continue;
        const count = expireProposals(db, approval, now());
        if (count > 0) {
          scopes.recordWrite(scope);
          log.info("proposals-expired", { scope, count });
        }
      } catch (error) {
        log.error("expiry-tick-failed", { scope, name: error instanceof Error ? error.name : typeof error });
      }
    }
  };
  const timer = setInterval(tick, EXPIRY_TICK_MS);
  timer.unref();
  return timer;
}

/**
 * The weekly sample (D458): on the hourly tick, per scope, the first tick of a zone week draws from the adoptions without
 * a person of the week before; a drawn week is a no-op (`UNIQUE(week)`). The only caller of `drawSample`. Without an
 * `approval` block nothing is adopted without a person, so nothing is drawn. A scope not created or locked waits for the
 * next tick; a scope that fails is logged and the others still run.
 */
export function startSampleTimer(scopes: ScopeStore, configured: readonly string[], approval: ApprovalConfig | undefined, zone: string, now: () => Date, log: Logger): NodeJS.Timeout {
  const tick = (): void => {
    if (approval === undefined) return;
    for (const scope of configured) {
      try {
        const db = openForExpiry(scopes, scope);
        if (db === null) continue;
        const drawn = drawSample(db, { size: approval.auto_sample.size, zone, now: now() });
        if (drawn === null) continue;
        scopes.recordWrite(scope);
        log.info("approval-sample-drawn", { scope, week: drawn.week, population: drawn.population, drawn: drawn.drawn });
      } catch (error) {
        log.error("sample-tick-failed", { scope, name: error instanceof Error ? error.name : typeof error });
      }
    }
  };
  const timer = setInterval(tick, EXPIRY_TICK_MS);
  timer.unref();
  return timer;
}

/** What the discard policy needs per scope beside the scope file: the follow-up's settings, a person's grant still active. */
export interface DiscardWiring {
  follow: () => TrustRerunContext;
  lexical: DiscardApplyContext["lexical"];
  approval: ApprovalConfig | undefined;
  ops: Pick<OpsStore, "listGrants">;
  /** `access.agent_emails` and, in `cloudflare-access` mode, the agent applications' e-mails. */
  agentEmails: ReadonlySet<string>;
  /** `DISCARD_PAGE` unless a test sets it. */
  page?: number;
}

function discardContext(wiring: DiscardWiring, scope: string): DiscardApplyContext {
  const follow = wiring.follow();
  return {
    ...follow,
    ...(wiring.page === undefined ? {} : { page: wiring.page }),
    lexical: wiring.lexical,
    structure: { approval: wiring.approval, scope, zone: follow.search.zone, log: follow.log },
    // The attesting person still holds an active person grant with `decide` in the scope (D465): a disabled grant stops it.
    attesterActive: (grant, on) => personStillDecides(wiring.ops.listGrants(), grant, on, follow.now, wiring.agentEmails),
  };
}

/** The discard policy behind the ops routes (approval-modes.md §17, D465): the person's writers and the apply. */
export function discardOps(wiring: DiscardWiring): DiscardOps {
  return {
    draft: (db, scope, filter) => draftDiscardPolicy(db, scope, filter, wiring.follow().now),
    withdraw: (db, id) => withdrawDiscardPolicy(db, id, "ops", wiring.follow().now),
    preview: (db, scope, id) => previewDiscardPolicy(db, scope, id, wiring.follow()),
    attest: (db, scope, person, request) => attestDiscardPolicy(db, scope, person, request, wiring.follow()),
    revoke: (db, person, id) => revokeDiscardPolicy(db, person, id, wiring.follow().now),
    apply: (db, scope, request) => applyDiscardPolicies(db, scope, discardContext(wiring, scope), { ...request, startedBy: "ops" }),
  };
}

/**
 * The standing discard policy behind the ops routes (approval-modes.md §17.8, D480, S6): the person's attestation, with
 * the test each discard repeats (P-10574), and the revocation. Each that is written drops the approval page's dry run of
 * the scope (`forget` of `StandingJobs`, D498), as the page's own attestation and revocation do.
 */
export function standingOps(wiring: DiscardWiring, forget: (scope: string) => void): StandingOps {
  const dropping = <T extends { ok: boolean }>(scope: string, outcome: T): T => {
    if (outcome.ok) forget(scope);
    return outcome;
  };
  return {
    attest: (db, scope, person, request) => {
      const now = wiring.follow().now;
      return dropping(scope, attestStandingDiscard(db, scope, person, request, { now, decides: (grant, on) => personStillDecides(wiring.ops.listGrants(), grant, on, now, wiring.agentEmails) }));
    },
    revoke: (db, scope, person, id) => dropping(scope, revokeStandingDiscard(db, person, id, wiring.follow().now)),
    sample: (db, scope, request) => standingSamplePage(db, scope, wiring.follow, request),
  };
}

/**
 * One page of the sample an agent checks before a person attests a hit (E-083, F-157, A-9955): one page of the approval
 * rerun's dry run after `request.after`, so it reads the predicate that will discard, and of the proposals an attestation
 * of `hit` would discard now the `limit` with the smallest key of `seed` (bottom-k). Stores nothing and keeps nothing
 * between calls. In v0.4.0 one call read every page synchronously and the host's memory grew with each page until the
 * container was killed at about 2700 open proposals; the CLI now asks page after page and stops at `DISCARD_COUNT_MAX`.
 */
export function standingSamplePage(db: Db, scope: string, follow: () => TrustRerunContext, request: StandingSampleRequest, run: typeof rerunApproval = rerunApproval): StandingSamplePage {
  const seed = request.seed ?? randomInt(0, 0xffffffff);
  const matches: StandingSampleItem[] = [];
  const onUnattested = (row: Head, classification: Classification, hits: readonly StandingHit[]): void => {
    if (!hits.includes(request.hit)) return;
    const at = classification.exceptions.indexOf("volume");
    matches.push({ rule_id: row.rule_id, source_id: row.source_id, statement: row.statement, exceptions: [...classification.exceptions], volume_at: at < 0 ? null : at });
  };
  const page = run(db, scope, { ...follow(), onUnattested }, { after: request.after, dryRun: true, startedBy: "ops" });
  return { scope, hit: request.hit, seed, examined: page.examined, matched: matches.length, sample: bottomK(matches, seed, request.limit), next_after: page.next_after };
}

/**
 * How long the standing dry run reads before the event loop turns (D499): the job reads the real rerun on a scratch copy
 * one proposal after the other and stops a step once this passed, so a step holds the HTTP process for this and one more
 * proposal (30 to 90 ms in production). Its pages of 200 held it about 6 s each up to 0.5.2.
 */
export const STANDING_STEP_MS = 50;

/** What a test hands `standingDryRun` instead of the real copy, page, clock and cap. */
export interface StandingDryRunParts {
  countMax?: number;
  page?: typeof rerunApprovalOnCopy;
  snapshot?: Snapshot;
  clock?: () => number;
}

/**
 * The count the approval page shows before a standing attestation (Q2 of the cut, D480 S6): the real approval rerun from
 * the first open proposal on, page after page, on a scratch copy of the scope file taken when the run starts (D499), so
 * each page reads what the pages before adopted, as the tick and the ops rerun do, and the count is what the real rerun of
 * the scope as it stood at the start would discard. Stopped once `countMax` open proposals were read (`DISCARD_COUNT_MAX`,
 * as the set-bound count of #432 R3), the rest unread and the count a lower bound. It runs as a job of the page (D498) and
 * lets the event loop turn before the copy and before each step of `STANDING_STEP_MS`, also inside a page: the request
 * that starts it answers before anything is read, and /health and every other request wait at most one step (P-13386,
 * D497, D499). Before each step it reads the live file and stops on the signal (the service closes, the result was
 * dropped, the scope was redacted), on a scope file that is gone and on an active standing policy, whose count nobody can
 * attest any more. The copy is removed when the run ends, by an error and a stop too.
 */
export function standingDryRun(follow: () => TrustRerunContext, dataDir: string, parts: StandingDryRunParts = {}): StandingDryRun {
  const countMax = parts.countMax ?? DISCARD_COUNT_MAX;
  const page = parts.page ?? rerunApprovalOnCopy;
  const clock = parts.clock ?? (() => performance.now());
  return async (open, path, scope, job) => {
    const live = async (): Promise<Db> => {
      await nextTurn();
      job.signal.throwIfAborted();
      const db = open();
      if (db === undefined) throw new StandingRunEnded("scope-closed");
      if (activeStandingPolicy(db) !== undefined) throw new StandingRunEnded("already-active");
      return db;
    };
    // What the page shows its progress against, read once: proposals filed after the start are not on the copy.
    const of = Math.min(countOpenProposals(await live()), countMax);
    job.onPage(0, of);
    const copy = await scratchCopy(path, dataDir, parts.snapshot);
    try {
      const hits: StandingCount["hits"] = {};
      let examined = 0;
      for (let after: number | null = 0; after !== null; ) {
        if (examined >= countMax) return { hits, examined, capped: true };
        await live();
        const run = page(copy, scope, follow(), after);
        while (!run.step(clock() + STANDING_STEP_MS, clock)) {
          job.onPage(examined + run.answer().examined, Math.max(of, examined + run.answer().examined));
          await live();
        }
        const answer = run.answer();
        examined += answer.examined;
        job.onPage(examined, Math.max(of, examined));
        for (const counts of [answer.would_discard_unattested, answer.would_discard]) {
          for (const hit of STANDING_HITS) if (counts[hit] !== undefined) hits[hit] = (hits[hit] ?? 0) + counts[hit];
        }
        after = answer.next_after;
      }
      return { hits, examined, capped: false };
    } finally {
      copy.dispose();
    }
  };
}

/** The external sample judge's switch and status for the ops socket (D490), read from the file at the time of the call. */
export function sampleJudgeOps(config: Config, now: () => Date): OpsDeps["trust"]["sampleJudge"] {
  const enabled = (scope: string): boolean => sampleJudgeOf(config, scope);
  return { enabled, status: (db, scope) => judgeStatus(db, scope, { enabled, model: config.approval?.auto_sample.judge?.model ?? null, agentEmails: agentEmailsOf(config), now }) };
}

/**
 * The approval rejudge behind its ops route (D470): it asks the live judge's port, books on its grant and halts at half
 * the grant's monthly cap, read from the booked usage in ops.sqlite; a cap of 0 counts as spent. Without stage c
 * nothing is asked.
 */
export function rejudgeOps(config: Config, memory: Pick<MemoryRuntime, "supportJudge" | "supportOn">, ops: OpsStore, now: () => Date): OpsDeps["trust"]["approvalRejudge"] {
  const stageC = config.search.reranker.enabled ? config.search.reranker : null;
  const deps: RejudgeDeps = {
    approval: config.approval,
    judge: memory.supportJudge,
    supportOn: (scope) => stageC !== null && memory.supportOn(scope),
    budgetShare: () => {
      if (stageC === null) return 0;
      const cap = stageC.monthly_cap_usd_per_grant;
      return cap === 0 ? 1 : spentByGrantThisMonthUsd(ops, now(), config.zone, SUPPORT_GRANT) / cap;
    },
    askCost: stageC === null ? null : (window, statement) => supportAskCost(stageC.model, window, statement),
    extractionGrant: EXTRACTION_GRANT,
    now,
  };
  return (db, scope, request) => rejudgeQuotes(db, scope, deps, request);
}

/** What the tick keeps between passes: the place per scope and policy, and the policies whose halt was logged. */
export interface DiscardTickState {
  cursors: Map<string, Map<number, number>>;
  halted: Set<string>;
}

/**
 * One pass of the discard tick (D465): one page per active policy and scope, from where the last pass of the policy
 * stopped; at the end of its set a policy starts again from the first. A policy whose attesting grant is no longer active
 * is logged once, not every hour (#432 R8). A scope not created or locked waits; a scope that fails is logged.
 */
export function discardTick(scopes: ScopeStore, configured: readonly string[], wiring: DiscardWiring, log: Logger, state: DiscardTickState): void {
  for (const scope of configured) {
    try {
      const db = openForExpiry(scopes, scope);
      if (db === null) continue;
      const own = state.cursors.get(scope) ?? new Map<number, number>();
      const answer = applyDiscardPolicies(db, scope, discardContext(wiring, scope), { after: 0, dryRun: false, startedBy: "tick", cursors: own });
      for (const applied of answer.policies) {
        if (applied.next_after === null) own.delete(applied.policy);
        else own.set(applied.policy, applied.next_after);
        const key = `${scope} ${String(applied.policy)}`;
        if (applied.stopped !== "attester-inactive") state.halted.delete(key);
        else if (!state.halted.has(key)) {
          state.halted.add(key);
          log.warn("discard-policy-halted", { scope, policy: applied.policy, reason: "attester-inactive" });
        }
      }
      state.cursors.set(scope, own);
      if (answer.policies.some((p) => p.run !== null)) scopes.recordWrite(scope);
    } catch (error) {
      log.error("discard-tick-failed", { scope, name: error instanceof Error ? error.name : typeof error });
    }
  }
}

/** The discard policies on the hourly tick (D465): the only `tick` caller of `applyDiscardPolicies`. */
export function startDiscardTimer(scopes: ScopeStore, configured: readonly string[], wiring: DiscardWiring, log: Logger): NodeJS.Timeout {
  const state: DiscardTickState = { cursors: new Map(), halted: new Set() };
  const timer = setInterval(() => {
    discardTick(scopes, configured, wiring, log, state);
  }, EXPIRY_TICK_MS);
  timer.unref();
  return timer;
}

function openForExpiry(scopes: ScopeStore, scope: string): Db | null {
  if (!scopes.exists(scope)) return null;
  try {
    return scopes.open(scope);
  } catch (error) {
    if (error instanceof ScopeLockedError || error instanceof ScopeNotCreatedError) return null;
    throw error;
  }
}

/** One timer for the memory runtime; a pass never overlaps the previous one. */
function startMemoryTimer(memory: MemoryRuntime, log: Logger): () => Promise<void> {
  let running: Promise<void> = Promise.resolve();
  let busy = false;
  const timer = setInterval(() => {
    if (busy) return;
    busy = true;
    running = memory
      .tick()
      .catch((error: unknown) => {
        log.error("memory-tick-failed", { name: error instanceof Error ? error.name : typeof error });
      })
      .finally(() => {
        busy = false;
      });
  }, MEMORY_TICK_MS);
  timer.unref();
  return () => {
    clearInterval(timer);
    return running;
  };
}

/**
 * Wiring for `groundnote serve`: public listener on HOST:PORT, ops listener on `<data dir>/ops.sock`. `sshKeygen` is
 * the image path (D420); no config or environment variable reaches it, only a test passes another one.
 */
export async function startService(raw: RawEnv, sshKeygen: string = IMAGE_SSH_KEYGEN): Promise<Running> {
  const { env, config, warnings, typesafeApiKey, feederSecrets } = loadStartup(raw);
  const now = (): Date => new Date();
  const startedAt = now().toISOString();
  const log = jsonLogger((line) => process.stdout.write(line), now);
  for (const warning of warnings) log.warn(warning.code, { detail: warning.message });
  for (const code of removeWorkLeftovers(env.dataDir)) log.error("work-leftover-remove-failed", { code });
  // A standing dry run's copy left by a killed process holds a scope's plaintext (D499); no job runs before the listener.
  const swept = sweepScratch(env.dataDir).length;
  if (swept > 0) log.info("standing-copies-removed", { count: swept });
  // Before the ops store: a start that fails on ssh-keygen leaves no ops.sqlite behind (review R7 of 2b).
  const sealed = sealedOps(config, sshKeygen);
  // Before the ops store and any scope handle as well: the refusal leaves nothing open and migrates no file.
  const removed = removedSealedScopes(config.scopes.map((s) => s.name), config.sealed, (scope) => scopeFile(env.dataDir, scope));
  if (removed.length > 0) {
    throw new StartupError("sealed-scope-removed", `sealed: ${removed.join(", ")} hold sealed entries or chains but are not under sealed.scopes; add them back with their tier`);
  }
  const ops = OpsStore.open(env.dataDir, now);
  let indexer: VectorIndexer | null = null;
  const lexical = lexicalOptions(config.search.lexical, config.search.synonyms, config.search.languages);
  const mounts = env.requireMountedDirs ? { mountGuard: onRootDevice } : {};
  const replay: ReplayDeps = { ops, lexical, backup: config.backup, log, dataDir: env.dataDir, configured: config.scopes.map((s) => s.name), ...mounts };
  const scopes = new ScopeStore(
    scopeStoreOptions(config, {
      dataDir: env.dataDir,
      ops,
      now,
      log,
      onWrite: (scope) => {
        indexer?.notify(scope);
      },
      afterOpen: (scope, db) => {
        replayIntoLive(replay, scope, db);
      },
    }),
  );
  scopes.warnUnknownFiles();
  const semantic = semanticStage(config, env.dataDir, scopes, log, now);
  indexer = semantic.indexer;
  const reranker = rerankStage(config, typesafeApiKey, ops, log, now);
  const stages: SearchStages = { b: semantic.b, c: reranker };
  const keys =
    env.authMode === "cloudflare-access" && config.access !== undefined
      ? accessKeySet(config.access.team_domain)
      : undefined;
  const version = packageVersion();
  const feederCounters = new FeederCounters(now, log);
  const keyDir = new KeyDirectory(env.keyDir);
  const tokenVault = fileTokenVault({ dataDir: env.dataDir, cipher: instanceCipher(ops, keyDir) });
  // D480: the standing discard policy, as the person who attested it while their grant still decides in the scope. Built
  // before the memory runtime, which hands it to intake, settle and source refresh (S4); the approval rerun below too.
  const discardAgents = new Set([...agentEmailsOf(config), ...agentApplicationEmails(authSettings(env, config, keys))]);
  const standingContext: StandingDiscardContext = {
    lexical,
    approval: config.approval,
    attesterActive: (grant, on) => personStillDecides(ops.listGrants(), grant, on, now(), discardAgents),
  };
  const standingDiscard = standingDiscarder(standingContext);
  const memory = memoryRuntime({ config, feederSecrets, ops, scopes, rerank: reranker, secret: (name) => raw[name], fetch: (input, init) => fetch(input, init), now, log, tokenVault, discard: standingCallDiscarder(standingContext) });
  const feeders = feederWorker({ ops: ops.db, scopes, config, secrets: feederSecrets, counters: feederCounters, fetch: (input, init) => fetch(input, init), now, log, listener: memory.listener, release: memory.release, ...(memory.standing === undefined ? {} : { standing: memory.standing }) });
  const configured = config.scopes.map((s) => s.name);
  const lock = new BackupLock();
  const run = (): Promise<RunAnswer> => runBackup({ dataDir: env.dataDir, backup: config.backup, configured, scopes, ops, snapshot: vacuumInto, now, keyDir, ...mounts });
  // One store for both listeners: the channel takes a `caller` value in, the release routes hand it out (16.17 4g-4).
  const callerStore = callerStoreFor(config.sealed);
  // Steps of the app that end before the listener and the scope files close (the MCP sessions, V3c).
  const closing: (() => Promise<void>)[] = [];
  // The trust follow-up, the approval rerun and the page's standing count read the same settings at the time of the call.
  const followContext = (): TrustRerunContext => ({ now: now(), search: searchSettings(config), approval: config.approval, feeders: config.feeders, release: memory.release, log, gate: memory.gate, absorb: absorbCorroborating, agentEmails: agentEmailsOf(config) });
  const standingJobs = new StandingJobs(standingDryRun(followContext, env.dataDir), { now, log });
  const app = createApp({ env, config, ops, scopes, log, now, keys, version, stages, backup: { lock, run, ...mounts }, feederSecrets, feederCounters, memory, standingJobs, sealEncrypt: encryptToRecipients, sshKeygen: sealed?.keygen ?? null, callerStore, onClose: (step) => {
    closing.push(step);
  } });

  const presence = new ChannelPresence();
  const epochsOf = (scope: string): EpochOut[] => (scopes.exists(scope) ? listEpochs(scopes.open(scope)) : []);
  let channel;
  try {
    channel =
      sealed === null
        ? { status: { state: "off" as const }, listener: null, detail: null }
        : await openKeyholderChannel({
          listen: sealed.config.channel?.listen,
          tls: () => readChannelTls(keyDir, now()),
          deps: {
            gate: {
              instance: sealed.instance,
              keygen: sealed.keygen,
              holder: channelHolderOf(ops.db),
              nonces: new NonceWindow(),
              strangers: new StrangerChecks(),
              budget: new SpawnBudget(),
              verify: verifySshSignature,
              now,
              startedAt: new Date(startedAt),
              chainKeys: () => chainKeys(Object.keys(sealed.config.scopes).flatMap(epochsOf)),
            },
            presence,
            scopes: Object.keys(sealed.config.scopes),
            epochs: epochsOf,
            scopeDb: (scope) => (scopes.exists(scope) ? scopes.open(scope) : undefined),
            integrity: { report: () => readSealedReport(sealed, now()), manifest: () => newestManifest(ops.db) },
            log,
            callers: callerStore,
            journals: new HolderJournals(ops.db, log),
          },
        });
  } catch (error) {
    await indexer?.stop();
    scopes.close();
    ops.close();
    throw error;
  }
  if (channel.status.state === "closed") log.warn("keyholder-channel-closed", { code: channel.status.code, detail: channel.detail });
  if (channel.status.state === "open") log.info("keyholder-channel-listening", { listen: channel.status.listen, spki_sha256: channel.status.spki_sha256 });
  const channelView: KeyholderChannelView = { status: channel.status, presence, host: hostFacts() };

  const discardWiring: DiscardWiring = {
    follow: followContext,
    lexical,
    approval: config.approval,
    ops,
    agentEmails: discardAgents,
  };
  let opsListener;
  try {
    const opsApp = createOpsApp({
      expiring: (db) => dueToExpire(db, config.approval, now()),
      heldByBound: (db) => heldByBound(db, config.zone, now()),
      token: env.opsToken,
      authMode: env.authMode,
      lock,
      ops,
      scopes,
      log,
      configured,
      vectorIndex: semantic.vectorIndex,
      keyDir,
      feeders,
      sealed,
      channel: channelView,
      trust: {
        lexical,
        approval: config.approval,
        publicUrl: config.public_url,
        agentApplicationEmails: agentApplicationEmails(authSettings(env, config, keys)),
        rerun: (db, scope, after) => rerunTrust(db, scope, followContext(), after),
        approvalRerun: (db, scope, request) => rerunApproval(db, scope, { ...followContext(), discard: standingDiscard }, { ...request, startedBy: "ops" }),
        approvalRejudge: rejudgeOps(config, memory, ops, now),
        releaseBrake,
        agentEmails: agentEmailsOf(config),
        discard: discardOps(discardWiring),
        standing: standingOps(discardWiring, (scope) => {
          standingJobs.forget(scope);
        }),
        sampleJudge: sampleJudgeOps(config, now),
      },
      memory: memoryOps({
        config,
        ops: ops.db,
        scopes,
        stages,
        extraction: memory.extractionSettings,
        evalDir: env.evalDir,
        dataDir: env.dataDir,
        snapshot: vacuumInto,
        runners: memory.runners,
        logins: memory.logins,
        connectorEnv: memory.connectorEnv,
        probe: probeModel({ config, secret: (name) => raw[name], claudeCommand: env.claudeCommand, fetch: (input, init) => fetch(input, init) }),
        now,
        log,
      }),
      verify: (names) =>
        verifyBackups({ dataDir: env.dataDir, zone: config.zone, backup: config.backup, scopes, ops, runner: spawnRunner, snapshot: vacuumInto, now, lexical, keyDir }, names),
      run,
      probe: (names) =>
        probeBackups(
          { dataDir: env.dataDir, zone: config.zone, backup: config.backup, scopes, ops, runner: spawnRunner, snapshot: vacuumInto, now, lexical, keyDir, ...mounts },
          names,
        ),
      facts: { instance: config.instance, version, startedAt, zone: config.zone, dataDir: realpathSync(env.dataDir), backup: config.backup },
      now,
    });
    opsListener = await startOpsListener(opsApp, env.opsSocket);
  } catch (error) {
    await channel.listener?.close();
    await indexer?.stop();
    scopes.close();
    ops.close();
    throw error;
  }
  log.info("ops-listening", { socket: opsListener.path });
  let publicListener;
  try {
    publicListener = await listen(app.fetch, env.host, env.port);
  } catch (error) {
    await opsListener.close();
    await channel.listener?.close();
    await indexer?.stop();
    scopes.close();
    ops.close();
    throw error;
  }
  log.info("listening", { host: publicListener.host, port: publicListener.port, mode: env.authMode });
  const purgeRetry = setInterval(() => {
    retryPendingPurges(replay, lock, (scope) => scopes.open(scope));
  }, PURGE_RETRY_MS);
  purgeRetry.unref();
  const expiry = startExpiryTimer(scopes, configured, config.approval, now, log);
  const sample = startSampleTimer(scopes, configured, config.approval, config.zone, now, log);
  const discard = startDiscardTimer(scopes, configured, discardWiring, log);
  const stopFeeders = startFeederTimer(feeders, log);
  const stopMemory = startMemoryTimer(memory, log);
  return {
    publicPort: publicListener.port,
    opsSocket: opsListener.path,
    close: async () => {
      clearInterval(purgeRetry);
      clearInterval(expiry);
      clearInterval(sample);
      clearInterval(discard);
      // Before the scope files close: a page of the standing dry run would read a closed handle (D498).
      await standingJobs.stop();
      // Before the listener: an open session stream would keep its connection, and its question ends in the scope file.
      for (const step of closing) await step();
      await publicListener.close();
      await stopFeeders();
      await stopMemory();
      await opsListener.close();
      await channel.listener?.close();
      callerStore.clear();
      await indexer?.stop();
      await lock.idle();
      reranker.flush();
      scopes.close();
      ops.close();
    },
  };
}

/**
 * The `sealed` block as the ops routes run it, null without it (architecture.md §16.3). `ssh-keygen` is checked once
 * here: without it no epoch can be checked, so the start fails instead of every submission.
 */
function sealedOps(config: Config, sshKeygen: string): SealedOps | null {
  const sealed = config.sealed;
  if (sealed === undefined) return null;
  try {
    return { config: sealed, instance: config.instance, keygen: resolveSshKeygen(sshKeygen), reportFs: nodeReportFs };
  } catch (error) {
    throw new StartupError("sealed-ssh-keygen-missing", `sealed: no executable ssh-keygen at ${sshKeygen}`, { cause: error });
  }
}

/** The age cipher of the token vault (docs/m365.md): encrypts to the current instance key, decrypts with its identities. */
function instanceCipher(ops: OpsStore, keyDir: KeyDirectory): VaultCipher {
  return {
    async encrypt(plain) {
      const recipient = ops.currentKey(INSTANCE_KEY)?.recipient;
      return recipient === undefined ? null : encryptBuffer(plain, recipient);
    },
    async decrypt(cipher) {
      if (!hasAgeHeader(cipher)) return { ok: false, code: "token-undecryptable" };
      const loaded = await keyDir.load(INSTANCE_KEY, new Set(readDiscardedKeyIds(ops.db, INSTANCE_KEY)));
      if (!loaded.ok) return { ok: false, code: loaded.code === "key-missing" ? "key-missing" : "token-unreadable" };
      try {
        return { ok: true, plain: (await decryptBuffer(cipher, loaded.identities)).plain };
      } catch (error) {
        if (error instanceof Undecryptable) return { ok: false, code: "token-undecryptable" };
        throw error;
      }
    },
  };
}

/** Starts the service and keeps it running until SIGINT or SIGTERM. */
export async function serve(raw: RawEnv): Promise<void> {
  const running = await startService(raw);
  await new Promise<void>((resolve) => {
    const stop = (): void => {
      resolve();
    };
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
  });
  await running.close();
}
