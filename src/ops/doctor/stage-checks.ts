import type { Finding } from "../schemas.js";
import type { ModelId } from "../../search/semantic/models.js";
import { fail, ok, skip, warn } from "./checks.js";

/**
 * Stage b/c checks of `groundnote doctor` (cli.md §6 "Stage checks"): pure functions over the typed
 * `search.semantic` / `search.reranker` config (docs/search/stages-b-c.md §8), the hashed model
 * files and the month's spending that `GET /ops/status` reports.
 */

/** `search.semantic` with `model_dir` resolved against the data dir. */
export type SemanticStage = { enabled: false } | { enabled: true; model: ModelId; model_dir: string };

export type RerankerStage = { enabled: false } | { enabled: true; provider: "typesafe"; monthly_cap_usd: number; monthly_cap_usd_per_grant: number; monthly_cap_usd_agents: number };

/** A model file under `model_dir` with its SHA-256; `sha256: null` when it is missing. */
export interface ModelFile {
  name: string;
  sha256: string | null;
}

/** `stage-b-model`: the embedding model lies in `model_dir` with the shipped checksums. */
export function checkStageBModel(input: { semantic: SemanticStage; files: readonly ModelFile[] | null; expected: Readonly<Record<string, string>> }): Finding {
  const { semantic } = input;
  if (!semantic.enabled) return skip("stage-b-model", "stage b is disabled");
  const remedy = `run groundnote model fetch --model ${semantic.model} (it downloads into ${semantic.model_dir} and checks every file)`;
  if (input.files === null) return fail("stage-b-model", `no ${semantic.model} files in model_dir ${semantic.model_dir}`, remedy);
  const found = new Map(input.files.map((f) => [f.name, f.sha256]));
  const bad = Object.entries(input.expected).flatMap(([name, sha]) => {
    const actual = found.get(name);
    if (actual === undefined || actual === null) return [`${name} missing`];
    return actual === sha ? [] : [`${name} has another checksum`];
  });
  if (bad.length > 0) return fail("stage-b-model", `${semantic.model}: ${bad.join("; ")}`, remedy);
  return ok("stage-b-model", `${semantic.model} in ${semantic.model_dir} matches its checksums`);
}

/** A configured scope as far as stage c cares. */
export interface RerankerScope {
  name: string;
  providers_allowed: readonly string[];
  reranker: boolean;
}

/**
 * `stage-c-budget`: providers allowed where the reranker is on, neither the instance's nor a grant's monthly cap
 * nearly used up, and the agents' cap (D435) not reached; both lines appear together. An agents' cap of 0 is a note,
 * not a warning. `agentsUsd` is null from a service before D435; the agents' line names only sum and cap, never a grant.
 */
export function checkStageCBudget(input: {
  reranker: RerankerStage;
  scopes: readonly RerankerScope[];
  spentUsd: number | null;
  grantsUsd: readonly { grant_id: string; usd: number }[];
  agentsUsd: number | null;
}): Finding {
  const { reranker } = input;
  if (!reranker.enabled) return skip("stage-c-budget", "stage c is disabled");
  const on = input.scopes.filter((s) => s.reranker);
  const refused = on.filter((s) => !s.providers_allowed.includes(reranker.provider)).map((s) => s.name);
  if (refused.length > 0) {
    return fail("stage-c-budget", `reranker on, but ${reranker.provider} is not in providers_allowed of ${refused.join(", ")}`, `add ${reranker.provider} to providers_allowed or set reranker false for those scopes`);
  }
  if (on.length === 0) return warn("stage-c-budget", "stage c is enabled, but no scope has reranker: true", "set reranker: true on the scopes that should use it, or disable stage c");
  if (input.spentUsd === null) return skip("stage-c-budget", "the service did not answer; spending lives in ops.sqlite");
  const cap = reranker.monthly_cap_usd;
  const used = `${input.spentUsd.toFixed(2)} of ${cap.toFixed(2)} USD this month`;
  if (input.spentUsd >= 0.8 * cap) {
    return warn("stage-c-budget", `${used}; stage c answers budget when the cap is reached; stage a still answers`, "raise search.reranker.monthly_cap_usd or accept stage a only until the month ends");
  }
  const notes = [used];
  const remedies: string[] = [];
  const agentsCap = reranker.monthly_cap_usd_agents;
  // a cap of 0 switches stage c off for agents on purpose: a note, never a warning
  if (agentsCap === 0) notes.push("stage c is off for agent grants (monthly_cap_usd_agents is 0)");
  else if (input.agentsUsd !== null && input.agentsUsd >= agentsCap) {
    notes.push(`agent grants spent ${input.agentsUsd.toFixed(2)} of ${agentsCap.toFixed(2)} USD together; agent searches answer budget until the month ends, persons and services still rerank`);
    remedies.push("raise search.reranker.monthly_cap_usd_agents or reduce the searches of agent grants");
  }
  const grantCap = reranker.monthly_cap_usd_per_grant;
  const near = input.grantsUsd.filter((g) => g.usd >= 0.8 * grantCap).map((g) => `${g.grant_id}: ${g.usd.toFixed(2)} of ${grantCap.toFixed(2)} USD`);
  if (near.length > 0) {
    notes.push(`near the cap per grant: ${near.join(", ")}; such a grant falls back to a+b at the cap`);
    remedies.push("raise search.reranker.monthly_cap_usd_per_grant or accept a+b for that grant until the month ends");
  }
  const message = notes.join("; ");
  return remedies.length === 0 ? ok("stage-c-budget", message) : warn("stage-c-budget", message, remedies.join("; "));
}
