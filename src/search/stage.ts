import type { Db } from "../db/connection.js";
import type { GrantKind } from "../db/ops-store.js";
import type { StageState } from "./schemas.js";

/** A rule found by a stage, before filtering and bundling. */
export interface Candidate {
  scope: string;
  ruleId: string;
  seq: number;
  version: number;
  score: number;
}

/** A passage of a Notion page found by a stage (D404); `seq` is the passage row of this answer, never shown. */
export interface PassageCandidate {
  scope: string;
  sourceId: string;
  version: number;
  passageNo: number;
  seq: number;
  score: number;
}

export interface StageQuery {
  /** `request.text`; stages b and c need it. */
  text: string | undefined;
  terms: readonly string[];
  variants: Readonly<Record<string, readonly string[]>>;
  includeProposals: boolean;
  /** Nobody asked: the search serves a message, so stage c holds it to `threshold_proactive`. */
  proactive: boolean;
}

/** `passages` only from a stage that was given passages: c scores them with the rules, in the same call. */
export type StageOutcome =
  | { state: "ran"; reason: string | null; candidates: Candidate[]; passages?: PassageCandidate[] }
  | { state: "failed" | "budget"; reason: string };

/** Stage b over the passages of one scope: the neighbours by cosine, or why it did not run there. */
export type PassageOutcome = { state: "ran"; reason: string | null; passages: PassageCandidate[] } | { state: "failed"; reason: string };

export interface StageInput {
  scope: string;
  db: Db;
  candidates: readonly Candidate[];
  /** Passage heads that go with the rules (D405); absent or empty: the stage sees rules only. */
  passages?: readonly PassageCandidate[];
}

/** Per request; b embeds the query once in `start`, `run` is per scope. */
export interface StageRequest {
  run(input: StageInput): Promise<StageOutcome>;
  /** Stage b only: the same query vector against the passage vectors of a scope (D403). */
  passages?(input: { scope: string; db: Db }): Promise<PassageOutcome>;
}

/** Stages b (semantic) and c (reranker) of section 7.8 (docs/search/stages-b-c.md §4). */
/**
 * What `GET /v1/status` reports for a stage over the caller's scopes: `on` (it would run for at
 * least one of them), `off` (disabled, or no scope may use it), `loading` / `failed` (stage b's
 * model), `budget` (stage c's monthly cap, or the grant's, reached).
 */
export type StageReadiness = "on" | "off" | "loading" | "failed" | "budget";

export interface SearchStage {
  name: "b" | "c";
  /** Non-null: the stage does not run for this scope (off, not-allowed, failed before start). */
  availability(scope: string): StageState | null;
  /** `grantId`: stage c answers `budget` for a grant over its own cap; `kind`: and for an agent over the agents' cap (D435). */
  readiness(scopes: readonly string[], grantId: string, kind: GrantKind): StageReadiness;
  start(input: { query: StageQuery; grantId: string; kind: GrantKind; deadline: number; signal: AbortSignal }): StageRequest;
}

/**
 * Log fields of an error a stage could not handle: its class and, for SQLite, its code
 * (`SQLITE_BUSY`). Never the message, which may quote the query or a rule.
 */
export function errorFields(error: unknown): { name: string; code: string | null } {
  const name = error instanceof Error ? error.name : typeof error;
  const code = error instanceof Error && "code" in error && typeof error.code === "string" && /^[A-Z_]{1,40}$/.test(error.code) ? error.code : null;
  return { name, code };
}

export const STAGE_OFF: StageState = Object.freeze({
  state: "off",
  duration_ms: null,
  reason: "disabled in config",
});
