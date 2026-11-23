import { jevAllowed, type MemoryConfig } from "../config/memory/index.js";
import type { QuoteSupportVerdict } from "../contracts/extraction.js";
import type { QuoteSupportPort, QuoteSupportRequest } from "../contracts/ports.js";
import type { Logger } from "../log.js";
import { estimatedInputTokens, JEV_MODELS, jevAskBody, type JevModel } from "../search/rerank/jev-client.js";

/**
 * Quote support (docs/memory.md, "Quote support"; Bewertung Maßnahme 3): does the window carry the
 * statement? `ProposalPort.settle` of package 1 asks for every proposal and acts only through
 * `quoteSupportEffect`, which can hold a proposal back and never adopt one. This judge only decides what
 * leaves the server and maps a score to a verdict; the HTTP call is the JEV client of package `output`
 * (`ask`, wired by the integration), because only that module may call the provider (AT6).
 */

/** The fixed question; changing it is a re-measure, as for the relevance question of stage c. */
export const SUPPORT_QUESTION = {
  question: "Does the quoted source text, read in its context, state everything the statement says, so that the statement can be proven by this quote in its context?",
  criteria: {
    true: "Every claim of the statement (who, what, when, how much, which condition) is said in the quoted text or follows from the marked context around it (speaker, sender, date, the thing referred to), possibly in other words or another language.",
    false: "The statement adds, changes or generalises something neither the quoted text nor its context says, or the quoted text is about something else.",
  },
} as const;

/** At or above: `supported`. Below `PARTIAL_FROM`: `unsupported`. Between: `partial`, which holds a proposal like `unsupported`. */
export const SUPPORTED_FROM = 0.7;
export const PARTIAL_FROM = 0.4;
/** Characters of the window sent; the stored window around a quote is far shorter in practice. */
export const MAX_WINDOW_CHARS = 4000;
/** The judge answers within this, or the proposal waits for a retry of package 1. */
export const SUPPORT_TIMEOUT_MS = 10_000;

export type AskFailure = "budget" | "failed";

/** The narrow part of the JEV client this judge needs: one question over one state and one item. */
export interface SupportAsk {
  ask(input: {
    scope: string;
    question: string;
    criteria: { true: string; false: string };
    state: string;
    item: string;
    deadline: number;
    signal: AbortSignal;
    /** Asked right before every request; false sends nothing more (D471). */
    stillSendable: () => boolean;
  }): Promise<{ ok: true; score: number } | { ok: false; reason: AskFailure }>;
}

export interface QuoteSupportDeps {
  memory: MemoryConfig;
  ask: SupportAsk;
  log: Logger;
  /** Monotonic ms, the clock of `deadline`. */
  now: () => number;
}

function clip(text: string): string {
  const chars = Array.from(text);
  return chars.length <= MAX_WINDOW_CHARS ? text : chars.slice(0, MAX_WINDOW_CHARS).join("");
}

/**
 * What one ask of this judge over `window` and `statement` costs at most, without a retry: the input tokens stage c books
 * for its body (`estimatedInputTokens`) at the model's price; the answer is free. The rejudge's dry run and its answer
 * name it (D470).
 */
export function supportAskCost(model: JevModel, window: string, statement: string): { tokens: number; nanoUsd: number } {
  const tokens = estimatedInputTokens(jevAskBody(model, { ...SUPPORT_QUESTION, state: { source: clip(window) }, items: [{ statement }] }));
  return { tokens, nanoUsd: tokens * JEV_MODELS[model].nanoUsdPerInputToken };
}

/** The confidence is how far the score is from the next boundary, scaled to the width of its band. */
export function verdictOf(score: number): QuoteSupportVerdict {
  const s = Math.min(1, Math.max(0, score));
  if (s >= SUPPORTED_FROM) return { support: "supported", confidence: round((s - SUPPORTED_FROM) / (1 - SUPPORTED_FROM)) };
  if (s >= PARTIAL_FROM) return { support: "partial", confidence: round(1 - Math.abs(s - (SUPPORTED_FROM + PARTIAL_FROM) / 2) / ((SUPPORTED_FROM - PARTIAL_FROM) / 2)) };
  return { support: "unsupported", confidence: round((PARTIAL_FROM - s) / PARTIAL_FROM) };
}

function round(x: number): number {
  return Math.round(Math.min(1, Math.max(0, x)) * 1000) / 1000;
}

export class QuoteSupportJudge implements QuoteSupportPort {
  constructor(private readonly deps: QuoteSupportDeps) {}

  async judge(request: QuoteSupportRequest): Promise<QuoteSupportVerdict> {
    // First: attachment text goes to a person whether the use is on or off (D414).
    if (request.from === "attachment") return { support: "not-judged", reason: "attachment" };
    if (!jevAllowed(this.deps.memory, request.scope, "support")) return { support: "not-judged", reason: "off" };
    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort();
    }, SUPPORT_TIMEOUT_MS);
    try {
      const answer = await this.deps.ask.ask({
        scope: request.scope,
        question: SUPPORT_QUESTION.question,
        criteria: SUPPORT_QUESTION.criteria,
        state: clip(request.window),
        item: request.statement,
        deadline: this.deps.now() + SUPPORT_TIMEOUT_MS,
        signal: controller.signal,
        stillSendable: request.stillSendable,
      });
      if (!answer.ok) return { support: "not-judged", reason: answer.reason };
      if (!Number.isFinite(answer.score)) return { support: "not-judged", reason: "failed" };
      return verdictOf(answer.score);
    } catch (error) {
      // The error may carry request details; its class is all the log keeps.
      this.deps.log.warn("quote-support-failed", { scope: request.scope, error: error instanceof Error ? error.name : "unknown" });
      return { support: "not-judged", reason: "failed" };
    } finally {
      clearTimeout(timer);
    }
  }
}
