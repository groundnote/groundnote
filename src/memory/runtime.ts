import { performance } from "node:perf_hooks";
import { jevAllowed } from "../config/memory/index.js";
import { agentEmailsOf, type Config } from "../config/file.js";
import type { HandoffConnectorConfig, IngestConnectorConfig } from "../config/memory/connectors.js";
import type { IngestConnector, LinkConnector } from "../contracts/connector.js";
import type { RelationVerdict } from "../contracts/extraction.js";
import type { StandingCallDiscard } from "../decision/policy/intake.js";
import type { RefreshStanding } from "../feeders/ingest.js";
import type { EntryProposal, EntryReadPort, HandoffPort, KindRenderers, KnowledgeReadPort, QualityGatePort, QuoteSupportPort, RelationJudgePort, RelationRequest } from "../contracts/ports.js";
import { paperlessClient, withPaperlessText } from "../attachments/paperless.js";
import type { FeederSecrets } from "../config/feeders.js";
import { clickupHandoff } from "../connectors/clickup/handoff.js";
import { ingestRuntime } from "../connectors/runtime/ingest.js";
import { passageCheck } from "../connectors/runtime/check.js";
import type { MemoryRunner, RunnerDeps } from "../connectors/runtime/runner.js";
import type { SourceRequest } from "../domain/source-schemas.js";
import { gmailRunner } from "../feeders/gmail/runner.js";
import { graphDelegatedRunner, type DelegatedLogin } from "../feeders/graph-delegated.js";
import type { TokenVault } from "../feeders/token-vault.js";
import { imapRunner } from "../feeders/imap/runner.js";
import { clickupLink } from "../connectors/clickup/link.js";
import { hubspotLink } from "../connectors/hubspot/link.js";
import { notionConnector } from "../connectors/notion/connector.js";
import type { Db } from "../db/connection.js";
import type { OpsStore } from "../db/ops-store.js";
import type { ScopeStore } from "../db/scope-store.js";
import type { IntakeContext } from "../decision/policy/intake.js";
import { RULESET } from "../decision/policy/ruleset.js";
import { parseRuleRef, ruleRef } from "../domain/ids.js";
import { KindsProposalPort } from "../domain/kinds/proposal-port.js";
import { KindsEntryReadPort } from "../domain/kinds/read-port.js";
import { JevRelationJudge, type JevAsk as RelationAsk, type JevAskFailure } from "../domain/kinds/relation-judge.js";
import { kindRenderers } from "../domain/kinds/render.js";
import { KindsEntryStatePort } from "../domain/kinds/state-port.js";
import { searchSettings } from "../domain/rules.js";
import { ExtractionListener } from "../extraction/listener.js";
import type { PackEntry, PackEntrySource } from "../extraction/pack.js";
import type { ExtractionSettings } from "../extraction/profile.js";
import { ExtractionService } from "../extraction/service.js";
import { QuoteSupportJudge, type SupportAsk } from "../extraction/support.js";
import { HandoffService, type HandoffTarget } from "../handoff/service.js";
import { IdentityService } from "../identity/service.js";
import { KnowledgeService } from "../knowledge/service.js";
import { liveFor } from "../knowledge/live.js";
import type { Logger } from "../log.js";
import { QualityGate } from "../quality/gate.js";
import { StartupError } from "../config/errors.js";
import { BatchRunner, hasOpenBatches } from "../extraction/batch.js";
import { errorClass } from "../extraction/jobs.js";
import { ModelRunner } from "../extraction/runner.js";
import { batchClient as batchClientOf, internalModel } from "./models.js";
import { duplicateCandidates } from "../search/duplicates.js";
import type { JevFailure } from "../search/rerank/jev-client.js";
import type { RerankStage } from "../search/rerank/stage-c.js";
import { searchOutputOf, type SearchOutput } from "../search/search.js";
import { askHeld, RelationSettler } from "../structure/policy/relation.js";
import { releaseLinksAt } from "../structure/policy/adopt.js";
import { intakeProposalLink } from "../structure/policy/intake.js";
import { GraphError, type GraphErrorCode } from "../graph/errors.js";
import type { FileProposalLink, ProposalLinkCause } from "../domain/kinds/proposal-links.js";
import type { ReleaseLinks } from "../domain/release-links.js";
import { applyAnswers } from "../care/care.js";

/**
 * The composition root of the memory phase (docs/memory.md §12, package 7): every port gets its real
 * implementation here, once per instance. Routes, MCP tools, timers and the ops listener all take what
 * they need from this one object, so a port is never built twice with different settings.
 */

/** The grant JEV usage of a background judge is booked on: the policy acts, no caller does. */
export const SUPPORT_GRANT = "service:quote-support";
export const RELATION_GRANT = "service:relation-judge";
/** The grant a proposal of the extractor carries in intake. */
export const EXTRACTION_GRANT = "service:extraction";
/** The grant of a settle: the policy acts. */
export const POLICY_GRANT = "service:policy";
const RELATION_TIMEOUT_MS = 10_000;

/** A fetch for an instance without network: tests and the eval harness, where nothing may leave. */
export const NO_FETCH: typeof globalThis.fetch = () => Promise.reject(new Error("no network here"));

/** The value of an environment variable named by the config (`token_env`, `webhook_secret_env`); undefined when unset. */
export type ConnectorSecret = (name: string) => string | undefined;

export interface MemoryDeps {
  config: Config;
  /** One entry per configured feeder; Paperless gives attachment text, Gmail and IMAP their runners. */
  feederSecrets: FeederSecrets;
  ops: OpsStore;
  scopes: ScopeStore;
  /** Stage c of the service: every JEV question goes through its caps and places. */
  rerank: RerankStage | null;
  secret: ConnectorSecret;
  fetch: typeof globalThis.fetch;
  now: () => Date;
  log: Logger;
  /** Refresh tokens of the `graph-delegated` feeders (docs/m365.md), encrypted to the instance key. */
  tokenVault: TokenVault;
  /**
   * The standing discard policy's writer for intake, settle and source refresh (D480, S4), built by `src/main.ts`, the
   * only importer of `src/decision/standing-discard.ts`; this file knows its type alone.
   */
  discard?: StandingCallDiscard;
}

export interface MemoryRuntime {
  gate: QualityGatePort;
  proposals: KindsProposalPort;
  identity: IdentityService;
  entries: EntryReadPort;
  state: KindsEntryStatePort;
  knowledge: KnowledgeReadPort;
  handoff: HandoffPort;
  extraction: ExtractionService;
  listener: ExtractionListener;
  relations: { judge: RelationJudgePort; settler: RelationSettler };
  renderers: KindRenderers;
  searchOutput: SearchOutput;
  /** Notion ingest connectors by id, for the webhook route and the runner. */
  notionConnectors: ReadonlyMap<string, IngestConnector>;
  /** The variables the config names for connectors (`token_env`, `webhook_secret_env`), read once at start. */
  connectorEnv: Readonly<Record<string, string | undefined>>;
  fetch: typeof globalThis.fetch;
  /** Text of attachments that name a Paperless document (docs/memory.md §12, decision 4). */
  attachmentText: ((request: SourceRequest, caller: { grant: string }) => Promise<SourceRequest>) | undefined;
  /** The runners of package `sources`: Gmail, IMAP and every ingest connector, ticked by `main.ts`. */
  runners: readonly MemoryRunner[];
  /** The device-code sign-in of each `graph-delegated` feeder, by feeder id (`feeders login`). */
  logins: ReadonlyMap<string, DelegatedLogin>;
  extractionSettings: ExtractionSettings;
  /** `jev_uses` of the scope holds `support`: a proposal waits for the judge before the policy decides. */
  supportOn(scope: string): boolean;
  /** The quote-support judge `settle` asks; the approval rejudge asks the same one again (D470). */
  supportJudge: QuoteSupportPort;
  /** `releaseLinksAt` for an adoption without a person (intake, source refresh, settle), D309. */
  release: ReleaseLinks;
  /**
   * The intake context of an agent surface, with the gate, `release` and the standing discard policy's writer; `hold`
   * comes from {@link MemoryRuntime.supportOn}.
   */
  gated<C extends object>(context: C): C & { gate: QualityGatePort; release: ReleaseLinks; discard?: StandingCallDiscard };
  /** The writer and the gate every source refresh takes (D480, S4); absent where no writer was handed in. */
  standing: RefreshStanding | undefined;
  /**
   * After a commit that may have held something: the scope's waiting proposals are settled, its held links
   * judged and settled, and questions whose answer a confirmed link names are closed. One pass per scope at
   * a time; a second kick while one runs waits for it and runs again.
   */
  kick(scope: string): Promise<void>;
  /** {@link MemoryRuntime.kick} for every configured scope, then one pass of every runner; `main.ts` calls it on its timer. */
  tick(): Promise<void>;
}

function supportAsk(rerank: RerankStage | null, log: Logger): SupportAsk {
  return {
    async ask(input) {
      if (rerank === null) return { ok: false, reason: "failed" };
      const metered = await rerank.ask(input.scope, SUPPORT_GRANT, {
        question: input.question,
        criteria: input.criteria,
        state: { source: input.state },
        items: [{ statement: input.item }],
        deadline: input.deadline,
        signal: input.signal,
        stillSendable: input.stillSendable,
      });
      if (metered.state === "stopped") return { ok: false, reason: metered.outcome.state === "budget" ? "budget" : "failed" };
      if (!metered.result.ok) {
        log.warn("quote-support-ask-failed", { scope: input.scope, reason: metered.result.reason });
        return { ok: false, reason: "failed" };
      }
      const [score] = metered.result.scores;
      return score === undefined ? { ok: false, reason: "failed" } : { ok: true, score };
    },
  };
}

function relationFailure(reason: JevFailure): JevAskFailure {
  if (reason === "timeout" || reason === "withdrawn") return reason;
  return "http";
}

/** The relation judge's `ask` names no scope, so it is bound to one per request. */
function relationAsk(rerank: RerankStage | null, scope: string): RelationAsk {
  return {
    async ask(input) {
      if (rerank === null) return { ok: false, reason: "invalid" };
      const metered = await rerank.ask(scope, RELATION_GRANT, {
        question: input.question,
        criteria: { true: input.criteria, false: "The relation does not hold." },
        state: input.state,
        items: input.items.map((type) => ({ link_type: type })),
        deadline: input.deadline,
        signal: input.signal,
        stillSendable: input.stillSendable,
      });
      if (metered.state === "stopped") return { ok: false, reason: metered.outcome.state === "budget" ? "budget" : "network" };
      if (!metered.result.ok) return { ok: false, reason: relationFailure(metered.result.reason) };
      return { ok: true, scores: metered.result.scores };
    },
  };
}

/** `JevRelationJudge` per request, with an `ask` bound to the request's scope and its caps. */
class ScopedRelationJudge implements RelationJudgePort {
  constructor(private readonly deps: { rerank: RerankStage | null; relationOn: (scope: string) => boolean }) {}

  judge(request: RelationRequest): Promise<RelationVerdict> {
    const judge = new JevRelationJudge({ jev: relationAsk(this.deps.rerank, request.scope), relationOn: this.deps.relationOn, now: () => performance.now(), timeoutMs: RELATION_TIMEOUT_MS });
    return judge.judge(request);
  }
}

export function linksOf(config: Config): (scope: string) => ReadonlyMap<string, LinkConnector> {
  const byScope = new Map<string, Map<string, LinkConnector>>();
  for (const connector of config.connectors) {
    if (connector.kind !== "link") continue;
    const links = byScope.get(connector.scope) ?? new Map<string, LinkConnector>();
    links.set(connector.system, connector.system === "hubspot" ? hubspotLink(connector) : clickupLink(connector));
    byScope.set(connector.scope, links);
  }
  return (scope) => byScope.get(scope) ?? new Map();
}

function handoffTargets(config: Config, deps: Pick<MemoryDeps, "secret" | "fetch" | "now">): (scope: string) => HandoffTarget | null {
  const targets = new Map<string, HandoffTarget>();
  for (const connector of config.connectors) {
    if (connector.kind !== "handoff") continue;
    const target: HandoffConnectorConfig = connector;
    const token = deps.secret(target.token_env);
    targets.set(target.scope, {
      id: target.id,
      system: target.system,
      connector: clickupHandoff(target, { fetch: deps.fetch, now: deps.now, ...(token === undefined ? {} : { token }) }, config.zone),
      statusMap: target.status_map,
    });
  }
  return (scope) => targets.get(scope) ?? null;
}

function notionConnectors(config: Config, deps: Pick<MemoryDeps, "secret" | "fetch" | "now">): Map<string, { config: IngestConnectorConfig; connector: IngestConnector }> {
  const connectors = new Map<string, { config: IngestConnectorConfig; connector: IngestConnector }>();
  for (const connector of config.connectors) {
    if (connector.kind !== "ingest") continue;
    const token = deps.secret(connector.token_env);
    const webhookSecret = connector.webhook_secret_env === undefined ? undefined : deps.secret(connector.webhook_secret_env);
    connectors.set(connector.id, {
      config: connector,
      connector: notionConnector(connector, { fetch: deps.fetch, now: deps.now, ...(token === undefined ? {} : { token }) }, { webhookSecret }),
    });
  }
  return connectors;
}

interface PackRow {
  rule_id: string;
  version: number;
  kind: PackEntry["kind"];
  statement: string;
  said_at: string;
}

/** Stage a of the scope for the candidates, the store for the entries citing a source; no search is logged. */
function packEntries(scopes: ScopeStore, config: Config, now: () => Date): PackEntrySource {
  const settings = searchSettings(config);
  const entry = (row: PackRow): PackEntry => ({ ref: ruleRef(row.rule_id, row.version), kind: row.kind, statement: row.statement, said_at: row.said_at });
  return {
    candidates(scope, text, limit) {
      const db = scopes.open(scope);
      const found = duplicateCandidates(db, { statement: text, keywords: [] }, [], settings, now(), limit);
      return Promise.resolve(found.map(({ row }) => entry(row)));
    },
    ofSource(scope, sourceId) {
      const db = scopes.open(scope);
      const rows = db
        .prepare(
          `SELECT c.rule_id, c.version, c.kind, c.statement, c.said_at FROM current_version c
            WHERE c.source_id = ?
              AND (c.status = 'confirmed' OR EXISTS (SELECT 1 FROM open_proposal o WHERE o.rule_id = c.rule_id AND o.version = c.version))
              AND NOT EXISTS (SELECT 1 FROM redaction x WHERE x.target = 'rule/' || c.rule_id)
            ORDER BY c.said_at, c.rule_id`,
        )
        .all(sourceId) as PackRow[];
      return Promise.resolve(rows.map(entry));
    },
  };
}

/** Every variable the connectors name, so routes never read the environment themselves. */
function connectorEnvOf(config: Config, secret: ConnectorSecret): Record<string, string | undefined> {
  const names = config.connectors.flatMap((c) => [..."token_env" in c ? [c.token_env] : [], ..."webhook_secret_env" in c && c.webhook_secret_env !== undefined ? [c.webhook_secret_env] : []]);
  return Object.fromEntries(names.map((name) => [name, secret(name)]));
}

function paperlessText(deps: MemoryDeps): MemoryRuntime["attachmentText"] {
  const feeder = deps.config.feeders.find((f) => f.kind === "paperless");
  const secrets = feeder === undefined ? undefined : deps.feederSecrets.get(feeder.id);
  if (feeder?.kind !== "paperless" || secrets?.kind !== "paperless") return undefined;
  const client = paperlessClient(feeder, secrets, deps.fetch);
  const served = { scopes: new Set(feeder.scopes), grants: new Set(feeder.grants) };
  return (request, caller) =>
    withPaperlessText(request, caller, served, client, (miss) => {
      deps.log.warn("paperless-text-missed", { feeder: feeder.id, scope: request.scope, code: miss });
    });
}

function runnersOf(deps: MemoryDeps, notion: ReadonlyMap<string, { config: IngestConnectorConfig; connector: IngestConnector }>, listener: ExtractionListener, release: ReleaseLinks, standing: RefreshStanding | undefined): { runners: MemoryRunner[]; logins: Map<string, DelegatedLogin> } {
  const runnerDeps: RunnerDeps = { ops: deps.ops.db, scopes: deps.scopes, config: deps.config, fetch: deps.fetch, now: deps.now, log: deps.log, listener, release, ...(standing === undefined ? {} : { standing }) };
  const runners: MemoryRunner[] = [];
  const logins = new Map<string, DelegatedLogin>();
  for (const feeder of deps.config.feeders) {
    const secrets = deps.feederSecrets.get(feeder.id);
    if (feeder.kind === "gmail" && secrets?.kind === "gmail") runners.push(gmailRunner(feeder, secrets, runnerDeps));
    if (feeder.kind === "imap" && secrets?.kind === "imap") runners.push(imapRunner(feeder, secrets, runnerDeps));
    if (feeder.kind === "graph-delegated") {
      const runner = graphDelegatedRunner(feeder, { ...runnerDeps, vault: deps.tokenVault });
      runners.push(runner);
      logins.set(feeder.id, runner.login);
    }
  }
  for (const { config, connector } of notion.values()) runners.push(ingestRuntime(config, connector, runnerDeps));
  return { runners, logins };
}

/** Jobs the internal runner claims per memory tick; one tick runs a minute apart and never overlaps. */
const INTERNAL_JOBS_PER_TICK = 2;

/** What the extractor reads, with the active ruleset; also the scope store's rehash on open needs it (D411). */
export function extractionSettingsOf(config: Config): ExtractionSettings {
  return { memory: config.memory, scopes: config.scopes, zone: config.zone, connectors: config.connectors, graph: config.graph, ruleset: RULESET };
}

/** The refusals of the graph a named link may meet (`checkMemoryEnds`, `endpointExists`, `assertInScope`, `refuseRedacted`). */
const LINK_CAUSES: Readonly<Partial<Record<GraphErrorCode, ProposalLinkCause>>> = {
  "validation-failed": "end-kind",
  "reference-unknown": "end-unknown",
  "not-found": "end-unknown",
  "scope-not-allowed": "scope",
  "scope-mismatch": "scope",
  redacted: "end-redacted",
};

/** `intakeProposalLink` for `KindsProposalPort` (D416): a refusal drops the link alone; any other error is thrown on. */
export function proposalLinks(config: Config, log: Logger): FileProposalLink {
  return (db, link) => {
    const deps = {
      db,
      scope: link.scope,
      allowedScopes: new Set([link.scope]),
      graph: config.graph,
      zone: config.zone,
      publicUrl: config.public_url,
      now: link.now,
      actor: { grantId: link.grantId, channel: "api" as const, canRead: true },
    };
    try {
      intakeProposalLink(deps, { from_ref: link.from_ref, to_ref: link.to_ref, type: link.type, reason: link.reason, evidence: link.evidence }, { approval: config.approval, log });
      return { filed: true };
    } catch (error) {
      const cause = error instanceof GraphError ? LINK_CAUSES[error.code] : undefined;
      if (cause === undefined) throw error;
      return { filed: false, cause };
    }
  };
}

/**
 * A batch still open at the provider needs the batch runner, whatever the switches say: without it the batch would stay
 * with the provider up to 29 days and its jobs `batched` (D415). So a start without the batch key while a scope file
 * holds such a row fails with the reason, instead of running on without the runner.
 */
/** SQLite codes of a file that will not read later either; its first open refuses the scope as before. */
const PERMANENTLY_UNREADABLE: ReadonlySet<string> = new Set(["SQLITE_NOTADB", "SQLITE_CORRUPT"]);

function refuseOpenBatches(config: Config, scopes: MemoryDeps["scopes"], log: Logger): void {
  // `peek`, not `open`: the start must not open and cache every scope file ahead of its first request. A file that cannot
  // be read stops only its scope, which its first open refuses as before; the log names the scope and the code.
  const held = config.scopes
    .map((s) => s.name)
    .filter((scope) => {
      try {
        return scopes.peek(scope, hasOpenBatches) === true;
      } catch (error) {
        const code = error instanceof Error && "code" in error && typeof error.code === "string" ? error.code : errorClass(error);
        log.error("extraction-batch-peek-failed", { scope, code });
        // Only a file broken for good may pass: a busy or locked one reads again later and may hold an open batch.
        if (PERMANENTLY_UNREADABLE.has(code)) return false;
        throw new StartupError("extraction-batch-scope-unreadable", `scope ${scope} could not be read for open Message Batches (${code}); start again once the file is free`);
      }
    });
  if (held.length === 0) return;
  const e = config.memory.extraction;
  throw new StartupError(
    "extraction-batch-key-missing",
    `scope(s) ${held.join(", ")} hold open Message Batches: memory.extraction needs provider anthropic, a model and the key ${e.api_key_env ?? "api_key_env"} names to collect or cancel them`,
  );
}

export function memoryRuntime(deps: MemoryDeps): MemoryRuntime {
  const { config, scopes, now, log } = deps;
  const open = (scope: string): Db => scopes.open(scope);
  const gate = new QualityGate(deps.ops.db);
  const search = searchSettings(config);
  const supportOn = (scope: string): boolean => jevAllowed(config.memory, scope, "support");
  const judge = new QuoteSupportJudge({ memory: config.memory, ask: supportAsk(deps.rerank, log), log, now: () => performance.now() });
  const release: ReleaseLinks = (db, ref, at, quiet) => {
    const scope = parseRuleRef(ref)?.scope;
    if (scope !== undefined) releaseLinksAt(db, { approval: config.approval, scope, now: at, zone: config.zone, log: quiet ?? log }, ref);
  };
  const context = (grantId: string, canRead: boolean): IntakeContext => ({
    channel: "mcp",
    grantId,
    rights: canRead ? ["read", "propose"] : ["propose"],
    now: now(),
    publicUrl: config.public_url,
    search,
    approval: config.approval,
    feeders: config.feeders,
    log,
    release,
    agentEmails: agentEmailsOf(config),
    ...(deps.discard === undefined ? {} : { discard: deps.discard }),
  });
  const proposals = new KindsProposalPort({
    open,
    context: (proposal: EntryProposal) =>
      proposal.origin.by === "agent" ? context(proposal.origin.grant, proposal.origin.can_read) : context(EXTRACTION_GRANT, true),
    settleContext: () => context(POLICY_GRANT, true),
    extractionGrant: EXTRACTION_GRANT,
    judge,
    supportOn,
    gate,
    links: proposalLinks(config, log),
  });
  const identity = new IdentityService({ open, graph: config.graph, identity: config.memory.identity, approval: config.approval, zone: config.zone, publicUrl: config.public_url, now, log });
  const entries = new KindsEntryReadPort({ open, now, kinds: config.memory.kinds, recheckAfterDays: config.recheck_after_days });
  const state = new KindsEntryStatePort({ open, now, lexical: search.lexical });
  const links = linksOf(config);
  const knowledge = new KnowledgeService({ entries, identity, links, scopes: { open }, config, now });
  const handoff = new HandoffService({ scopes: { open }, entries, state, target: handoffTargets(config, { secret: deps.secret, fetch: deps.fetch, now }), now });
  const extractionSettings = extractionSettingsOf(config);
  const extraction = new ExtractionService({ settings: extractionSettings, scopes: { open }, identity, proposals, entries: packEntries(scopes, config, now), log, now });
  const listener = new ExtractionListener(extractionSettings, now);
  const connectorEnv = connectorEnvOf(config, deps.secret);
  const notion = notionConnectors(config, { secret: (name) => connectorEnv[name], fetch: deps.fetch, now });
  const relationDeps = { open, approval: config.approval, zone: config.zone, now, log, isWaiting: (ref: string) => proposals.isWaiting(ref), gate };
  const settler = new RelationSettler(relationDeps);
  const relationJudge = new ScopedRelationJudge({ rerank: deps.rerank, relationOn: (scope) => jevAllowed(config.memory, scope, "relation") });
  // The trust follow-up of new sent sightings (architecture.md §17.5, V7c-2). A failure is logged and the pass goes on: held
  // links and answers do not wait on it, and the mark stays, so the next pass reads the same page again.
  const followSightings = (scope: string): void => {
    try {
      const adopted = proposals.followSentSightings(scope);
      if (adopted.length === 0) return;
      scopes.recordWrite(scope);
      log.info("trust-follow-up", { scope, adopted: adopted.length });
    } catch (error) {
      log.error("trust-follow-up-failed", { scope, name: error instanceof Error ? error.name : typeof error });
    }
  };
  const passes = new Map<string, Promise<void>>();
  const pass = async (scope: string): Promise<void> => {
    if (!scopes.exists(scope)) return;
    await proposals.settleWaiting(scope);
    followSightings(scope);
    await askHeld(scope, relationDeps, relationJudge, settler);
    await applyAnswers(open(scope), scope, state);
  };
  const kick = (scope: string): Promise<void> => {
    const previous = passes.get(scope) ?? Promise.resolve();
    const next = previous.then(() => pass(scope)).catch((error: unknown) => {
      log.error("memory-pass-failed", { scope, name: error instanceof Error ? error.name : typeof error });
    });
    passes.set(scope, next);
    return next;
  };
  const standing: RefreshStanding | undefined = deps.discard === undefined ? undefined : { discard: deps.discard, gate };
  const { runners, logins } = runnersOf(deps, notion, listener, release, standing);
  const model = internalModel({ config, secret: deps.secret, claudeCommand: undefined, fetch: deps.fetch });
  // D355: only `runner: internal` with key and price runs in the service; the subscription runner stays outside.
  const internal = model === null ? null : new ModelRunner({ jobs: extraction, model, scopes: config.scopes.map((s) => s.name), name: "internal", log });
  // D415: the batch runner runs in the service for backfill and re-extraction, also beside the subscription runner.
  const batchClient = batchClientOf({ config, secret: deps.secret, claudeCommand: undefined, fetch: deps.fetch });
  if (batchClient === null) refuseOpenBatches(config, scopes, log);
  const batch = batchClient === null ? null : new BatchRunner({ service: extraction, client: batchClient, scopes, settings: extractionSettings, log, now });
  const tick = async (): Promise<void> => {
    for (const scope of config.scopes.map((s) => s.name)) await kick(scope);
    if (internal !== null) {
      await internal.tick(INTERNAL_JOBS_PER_TICK).catch((error: unknown) => {
        log.error("memory-runner-failed", { owner: "extraction-internal", name: error instanceof Error ? error.name : typeof error });
      });
    }
    if (batch !== null) {
      await batch.tick().catch((error: unknown) => {
        log.error("memory-runner-failed", { owner: "extraction-batch", name: error instanceof Error ? error.name : typeof error });
      });
    }
    for (const runner of runners) {
      await runner.tick().catch((error: unknown) => {
        log.error("memory-runner-failed", { owner: runner.owner, name: error instanceof Error ? error.name : typeof error });
      });
    }
  };
  return {
    gate,
    proposals,
    identity,
    entries,
    state,
    knowledge,
    handoff,
    extraction,
    listener,
    relations: { judge: relationJudge, settler },
    renderers: kindRenderers(),
    searchOutput: searchOutputOf(
      config,
      (scope, refs) => liveFor({ identity, links }, scope, refs),
      // the connector instances of runner and webhook: the check shares their client and rate budget per token
      { limit: config.search.passage_check.heads, timeoutMs: config.search.passage_check.timeout_ms, ...passageCheck({ connectors: notion, ops: deps.ops.db, now, log }) },
    ),
    notionConnectors: new Map([...notion].map(([id, entry]) => [id, entry.connector])),
    connectorEnv,
    fetch: deps.fetch,
    attachmentText: paperlessText(deps),
    runners,
    logins,
    kick,
    tick,
    extractionSettings,
    supportOn,
    supportJudge: judge,
    gated: <C extends object>(intake: C): C & { gate: QualityGatePort; release: ReleaseLinks; discard?: StandingCallDiscard } => ({
      ...intake,
      gate,
      release,
      ...(deps.discard === undefined ? {} : { discard: deps.discard }),
    }),
    release,
    standing,
  };
}
