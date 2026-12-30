import type { DelegatedLogin } from "../feeders/graph-delegated.js";
import { createHash } from "node:crypto";
import type { Snapshot } from "../backup/snapshot.js";
import type { Config } from "../config/file.js";
import { EXTRACTION_GRANT, rulesetProfileHash, type ExtractionModel } from "../contracts/extraction.js";
import type { Db } from "../db/connection.js";
import { openConnection } from "../db/connection.js";
import type { ScopeStore } from "../db/scope-store.js";
import { searchSettings } from "../domain/rules.js";
import { ENTRY_KINDS } from "../config/memory/kinds.js";
import { KindsEntryReadPort } from "../domain/kinds/read-port.js";
import { extractionBackfill, extractionStatus } from "../extraction/ops.js";
import { profileOf, type ExtractionSettings } from "../extraction/profile.js";
import { ModelExtractionProbe } from "../extraction/runner.js";
import { IdentityService } from "../identity/service.js";
import { KnowledgeService } from "../knowledge/service.js";
import type { Logger } from "../log.js";
import type { MemoryOps } from "../ops/app.js";
import type { EvalRunAnswer, EvalStatusAnswer, EvalUseAnswer } from "../ops/cli-eval.js";
import { evalUse } from "../quality/nutzen/server.js";
import { scopeFacts } from "../quality/facts.js";
import { QualityGate } from "../quality/gate.js";
import { runNight, type NightDeps, type OpenedSuites } from "../quality/night.js";
import type { SearchProbe } from "../quality/suites.js";
import { search, searchOutputOf, type SearchStages } from "../search/search.js";
import { linksOf } from "./runtime.js";
import type { MemoryRunner } from "../connectors/runtime/runner.js";
import { connectorOwner } from "../connectors/runtime/ingest.js";
import { VERIFICATION_STREAM } from "../http/routes/events-notion.js";

/** The search the nightly run measures: the instance's stages, on the copy, as an agent or the proactive channel meets it. */
const QUALITY_GRANT = "service:quality";
const TOP = 5;

export class ProbeUnavailable extends Error {
  constructor() {
    super("no extraction model is configured for the nightly probe");
    this.name = "ProbeUnavailable";
  }
}

export interface MemoryOpsDeps {
  config: Config;
  ops: Db;
  scopes: ScopeStore;
  stages: SearchStages;
  extraction: ExtractionSettings;
  /** `GROUNDNOTE_EVAL_DIR`; without it `eval run` is refused, never pointed at a default. */
  evalDir: string | undefined;
  dataDir: string;
  snapshot: Snapshot;
  /** The model the configured runner uses (`probeModel`); null ends every scope `incomplete`. */
  probe: ExtractionModel | null;
  runners: readonly MemoryRunner[];
  /** The device-code sign-ins of the `graph-delegated` feeders, by feeder id. */
  logins: ReadonlyMap<string, DelegatedLogin>;
  /** The connector variables read at start (`MemoryRuntime.connectorEnv`): a set webhook secret ends the verification. */
  connectorEnv: Readonly<Record<string, string | undefined>>;
  now: () => Date;
  log: Logger;
}

/**
 * D347: the profile a run measures is extractor, prompt, model and ruleset plus the search settings. A change of
 * either is a new fingerprint, and goes live only with a green run of it. The ruleset left `profile_hash` (D411),
 * so the fingerprint takes the formula with it, and stored green runs keep their value.
 */
export function qualityFingerprint(extraction: ExtractionSettings, config: Config): string | null {
  const measured = profileOf(extraction);
  if (measured === null) return null;
  const profile = rulesetProfileHash(measured, extraction.ruleset);
  return createHash("sha256").update(JSON.stringify({ profile, search: searchSettings(config) })).digest("hex");
}

function searchProbe(deps: MemoryOpsDeps, copy: Db): SearchProbe {
  return {
    async search(scope, text, mode) {
      const answer = await search(
        { scopes: { open: () => copy }, settings: searchSettings(deps.config), stages: deps.stages, now: deps.now, log: deps.log, output: searchOutputOf(deps.config) },
        { grantId: QUALITY_GRANT, kind: "service", channel: mode === "proactive" ? "proactive" : "mcp" },
        // entries only: the gate measures what extraction and review keep, not the passages of pages (D404)
        { scopes: [scope], text, limit: TOP, cross_scope: false, as_of: null, include_proposals: false, kinds: [...ENTRY_KINDS] },
      );
      return answer.bundles.map((b) => b.head.ref);
    },
  };
}

/** The real packages over one copy; the copy's handle is the only one, so `close` frees it before the copy goes. */
function openSuites(deps: MemoryOpsDeps, copyPath: string): OpenedSuites {
  if (deps.probe === null) throw new ProbeUnavailable();
  const copy = openConnection(copyPath, { mustExist: true });
  const { config, now } = deps;
  const open = (): Db => copy;
  const identity = new IdentityService({ open, graph: config.graph, identity: config.memory.identity, approval: config.approval, zone: config.zone, publicUrl: config.public_url, now, log: deps.log });
  const entries = new KindsEntryReadPort({ open, now, kinds: config.memory.kinds, recheckAfterDays: config.recheck_after_days });
  const knowledge = new KnowledgeService({ entries, identity, links: linksOf(config), scopes: { open }, config, now });
  return {
    probe: new ModelExtractionProbe(deps.probe, config.memory.extraction.max_tokens_per_job, config.graph.relation_kinds),
    identity,
    knowledge,
    entries,
    search: searchProbe(deps, copy),
    facts: scopeFacts(copy, EXTRACTION_GRANT),
    close: () => {
      copy.close();
    },
  };
}

export function memoryOps(deps: MemoryOpsDeps): MemoryOps {
  const notion = deps.config.connectors.filter((c) => c.kind === "ingest");
  const signed = (c: (typeof notion)[number]): boolean => c.webhook_secret_env !== undefined && (deps.connectorEnv[c.webhook_secret_env] ?? "") !== "";
  const forgetToken = (id: string): void => {
    deps.ops.prepare("DELETE FROM memory_cursor WHERE owner = ? AND stream = ?").run(connectorOwner(id), VERIFICATION_STREAM);
  };
  for (const connector of notion.filter(signed)) forgetToken(connector.id);
  const gate = new QualityGate(deps.ops);
  const configured = deps.config.scopes.map((s) => s.name);
  const fingerprint = (): string | null => qualityFingerprint(deps.extraction, deps.config);
  const nightDeps = (evalDir: string): NightDeps => {
    return {
      gate,
      now: deps.now,
      zone: deps.config.zone,
      evalDir,
      workDir: deps.dataDir,
      snapshot: deps.snapshot,
      scopeFile: (scope) => deps.scopes.path(scope),
      scopes: configured.filter((scope) => deps.scopes.exists(scope)),
      open: (_scope, copy) => Promise.resolve(openSuites(deps, copy)),
      fingerprint,
    };
  };
  return {
    extractionStatus: (scope) => extractionStatus(deps.scopes.open(scope), scope, deps.extraction, deps.now()),
    extractionBackfill: (scope, requeue) => extractionBackfill(deps.scopes.open(scope), scope, deps.extraction, deps.now(), requeue),
    async evalRun(scope): Promise<EvalRunAnswer | null> {
      if (deps.evalDir === undefined) return null;
      const reports = await runNight(nightDeps(deps.evalDir), scope);
      return { scopes: reports.map((r) => ({ scope: r.scope, outcome: r.outcome, error: r.error, cause: r.cause, cases: r.cases, metrics: r.metrics.map((m) => ({ metric: m.metric, status: m.status, numerator: m.numerator, denominator: m.denominator })) })) };
    },
    async evalUse(scope): Promise<EvalUseAnswer | null> {
      if (deps.evalDir === undefined) return null;
      const scopes = configured.filter((s) => deps.scopes.exists(s));
      const reports = await evalUse({ config: deps.config, evalDir: deps.evalDir, dataDir: deps.dataDir, snapshot: deps.snapshot, scopeFile: (s) => deps.scopes.path(s), scopes, b: deps.stages.b, now: deps.now, log: deps.log }, scope);
      return { scopes: reports };
    },
    evalStatus(): EvalStatusAnswer {
      return {
        fingerprint: fingerprint(),
        scopes: configured.map((scope) => {
          const last = gate.lastRun(scope);
          return {
            scope,
            red: [...gate.red(scope)],
            adoption_paused: gate.adoptionPaused(scope),
            proactive_paused: gate.proactivePaused(scope),
            last: last === null ? null : { outcome: last.outcome, finished_at: last.finishedAt },
          };
        }),
      };
    },
    evalCheck: (scope, fp) => ({ green: gate.greenFor(scope, fp) }),
    login: (feederId) => deps.logins.get(feederId),
    runners: () => deps.runners.map((runner) => runner.status()),
    notionVerification: () => ({
      connectors: notion.flatMap((connector) => {
        // The token is the signing secret: once the operator set it, it is neither kept nor shown.
        if (signed(connector)) {
          forgetToken(connector.id);
          return [];
        }
        const row = deps.ops
          .prepare<[string, string], { value: string; updated_at: string }>("SELECT value, updated_at FROM memory_cursor WHERE owner = ? AND stream = ?")
          .get(connectorOwner(connector.id), VERIFICATION_STREAM);
        return row === undefined ? [] : [{ connector: connector.id, token: row.value, received_at: row.updated_at }];
      }),
    }),
  };
}
