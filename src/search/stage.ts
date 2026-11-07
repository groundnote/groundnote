import type { Db } from "../db/connection.js";
import type { StageState } from "./schemas.js";

/** A rule found by a stage, before filtering and bundling. */
export interface Candidate {
  scope: string;
  ruleId: string;
  seq: number;
  version: number;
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

export type StageOutcome =
  | { state: "ran"; reason: string | null; candidates: Candidate[] }
  | { state: "failed" | "budget"; reason: string };

/** Per request; b embeds the query once in `start`, `run` is per scope. */
export interface StageRequest {
  run(input: { scope: string; db: Db; candidates: readonly Candidate[] }): Promise<StageOutcome>;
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
  /** `grantId`: stage c answers `budget` for a grant over its own cap. */
  readiness(scopes: readonly string[], grantId: string): StageReadiness;
  start(input: { query: StageQuery; grantId: string; deadline: number; signal: AbortSignal }): StageRequest;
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
