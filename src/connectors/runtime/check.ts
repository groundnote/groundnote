import type { IngestConnectorConfig } from "../../config/memory/connectors.js";
import type { IngestConnector } from "../../contracts/connector.js";
import type { Db } from "../../db/connection.js";
import type { Logger } from "../../log.js";
import { errorFields } from "../../search/stage.js";
import { settledCurrent } from "./ingest.js";
import { addPending, itemBySource, type Item, type Owner } from "./state.js";

/**
 * The check before quoting (D408): asks the ingest connector of a passage's scope for the foreign edit
 * time of its page and compares it with what the runtime read (D322). It writes nothing but the queue:
 * a page that changed since, or went away, is queued for the runner exactly as a signed webhook would
 * queue it. Refs come from `memory_item`, never from the request.
 */

/** Checks one connector sends in any minute: a third of Notion's limit, so the poll keeps the rest. */
export const CHECKS_PER_MINUTE = 60;
/** How long the answer for one page of one connector is reused; `checked_at` stays the time of that answer. */
export const CHECK_CACHE_MS = 60_000;
const MINUTE_MS = 60_000;

export type CheckFailure =
  | "timeout"
  | "budget"
  | "rate-limited"
  | "unreachable"
  | "auth-failed"
  | "token-missing"
  | "gone"
  | "untracked"
  | "no-connector"
  | "invalid"
  | "internal"
  | `http-${number}`;

/**
 * `stale` only when Notion names a newer edit than the stored read. `unchecked: settling`: Notion names no newer edit,
 * but the read came within two minutes of the edit, so it may lack the edit's last keystrokes (D322); the page is queued.
 */
export type CheckResult =
  | { state: "checked"; checked_at: string }
  | { state: "stale"; checked_at: string }
  | { state: "unchecked"; reason: "settling" }
  | { state: "failed"; reason: CheckFailure };

export interface CheckHead {
  scope: string;
  sourceId: string;
  /** `source.feeder` of the passage's source; only `connector:<id>` can be checked. */
  feeder: string;
}

export interface CheckConnector {
  config: Pick<IngestConnectorConfig, "scope">;
  connector: IngestConnector;
}

export interface PassageCheckDeps {
  /** Ingest connectors by id, the instances of runner and webhook: one client and one rate budget per token. */
  connectors: ReadonlyMap<string, CheckConnector>;
  ops: Db;
  now: () => Date;
  log: Logger;
}

export interface PassageChecker {
  /** One result per head, in the same order; never throws. */
  check(heads: readonly CheckHead[], signal: AbortSignal): Promise<CheckResult[]>;
}

type Peeked = { state: "present"; edited_at: string } | { state: "gone" };
type Peek = (ref: string, signal: AbortSignal) => Promise<Peeked>;

interface Answer {
  peeked: Peeked;
  /** When the connector answered, in ms of the injected clock. */
  at: number;
}

const PASSED_ON = new Set<string>(["timeout", "rate-limited", "unreachable", "auth-failed", "token-missing", "invalid"]);
const INVALID = new Set<string>(["answer-too-large", "id-invalid", "ref-invalid"]);

function isFailure(code: string): code is CheckFailure {
  return PASSED_ON.has(code) || /^http-[45]\d\d$/.test(code);
}

/** The code of a connector's error as a failure of the check; anything without a known code is `internal`. */
function failureOf(error: unknown): CheckFailure {
  const code = typeof error === "object" && error !== null && "code" in error ? error.code : null;
  if (typeof code !== "string") return "internal";
  if (INVALID.has(code)) return "invalid";
  return isFailure(code) ? code : "internal";
}

function failed(reason: CheckFailure): CheckResult {
  return { state: "failed", reason };
}

/** Rejects with `timeout` once `signal` aborts, so a connector that ignores the signal cannot hold the answer. */
function aborted(signal: AbortSignal): Promise<never> {
  return new Promise((_resolve, reject) => {
    const abort = (): void => {
      reject(new Error("aborted"));
    };
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
  });
}

/** Notion names a later edit than the stored read; without a stored edit time the runtime reads the page again anyway. */
function newer(upstream: string, stored: string | null | undefined): boolean {
  return stored === null || stored === undefined || Date.parse(upstream) > Date.parse(stored);
}

function connectorIdOf(feeder: string): string | null {
  return feeder.startsWith("connector:") ? feeder.slice("connector:".length) : null;
}

export function passageCheck(deps: PassageCheckDeps): PassageChecker {
  const cache = new Map<string, Answer>();
  /** Times of the checks each connector sent within the last minute. */
  const sent = new Map<string, number[]>();
  /** The last failure code of each connector, so a lasting trouble warns once. */
  const failing = new Map<string, CheckFailure>();
  /**
   * The Notion state each (connector, page) was last queued for. A page the runner reads but refuses (too large,
   * conflict) keeps its old item; without this every search would queue the same full read again (D408).
   */
  const queued = new Map<string, string>();

  function enqueue(owner: Owner, id: string, ref: string, upstream: string): void {
    const key = `${id}\u0000${ref}`;
    if (queued.get(key) === upstream) return;
    addPending(deps.ops, owner, [ref], deps.now());
    queued.set(key, upstream);
  }

  function withinBudget(id: string, t: number): boolean {
    const times = (sent.get(id) ?? []).filter((time) => t - time < MINUTE_MS);
    sent.set(id, times);
    if (times.length >= CHECKS_PER_MINUTE) return false;
    times.push(t);
    return true;
  }

  async function ask(id: string, peek: Peek, ref: string, signal: AbortSignal): Promise<Answer | CheckFailure> {
    const key = `${id}\u0000${ref}`;
    const t = deps.now().getTime();
    const cached = cache.get(key);
    if (cached !== undefined && t - cached.at < CHECK_CACHE_MS) return cached;
    if (signal.aborted) return "timeout";
    if (!withinBudget(id, t)) return "budget";
    const answer = await request(id, peek, ref, signal);
    if (typeof answer !== "string") cache.set(key, answer);
    return answer;
  }

  async function request(id: string, peek: Peek, ref: string, signal: AbortSignal): Promise<Answer | CheckFailure> {
    try {
      const peeked = await Promise.race([peek(ref, signal), aborted(signal)]);
      failing.delete(id);
      return { peeked, at: deps.now().getTime() };
    } catch (error) {
      const code = signal.aborted ? "timeout" : failureOf(error);
      if (code === "internal") deps.log.error("passage-check-error", { connector: id, ...errorFields(error) });
      if (failing.get(id) !== code) deps.log.warn("passage-check-failed", { connector: id, code });
      failing.set(id, code);
      return code;
    }
  }

  async function verdict(id: string, peek: Peek, item: Item, signal: AbortSignal): Promise<CheckResult> {
    const owner: Owner = `connector:${id}`;
    const answer = await ask(id, peek, item.external_id, signal);
    if (typeof answer === "string") return failed(answer);
    if (answer.peeked.state === "gone") {
      enqueue(owner, id, item.external_id, "gone");
      return failed("gone");
    }
    const checkedAt = new Date(answer.at).toISOString();
    const upstream = answer.peeked.edited_at;
    if (settledCurrent(item, upstream)) return { state: "checked", checked_at: checkedAt };
    enqueue(owner, id, item.external_id, upstream);
    if (newer(upstream, item.edited_at)) return { state: "stale", checked_at: checkedAt };
    return { state: "unchecked", reason: "settling" };
  }

  /** `asked` holds the verdict of each (connector, page) of this call, so a page is asked once. */
  async function one(head: CheckHead, signal: AbortSignal, asked: Map<string, Promise<CheckResult>>): Promise<CheckResult> {
    const id = connectorIdOf(head.feeder);
    const entry = id === null ? undefined : deps.connectors.get(id);
    const peek = entry?.connector.peek?.bind(entry.connector);
    if (id === null || entry === undefined || peek === undefined || entry.config.scope !== head.scope) return failed("no-connector");
    const item = itemBySource(deps.ops, `connector:${id}`, head.scope, head.sourceId);
    if (item === undefined) return failed("untracked");
    // A page the runner already found gone is not asked again; the reconciliation notes its return.
    if (item.state === "gone") return failed("gone");
    const key = `${id}\u0000${item.external_id}`;
    const known = asked.get(key);
    if (known !== undefined) return known;
    const pending = verdict(id, peek, item, signal);
    asked.set(key, pending);
    return pending;
  }

  /** Per connector: counts by state and failure code and the duration; never a page id, title or token. */
  function report(heads: readonly CheckHead[], results: readonly CheckResult[], ms: number): void {
    const groups = new Map<string | null, Record<string, number>>();
    heads.forEach((head, i) => {
      const result = results[i];
      if (result === undefined) return;
      const id = connectorIdOf(head.feeder);
      const counts = groups.get(id) ?? {};
      const name = "reason" in result ? `${result.state}:${result.reason}` : result.state;
      counts[name] = (counts[name] ?? 0) + 1;
      groups.set(id, counts);
    });
    for (const [connector, counts] of groups) deps.log.info("passage-check", { connector, ...counts, ms });
  }

  /** A fault of the runtime itself (store, clock): logged by class only, never with a page id or text. */
  function internal(error: unknown): CheckResult {
    deps.log.error("passage-check-error", errorFields(error));
    return failed("internal");
  }

  function prune(t: number): void {
    for (const [key, answer] of cache) if (t - answer.at >= CHECK_CACHE_MS) cache.delete(key);
  }

  return {
    async check(heads, signal) {
      try {
        const started = deps.now().getTime();
        const asked = new Map<string, Promise<CheckResult>>();
        const results = await Promise.all(heads.map((head) => one(head, signal, asked).catch((error: unknown) => internal(error))));
        const ended = deps.now().getTime();
        prune(ended);
        report(heads, results, ended - started);
        return results;
      } catch (error) {
        const result = internal(error);
        return heads.map(() => result);
      }
    },
  };
}
