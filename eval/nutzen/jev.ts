import { performance } from "node:perf_hooks";
import type { Config } from "../../src/config/file.js";
import type { OpsStore } from "../../src/db/ops-store.js";
import type { Logger } from "../../src/log.js";
import { jevAskBody, jevClient, jevRequestBody, type JevAsk, type JevAsker, type JevClient, type JevInput, type JevModel, type JevResult } from "../../src/search/rerank/jev-client.js";
import { RerankStage } from "../../src/search/rerank/stage-c.js";
import { AnsweredModels, bodyCeilingTokens, bookedTokens, jevUsd } from "../semantic/jev-model.js";
import { UseRunError } from "./instance.js";

/**
 * Stage c of `eval:nutzen run --stages abc` (eval/nutzen/SCHNITT.md §7.10, V-29): the JEV client the server builds, with
 * the model under test, behind a guard for the whole run. The guard sends no call that could pass the cap with its body
 * ceiling (`bodyCeilingTokens`; the client's estimate is no ceiling), and it stops at the first answer that names another
 * model than the one asked. Once stopped it sends nothing more; the runner reads `stopped` and ends with its code.
 */

export interface JevTotals {
  calls: number;
  unmeteredCalls: number;
  /** As the provider reported them; a call with an unmetered request adds nothing here, only to `bookedTokens`. */
  inputTokens: number;
  outputTokens: number;
  /** What the cap counts: reported tokens, the ceiling where a request reported nothing. */
  bookedTokens: number;
}

const REFUSED: JevResult = { ok: false, reason: "withdrawn", status: null, usage: { calls: 0, unmeteredCalls: 0, inputTokens: 0, outputTokens: 0 } };

export class JevGuard implements JevClient, JevAsker {
  readonly totals: JevTotals = { calls: 0, unmeteredCalls: 0, inputTokens: 0, outputTokens: 0, bookedTokens: 0 };
  readonly #answered: AnsweredModels;
  readonly #inner: JevClient & JevAsker;
  /** Booked tokens plus the ceilings of the calls in flight. */
  #reserved = 0;
  #stopped: UseRunError | null = null;

  constructor(
    readonly model: JevModel,
    apiKey: string,
    send: typeof fetch,
    readonly capUsd: number,
  ) {
    this.#answered = new AnsweredModels(send);
    this.#inner = jevClient({ apiKey, model, fetch: this.#answered.fetch, now: () => performance.now() });
  }

  /** Why the guard stopped sending; null while it sends. */
  get stopped(): UseRunError | null {
    return this.#stopped;
  }

  get usd(): number {
    return jevUsd(this.model, this.totals.bookedTokens);
  }

  score(input: JevInput): Promise<JevResult> {
    return this.#call(bodyCeilingTokens(jevRequestBody(this.model, input.query, input.statements)), () => this.#inner.score(input));
  }

  ask(input: JevAsk): Promise<JevResult> {
    return this.#call(bodyCeilingTokens(jevAskBody(this.model, input)), () => this.#inner.ask(input));
  }

  async #call(ceiling: number, send: () => Promise<JevResult>): Promise<JevResult> {
    if (this.#stopped !== null) return REFUSED;
    if (jevUsd(this.model, this.#reserved + ceiling) > this.capUsd) {
      this.#stopped = new UseRunError("cost-cap", `the next JEV call could pass the cap of ${String(this.capUsd)} USD with its ceiling; spent ${this.usd.toFixed(5)} USD in ${String(this.totals.calls)} calls`);
      return REFUSED;
    }
    this.#reserved += ceiling;
    const result = await send();
    const booked = bookedTokens(result.usage, ceiling);
    this.#reserved += booked - ceiling;
    this.totals.calls += result.usage.calls;
    this.totals.unmeteredCalls += result.usage.unmeteredCalls;
    // with an unmetered request the client mixes its own estimate into `inputTokens`: no provider count, only booked
    this.totals.inputTokens += result.usage.unmeteredCalls === 0 ? result.usage.inputTokens : 0;
    this.totals.outputTokens += result.usage.outputTokens;
    this.totals.bookedTokens += booked;
    const others = Object.entries(this.#answered.counts).filter(([name]) => name !== this.model);
    if (others.length === 0) return result;
    // the names passed the pattern of AnsweredModels (`jev-…` or `unreported`), so they may be printed
    this.#stopped ??= new UseRunError("jev-model-mismatch", `asked ${this.model}, answered ${others.map(([name, n]) => `${name} ${String(n)}`).join(", ")}`);
    // scores of another model must not enter the ranking
    return REFUSED;
  }
}

/** Stage c as the server builds it (`src/main.ts`), with the guard as client and asker. */
export function useStageC(config: Config, guard: JevGuard, ops: OpsStore, log: Logger): RerankStage {
  const reranker = config.search.reranker;
  if (!reranker.enabled) throw new UseRunError("usage", "stage c needs the reranker on in the config");
  return new RerankStage({ reranker, scopes: config.scopes, client: guard, asker: guard, ops, zone: config.zone, now: () => new Date(), log });
}
