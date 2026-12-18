import { performance } from "node:perf_hooks";
import type { RerankerConfig } from "../../config/file.js";
import type { Db } from "../../db/connection.js";
import type { OpsStore } from "../../db/ops-store.js";
import { redactedIds, targetsSendable } from "../../domain/redacted.js";
import type { Logger } from "../../log.js";
import type { StageState } from "../schemas.js";
import { findSecrets } from "../../decision/policy/secrets.js";
import { passageEmbeddingText } from "../passages/build.js";
import type { Candidate, PassageCandidate, SearchStage, StageInput, StageOutcome, StageQuery, StageReadiness, StageRequest } from "../stage.js";
import { cappedAsAgent, mergeUsage, monthIn, spentByAgentsThisMonthUsd, spentByGrantThisMonthUsd, spentThisMonthUsd, unbookedUsd, usageKey, usageRow, writeUsage, type UsageRow } from "./budget.js";
import { errorFields } from "../stage.js";
import { coverageAsk, estimatedInputTokens, jevAskBody, jevRequestBody, MAX_REQUESTS_PER_SCORE, type JevAsk, type JevAsker, type JevClient, type JevResult } from "./jev-client.js";
import { CallSlots } from "./slots.js";

/** Heads per scope sent to the reranker (code constant, docs/search/stages-b-c.md §14.1); heads past it drop. */
export const RERANK_CANDIDATES = 50;

/** Heads of an answer the coverage verdict reads: what an agent reads first, and few enough to stay cheap. */
export const COVERAGE_CANDIDATES = 10;

/** Stage-c calls running at once per grant and per instance (D267); a search waits for a place until its deadline. */
export const RERANK_CALLS_PER_GRANT = 2;
export const RERANK_CALLS_PER_INSTANCE = 8;

export interface RerankScope {
  name: string;
  reranker: boolean;
  /**
   * `scopes[].rerank_search`; `false` keeps the scope's searches from stage c and the coverage verdict, while
   * {@link RerankStage.ask} still runs there. Absent counts as `true`, the schema's default.
   */
  rerank_search?: boolean;
  providers_allowed: readonly string[];
}

/** Reason of a scope that allows the reranker but switched it off for its searches (`rerank_search: false`). */
export const SEARCH_OFF_REASON = "search disabled for this scope";

export interface RerankStageDeps {
  reranker: RerankerConfig;
  scopes: readonly RerankScope[];
  /** Null when no scope can run stage c (then there is no key either). */
  client: JevClient | null;
  /** The general question of the other JEV uses; null or absent: coverage and `ask` give nothing. */
  asker?: JevAsker | null;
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
    case "withdrawn":
      return "withdrawn before sending";
  }
}

/** A call that cannot start or ran: `stopped` carries the reason of the stage state. */
export type Metered = { state: "stopped"; outcome: Extract<StageOutcome, { state: "failed" | "budget" }> } | { state: "called"; result: JevResult };

function statementOf(db: Db, candidate: Candidate): string {
  const row = db.prepare("SELECT statement FROM rule_version WHERE rule_id = ? AND version = ?").get(candidate.ruleId, candidate.version) as
    | { statement: string }
    | undefined;
  if (row === undefined) throw new Error(`no version ${String(candidate.version)} of a reranked head`);
  return row.statement;
}

/**
 * What JEV would read of a passage (D405): page title and heading path in front, then the passage, as the
 * embedding reads it; `gone` when the passage was replaced or its page redacted since the search found it,
 * `secret` when the text holds one (D406): page text is stored unscanned, and none of it leaves with one.
 */
export function passageForJudge(db: Db, candidate: PassageCandidate): { text: string } | { withheld: "gone" | "secret" } {
  const row = db
    .prepare(
      `SELECT title, heading_path, text FROM passage p WHERE source_id = ? AND version = ? AND passage_no = ?
         AND NOT EXISTS (SELECT 1 FROM redaction x WHERE x.target = 'source/' || p.source_id)`,
    )
    .get(candidate.sourceId, candidate.version, candidate.passageNo) as { title: string; heading_path: string | null; text: string } | undefined;
  if (row === undefined) return { withheld: "gone" };
  const text = passageEmbeddingText(row.title, row.heading_path === null ? [] : (JSON.parse(row.heading_path) as string[]), row.text);
  return findSecrets([text]).length > 0 ? { withheld: "secret" } : { text };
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

  /**
   * The cap a search of `grantId` has reached at `at`: the instance's first, then the agents' together
   * (only for an id {@link cappedAsAgent}, D435), then the grant's own; null when none. Calls in flight count with their reservation.
   */
  #reachedCap(grantId: string, at: Date): string | null {
    const { reranker, ops, zone } = this.deps;
    if (!reranker.enabled) return null;
    const month = `(${monthIn(zone, at)}, ${zone})`;
    const pending = [...this.#unbooked.values(), ...this.#reserved];
    if (spentThisMonthUsd(ops, at, zone) + unbookedUsd(pending, at, zone) >= reranker.monthly_cap_usd) {
      return `monthly cap of ${String(reranker.monthly_cap_usd)} USD reached ${month}`;
    }
    if (cappedAsAgent(grantId) && spentByAgentsThisMonthUsd(ops, at, zone) + unbookedUsd(pending, at, zone, cappedAsAgent) >= reranker.monthly_cap_usd_agents) {
      return `monthly cap of ${String(reranker.monthly_cap_usd_agents)} USD for agent grants reached ${month}`;
    }
    if (spentByGrantThisMonthUsd(ops, at, zone, grantId) + unbookedUsd(pending, at, zone, (id) => id === grantId) >= reranker.monthly_cap_usd_per_grant) {
      return `monthly cap of ${String(reranker.monthly_cap_usd_per_grant)} USD per grant reached ${month}`;
    }
    return null;
  }

  /** Books what is unbooked, then the cap `grantId` has reached now; null when none. */
  #budgetCheck(grantId: string): string | null {
    if (this.#unbooked.size > 0) this.#book();
    return this.#reachedCap(grantId, this.deps.now());
  }

  /** Budget, a place and a reservation before `call`, usage after it, failed or not. */
  async #metered(scope: string, input: { grantId: string; signal: AbortSignal; deadline: number }, body: () => string, call: () => Promise<JevResult>): Promise<Metered> {
    const { reranker, zone, now, log } = this.deps;
    if (!reranker.enabled) return { state: "stopped", outcome: { state: "failed", reason: "disabled in config" } };
    const monotonic = this.deps.monotonic ?? (() => performance.now());
    const early = this.#budgetCheck(input.grantId);
    if (early !== null) return { state: "stopped", outcome: { state: "budget", reason: early } };
    const release = await this.#slots.acquire(input.grantId, input.signal, input.deadline - monotonic());
    if (release === null) {
      log.warn("reranker-busy", { scope });
      return { state: "stopped", outcome: { state: "failed", reason: `no free reranker place within ${String(reranker.timeout_ms)} ms` } };
    }
    try {
      const reached = this.#budgetCheck(input.grantId);
      if (reached !== null) return { state: "stopped", outcome: { state: "budget", reason: reached } };
      const estimate = estimatedInputTokens(body());
      const reservation = usageRow({ now: now(), zone, provider: "typesafe", model: reranker.model, scope, grantId: input.grantId, calls: 0, unmeteredCalls: 0, inputTokens: MAX_REQUESTS_PER_SCORE * estimate, outputTokens: 0 });
      this.#reserved.add(reservation);
      try {
        const result = await call();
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
        return { state: "called", result };
      } finally {
        this.#reserved.delete(reservation);
      }
    } finally {
      release();
    }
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
    if (!scopes.some((scope) => this.availability(scope) === null && this.searchOff(scope) === null)) return "off";
    return this.#reachedCap(grantId, now()) === null ? "on" : "budget";
  }

  /**
   * Non-null where the scope allows the reranker but `rerank_search: false` keeps it from sorting the scope's
   * searches. Apart from {@link availability}: such a scope consents to JEV, so it keeps no other scope of a
   * search from stage c, and the other JEV uses ({@link ask}) still run in it.
   */
  searchOff(scope: string): StageState | null {
    return this.deps.scopes.find((s) => s.name === scope)?.rerank_search === false ? off(SEARCH_OFF_REASON) : null;
  }

  /** Non-null: the scope may send nothing to JEV at all, neither for a search nor for {@link ask}. */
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
    const { reranker, client, log } = this.deps;
    const query = input.query.text ?? input.query.terms.join(" ");
    const run = async ({ scope, db, candidates, passages = [] }: StageInput): Promise<StageOutcome> => {
      if (!reranker.enabled || client === null) return { state: "failed", reason: "disabled in config" };
      const redacted = redactedIds(db, "rule");
      const heads = candidates.filter((c) => !redacted.has(c.ruleId)).slice(0, RERANK_CANDIDATES);
      const pieces = passages.flatMap((p) => {
        const judged = passageForJudge(db, p);
        return "text" in judged ? [{ passage: p, text: judged.text }] : [];
      });
      if (heads.length === 0 && pieces.length === 0) return { state: "ran", reason: "nothing to rerank", candidates: [], ...(passages.length === 0 ? {} : { passages: [] }) };
      // one call for both: passages follow the rules, so a scope without passages sends what it sent before
      const statements = [...heads.map((h) => statementOf(db, h)), ...pieces.map((p) => p.text)];
      // Read now, sent after the waits for a place and a retry: one item erased meanwhile withdraws the whole request (D472).
      const targets = [...heads.map((h) => `rule/${h.ruleId}`), ...pieces.map((p) => `source/${p.passage.sourceId}`)];
      const stillSendable = (): boolean => targetsSendable(db, targets);
      const metered = await this.#metered(scope, input, () => jevRequestBody(reranker.model, query, statements), () => client.score({ query, statements, deadline: input.deadline, signal: input.signal, stillSendable }));
      if (metered.state === "stopped") return metered.outcome;
      const { result } = metered;
      if (!result.ok) {
        log.warn("reranker-failed", { scope, reason: result.reason, status: result.status });
        return { state: "failed", reason: failedReason(result, reranker.timeout_ms) };
      }
      const threshold = input.query.proactive ? reranker.threshold_proactive : reranker.threshold;
      const kept = <T>(items: readonly T[], offset: number): (T & { score: number })[] =>
        items
          .map((item, i) => ({ item, i, score: result.scores[offset + i] ?? 0 }))
          .filter((s) => s.score >= threshold)
          .sort((x, y) => y.score - x.score || x.i - y.i)
          .map(({ item, score }) => ({ ...item, score }));
      const scored = kept(heads, 0);
      if (passages.length === 0) return { state: "ran", reason: null, candidates: scored };
      return { state: "ran", reason: null, candidates: scored, passages: kept(pieces.map((p) => p.passage), heads.length) };
    };
    return { run };
  }

  /**
   * Any JEV question of this phase under the caps, places and reservations of stage c, for one scope
   * that may use the reranker. Whether a use is switched on (`memory.scopes.<s>.jev_uses`) the caller
   * checks first: this only spends, and only where the scope allows the provider at all.
   */
  async ask(scope: string, grantId: string, question: JevAsk): Promise<Metered> {
    const { reranker } = this.deps;
    const asker = this.deps.asker ?? null;
    const blocked = this.availability(scope);
    if (blocked !== null || asker === null || !reranker.enabled) return { state: "stopped", outcome: { state: "failed", reason: blocked?.reason ?? "disabled in config" } };
    return this.#metered(scope, { grantId, signal: question.signal, deadline: question.deadline }, () => jevAskBody(reranker.model, question), () => asker.ask(question));
  }

  /**
   * The coverage verdict over the heads an answer keeps: the probability that one of them answers the
   * query, null when none was given. Metered like a rerank call, because it is one. Whatever goes wrong
   * leaves the answer as the score made it: a verdict can only lower a claim, so its absence lowers none.
   */
  async cover(input: { query: StageQuery; grantId: string; scope: string; db: Db; candidates: readonly Candidate[]; deadline: number; signal: AbortSignal }): Promise<number | null> {
    const { log } = this.deps;
    // part of the search: a scope whose searches stage c does not sort gets no verdict either
    if (input.candidates.length === 0 || this.searchOff(input.scope) !== null) return null;
    const query = input.query.text ?? input.query.terms.join(" ");
    const redacted = redactedIds(input.db, "rule");
    const heads = input.candidates.filter((c) => !redacted.has(c.ruleId)).slice(0, COVERAGE_CANDIDATES);
    if (heads.length === 0) return null;
    const statements = heads.map((h) => statementOf(input.db, h));
    const targets = heads.map((h) => `rule/${h.ruleId}`);
    const stillSendable = (): boolean => targetsSendable(input.db, targets);
    const metered = await this.ask(input.scope, input.grantId, { ...coverageAsk(query, statements), deadline: input.deadline, signal: input.signal, stillSendable });
    if (metered.state === "stopped") return null;
    if (!metered.result.ok) {
      log.warn("reranker-cover-failed", { scope: input.scope, reason: metered.result.reason, status: metered.result.status });
      return null;
    }
    return metered.result.scores[0] ?? null;
  }
}
