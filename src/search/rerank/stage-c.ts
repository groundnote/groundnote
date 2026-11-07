import { performance } from "node:perf_hooks";
import type { RerankerConfig } from "../../config/file.js";
import type { Db } from "../../db/connection.js";
import type { OpsStore } from "../../db/ops-store.js";
import { redactedIds } from "../../domain/redacted.js";
import type { Logger } from "../../log.js";
import type { StageState } from "../schemas.js";
import type { Candidate, SearchStage, StageOutcome, StageQuery, StageReadiness, StageRequest } from "../stage.js";
import { mergeUsage, monthIn, spentByGrantThisMonthUsd, spentThisMonthUsd, unbookedUsd, usageKey, usageRow, writeUsage, type UsageRow } from "./budget.js";
import { errorFields } from "../stage.js";
import { estimatedInputTokens, jevRequestBody, MAX_REQUESTS_PER_SCORE, type JevClient, type JevResult } from "./jev-client.js";
import { CallSlots } from "./slots.js";

/** Heads per scope sent to the reranker (code constant, docs/search/stages-b-c.md §14.1); heads past it drop. */
export const RERANK_CANDIDATES = 50;

/** Stage-c calls running at once per grant and per instance (D267); a search waits for a place until its deadline. */
export const RERANK_CALLS_PER_GRANT = 2;
export const RERANK_CALLS_PER_INSTANCE = 8;

export interface RerankScope {
  name: string;
  reranker: boolean;
  providers_allowed: readonly string[];
}

export interface RerankStageDeps {
  reranker: RerankerConfig;
  scopes: readonly RerankScope[];
  /** Null when no scope can run stage c (then there is no key either). */
  client: JevClient | null;
  ops: OpsStore;
  zone: string;
  now: () => Date;
  log: Logger;
  /** Clock of `deadline`, in ms; `performance.now` by default, as in `search()`. */
  monotonic?: () => number;
}

function off(reason: string): StageState {
  return { state: "off", duration_ms: null, reason };
}

/** Reasons of section 9; counts and limits only, never query or rule text. */
function failedReason(result: Extract<JevResult, { ok: false }>, timeoutMs: number): string {
  switch (result.reason) {
    case "timeout":
      return `timeout after ${String(timeoutMs)} ms`;
    case "http":
      return `provider answered ${String(result.status)}`;
    case "network":
      return "network error";
    case "invalid":
      return "invalid answer";
  }
}

function statementOf(db: Db, candidate: Candidate): string {
  const row = db.prepare("SELECT statement FROM rule_version WHERE rule_id = ? AND version = ?").get(candidate.ruleId, candidate.version) as
    | { statement: string }
    | undefined;
  if (row === undefined) throw new Error(`no version ${String(candidate.version)} of a reranked head`);
  return row.statement;
}

/**
 * Stage c (§7–§9): the statements of the first {@link RERANK_CANDIDATES} heads of a scope in one JEV
 * call; heads scoring at least the threshold of the query's use, ordered by score (ties keep the incoming order). Budget
 * before the call, usage of every HTTP request after the call, failed or not. Usage whose write
 * failed (SQLITE_BUSY) stays in memory, one increment per usage row, counts against the caps
 * and is written before the next budget check, with the next usage and by {@link RerankStage.flush}.
 * A call runs only in a place of {@link CallSlots} and reserves its estimated cost (every request
 * it may send, unmetered) until its usage is recorded, so parallel searches see each other (D267).
 */
export class RerankStage implements SearchStage {
  readonly name = "c";
  readonly #unbooked = new Map<string, UsageRow>();
  readonly #reserved = new Set<UsageRow>();
  readonly #slots = new CallSlots(RERANK_CALLS_PER_GRANT, RERANK_CALLS_PER_INSTANCE);

  constructor(private readonly deps: RerankStageDeps) {}

  /** Writes what is unbooked, oldest row first, until a write fails; that one and the rest stay. */
  #book(): void {
    for (const [key, row] of this.#unbooked) {
      try {
        writeUsage(this.deps.ops, row);
      } catch (error) {
        this.deps.log.error("reranker-usage-error", { scope: row.scope, unbooked_rows: this.#unbooked.size, ...errorFields(error) });
        return;
      }
      this.#unbooked.delete(key);
    }
  }

  #record(row: UsageRow): void {
    const key = usageKey(row);
    const earlier = this.#unbooked.get(key);
    // re-inserted, so the map keeps the order rows became unbooked in
    this.#unbooked.delete(key);
    this.#unbooked.set(key, earlier === undefined ? row : mergeUsage(earlier, row));
    this.#book();
  }

  /** The cap a search of `grantId` has reached at `at`, the instance's first; null when none. Calls in flight count with their reservation. */
  #reachedCap(grantId: string, at: Date): string | null {
    const { reranker, ops, zone } = this.deps;
    if (!reranker.enabled) return null;
    const month = `(${monthIn(zone, at)}, ${zone})`;
    const pending = [...this.#unbooked.values(), ...this.#reserved];
    if (spentThisMonthUsd(ops, at, zone) + unbookedUsd(pending, at, zone) >= reranker.monthly_cap_usd) {
      return `monthly cap of ${String(reranker.monthly_cap_usd)} USD reached ${month}`;
    }
    if (spentByGrantThisMonthUsd(ops, at, zone, grantId) + unbookedUsd(pending, at, zone, grantId) >= reranker.monthly_cap_usd_per_grant) {
      return `monthly cap of ${String(reranker.monthly_cap_usd_per_grant)} USD per grant reached ${month}`;
    }
    return null;
  }

  /** Books what is unbooked, then the cap `grantId` has reached now; null when none. */
  #budgetCheck(grantId: string): string | null {
    if (this.#unbooked.size > 0) this.#book();
    return this.#reachedCap(grantId, this.deps.now());
  }

  /** At shutdown, after the last search: one more write of what is unbooked. What it cannot write is lost, and logged. */
  flush(): void {
    this.#book();
    if (this.#unbooked.size > 0) this.deps.log.error("reranker-usage-lost", { unbooked_rows: this.#unbooked.size });
  }

  /** `reranker.timeout_ms`; the caller derives the deadline from it. */
  get timeoutMs(): number {
    return this.deps.reranker.enabled ? this.deps.reranker.timeout_ms : 0;
  }

  readiness(scopes: readonly string[], grantId: string): StageReadiness {
    const { reranker, client, now } = this.deps;
    if (!reranker.enabled || client === null) return "off";
    if (!scopes.some((scope) => this.availability(scope) === null)) return "off";
    return this.#reachedCap(grantId, now()) === null ? "on" : "budget";
  }

  availability(scope: string): StageState | null {
    const { reranker, scopes, client } = this.deps;
    if (!reranker.enabled) return off("disabled in config");
    const entry = scopes.find((s) => s.name === scope);
    if (entry?.reranker !== true) return off("disabled for this scope");
    if (!entry.providers_allowed.includes("typesafe")) return { state: "not-allowed", duration_ms: null, reason: "provider typesafe not allowed for this scope" };
    if (client === null) return off("disabled in config");
    return null;
  }

  start(input: { query: StageQuery; grantId: string; deadline: number; signal: AbortSignal }): StageRequest {
    const { reranker, client, zone, now, log } = this.deps;
    const monotonic = this.deps.monotonic ?? (() => performance.now());
    const query = input.query.text ?? input.query.terms.join(" ");
    const run = async ({ scope, db, candidates }: { scope: string; db: Db; candidates: readonly Candidate[] }): Promise<StageOutcome> => {
      if (!reranker.enabled || client === null) return { state: "failed", reason: "disabled in config" };
      const redacted = redactedIds(db, "rule");
      const heads = candidates.filter((c) => !redacted.has(c.ruleId)).slice(0, RERANK_CANDIDATES);
      if (heads.length === 0) return { state: "ran", reason: "nothing to rerank", candidates: [] };
      const early = this.#budgetCheck(input.grantId);
      if (early !== null) return { state: "budget", reason: early };
      const release = await this.#slots.acquire(input.grantId, input.signal, input.deadline - monotonic());
      if (release === null) {
        log.warn("reranker-busy", { scope });
        return { state: "failed", reason: `no free reranker place within ${String(reranker.timeout_ms)} ms` };
      }
      let result: JevResult;
      try {
        const reached = this.#budgetCheck(input.grantId);
        if (reached !== null) return { state: "budget", reason: reached };
        const statements = heads.map((h) => statementOf(db, h));
        const estimate = estimatedInputTokens(jevRequestBody(reranker.model, query, statements));
        const reservation = usageRow({ now: now(), zone, provider: "typesafe", model: reranker.model, scope, grantId: input.grantId, calls: 0, unmeteredCalls: 0, inputTokens: MAX_REQUESTS_PER_SCORE * estimate, outputTokens: 0 });
        this.#reserved.add(reservation);
        try {
          result = await client.score({ query, statements, deadline: input.deadline, signal: input.signal });
          // the call has happened and is billed: a failed bookkeeping write (SQLITE_BUSY) is logged, kept
          // for the cap and the next write, and does not throw the answer away
          if (result.usage.calls > 0) {
            let row: UsageRow | null = null;
            try {
              row = usageRow({ now: now(), zone, provider: "typesafe", model: reranker.model, scope, grantId: input.grantId, ...result.usage });
            } catch (error) {
              log.error("reranker-usage-error", { scope, ...errorFields(error) });
            }
            if (row !== null) this.#record(row);
          }
        } finally {
          this.#reserved.delete(reservation);
        }
      } finally {
        release();
      }
      if (!result.ok) {
        log.warn("reranker-failed", { scope, reason: result.reason, status: result.status });
        return { state: "failed", reason: failedReason(result, reranker.timeout_ms) };
      }
      const threshold = input.query.proactive ? reranker.threshold_proactive : reranker.threshold;
      const scored = heads
        .map((head, i) => ({ head, i, score: result.scores[i] ?? 0 }))
        .filter((s) => s.score >= threshold)
        .sort((x, y) => y.score - x.score || x.i - y.i)
        .map(({ head, score }) => ({ ...head, score }));
      return { state: "ran", reason: null, candidates: scored };
    };
    return { run };
  }
}
