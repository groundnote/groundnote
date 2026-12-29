import type { JWTVerifyGetKey } from "jose";
import { Hono, type MiddlewareHandler } from "hono";
import { bodyLimit } from "hono/body-limit";
import { getCookie } from "hono/cookie";
import { agentApplicationEmails, authSettings, readCredential, type AuthSettings } from "../auth/credentials.js";
import type { Channel } from "../auth/identity.js";
import type { MountGuard } from "../backup/directory.js";
import type { BackupLock } from "../backup/lock.js";
import type { RunAnswer } from "../backup/schemas.js";
import type { OpenedProof } from "../auth/delegate-proof.js";
import { identifyCaller, type Caller, type DelegateCaller } from "../auth/scope-check.js";
import type { Env } from "../config/env.js";
import type { Config } from "../config/file.js";
import type { FeederSecrets } from "../config/feeders.js";
import type { OpsStore } from "../db/ops-store.js";
import type { ScopeStore } from "../db/scope-store.js";
import type { FeederCounters } from "../feeders/ops-tables.js";
import type { Logger } from "../log.js";
import type { SearchStages } from "../search/search.js";
import type { MemoryRuntime } from "../memory/runtime.js";
import { BODY_LIMIT } from "./route-context.js";
import { registerIdentityPages } from "../approval/identity.js";
import { registerExpiredPages, RESTORE_PATH } from "../approval/expired.js";
import { registerKnowledge } from "../approval/knowledge/routes.js";
import { CLICKUP_EVENT_PATH, registerClickupEvents } from "./routes/events-clickup.js";
import { googleKeySet, registerGmailEvents } from "./routes/events-gmail.js";
import { registerNotionEvents } from "./routes/events-notion.js";
import { registerExtraction } from "./routes/extraction.js";
import { registerSampleJudge } from "./routes/sample-judge.js";
import { handoffRoutes } from "./routes/handoff.js";
import { knowledgeRoutes } from "./routes/knowledge.js";
import { ASK_DISMISS_PATH, ASKS_PAGE_PATH, registerAskPages } from "../approval/ask-routes.js";
import { DISCARD_ACTION_PATH, DISCARD_READ_PATH, registerDiscardPages } from "../approval/discard-routes.js";
import type { StandingJobs } from "../approval/standing-jobs.js";
import { registerRedactionPages } from "../approval/redaction-routes.js";
import { approvalErrorPage, BULK_DECISION_PATH, BULK_REVOKE_PATH, registerApproval, REDACTIONS_PATH, STRUCTURE_PATH, wantsApprovalHtml } from "../approval/routes.js";
import { delegateAuth, isDelegatePath } from "./delegate-auth.js";
import { ApiError, errorResponse, rateLimited, toErrorResponse, type ErrorContext } from "./errors.js";
import { RateLimiter } from "./rate-limit.js";
import { registerAsks } from "./routes/asks.js";
import { registerDecision } from "./routes/decision.js";
import { registerRetract } from "./routes/retract.js";
import { registerSealedRoutes, SEALED_PATH } from "./routes/sealed.js";
import { isOperationsPath, registerSealedOperations } from "./routes/sealed-operations.js";
import { isReleaseRequestPath, registerSealedReleases, RELEASES_PATH } from "./routes/sealed-releases.js";
import { callerStoreFor, type CallerStore } from "../sealed/caller-store.js";
import { WaitPlaces } from "../sealed/release-requests.js";
import type { SpawnBudget } from "../sealed/channel.js";
import type { verifySshSignature } from "../sealed/ssh-signature.js";
import type { SealDeps } from "../sealed/store.js";
import { registerEntities } from "./routes/entities.js";
import { EVENT_PATH, registerEvents } from "./routes/events.js";
import { registerExport } from "./routes/export.js";
import { registerHealth } from "./routes/health.js";
import { registerLinks } from "./routes/links.js";
import { registerMcp } from "./routes/mcp.js";
import { registerProposals } from "./routes/proposals.js";
import { registerRedactions } from "./routes/redactions.js";
import { registerFeedback } from "./routes/feedback.js";
import { registerProvenance } from "./routes/provenance.js";
import { registerRules } from "./routes/rules.js";
import { registerSearch } from "./routes/search.js";
import { registerSources, SOURCES_PATH } from "./routes/sources.js";
import { registerStatus } from "./routes/status.js";
import { registerStructure } from "./routes/structure.js";
import { registerWellKnown } from "./routes/well-known.js";
import { holdAnswers, LARGE_ANSWER_BYTES, OPEN_ANSWER_BYTES, OPEN_ANSWERS_PER_GRANT, OpenAnswers } from "./open-answers.js";

/** Places for `ssh-keygen` on `POST /v1/sealed`, one per grant (16.14 4e-1b), and the signature check it takes them for. */
export interface SealedDatesGate {
  budget: SpawnBudget;
  verify: typeof verifySshSignature;
}

export interface AppDeps {
  env: Env;
  config: Config;
  ops: OpsStore;
  scopes: ScopeStore;
  log: Logger;
  now: () => Date;
  /** JWKS resolver for Access JWTs; required in cloudflare-access mode, unused in dev-token mode. */
  keys: JWTVerifyGetKey | undefined;
  version: string;
  /** Stages b and c of the running service; `NO_STAGES` when none is built. */
  stages: SearchStages;
  /** The lock shared with the ops listener and the run a redaction starts (docs/redaction.md 5.5, 7.1). */
  backup: { lock: BackupLock; run: () => Promise<RunAnswer>; mountGuard?: MountGuard };
  /** One entry per configured feeder (docs/feeders.md §4). */
  feederSecrets: FeederSecrets;
  /** Rejected events since the start, in memory (docs/feeders.md §16.1). */
  feederCounters: FeederCounters;
  /** The ports of the memory phase, built once per instance (src/memory/runtime.ts). */
  memory: MemoryRuntime;
  /** The standing discard policy's dry runs before an attestation (D480 S6, D498), one per scope, built by `src/main.ts` on the approval rerun (AT2c). */
  standingJobs: StandingJobs;
  /** Google's signing keys for the Gmail push; {@link googleKeySet} unless a test brings its own. */
  gmailKeys?: JWTVerifyGetKey;
  /** `encryptToRecipients` of `src/keys/age.ts`: the composition root hands it to the sealed store, which imports no key (D422). */
  sealEncrypt: SealDeps["encrypt"];
  /** The checked `ssh-keygen` (`resolveSshKeygen`) for signed operations; null without the `sealed` block. */
  sshKeygen: string | null;
  /** The spawn budget and the check of a client's signed days (16.14 4e-1b); tests bring a smaller budget or a counted check. */
  sealedDates?: SealedDatesGate;
  /** Large answers a caller and the instance have open at once (D432); tests bring smaller bounds. */
  openAnswers?: OpenAnswers;
  /** Exports a caller builds or receives at once, one (D432); tests bring their own. */
  openExports?: OpenAnswers;
  /** Exports the instance builds at once, one (D432); tests bring their own. */
  exportBuilds?: OpenAnswers;
  /** The values released to `caller` (16.17 4g-4), shared with the key-holder channel; one of its own unless given. */
  callerStore?: CallerStore;
  /**
   * Takes a step the service runs when it stops, before the public listener and the scope files close: the MCP sessions
   * end there (V3c). Without it (tests) nothing is registered.
   */
  onClose?: (step: () => Promise<void>) => void;
}

export interface AppEnv {
  /** `answerHeld`: the route has held its large answer itself (D432). `csrfPassed`: the CSRF check of a decision passed (D478). */
  Variables: {
    caller: Caller | undefined;
    answerHeld: true | undefined;
    csrfPassed: true | undefined;
    /** A proof whose signature holds, before its body is read, and the address that sent it (`delegateAuth`). */
    proof: { address: string; opened: OpenedProof } | undefined;
    /** The person a proof named: on the two delegate paths only, where `caller` stays unset. */
    delegate: DelegateCaller | undefined;
  };
}

export type App = Hono<AppEnv>;

/** Everything a route needs: the app dependencies plus the derived auth settings. */
export interface RouteDeps extends AppDeps {
  auth: AuthSettings;
  errors: ErrorContext;
  /** Per grant: requests on `/v1`, and decisions, each shared by the channels and the delegate paths. */
  requests: RateLimiter;
  decisions: RateLimiter;
  /** Per grant, shared by `POST /v1/proposals` and MCP `propose_rule`: each proposal is a quote probe, whichever way it comes. */
  proposalProbes: RateLimiter;
  /** Failed quote probes per grant, on both channels: the expensive answer, and one an honest agent seldom gets. */
  quoteRefusals: RateLimiter;
  openAnswers: OpenAnswers;
  openExports: OpenAnswers;
  exportBuilds: OpenAnswers;
  callerStore: CallerStore;
  /** The places of waiting release requests, shared by the release routes and the MCP tools of 5e (16.15). */
  releaseWaits: WaitPlaces;
}

const DECISION_PATH = /^\/v1\/rules\/[^/]+\/decision$/;
/** The export is the whole scope incl. rejected rules: approval channel, persons with `decide` (D71). */
const EXPORT_PATH = /^\/v1\/export\/[^/]+$/;
/** The entry and result pages of Endgültig löschen: they read whole targets, so they count like their routes (docs/redaction.md 5.2). */
const REDACTION_PAGES = /^\/approval\/redact(?:ions\/[^/]+)?$/;

/** The channel of a public path (section 5.1); `undefined` for paths without credentials. */
export function channelOf(path: string): Channel | undefined {
  if (path === "/mcp" || path.startsWith("/mcp/")) return "mcp";
  if (EVENT_PATH.test(path) || CLICKUP_EVENT_PATH.test(path)) return undefined;
  // No cookie, JWT or bearer counts there: `delegateAuth` takes the signed proof alone (section 5.1, `delegate`).
  if (isDelegatePath(path)) return undefined;
  if (DECISION_PATH.test(path) || path === BULK_DECISION_PATH || path === BULK_REVOKE_PATH || EXPORT_PATH.test(path)) return "approval";
  if (STRUCTURE_PATH.test(path) || REDACTIONS_PATH.test(path)) return "approval";
  // The release audit only (16.17 4g-2): a person with `decide` reads it; a release's status below it stays `api`.
  if (path === RELEASES_PATH) return "approval";
  if (path === "/approval/login" || path === "/approval/style.css") return undefined;
  if (path === "/approval" || path.startsWith("/approval/")) return "approval";
  if (path.startsWith("/v1/")) return "api";
  return undefined;
}

function authenticate(deps: RouteDeps): MiddlewareHandler<AppEnv> {
  const identify = { ops: deps.ops, log: deps.log, agentApplicationEmails: agentApplicationEmails(deps.auth), now: deps.now };
  return async (c, next) => {
    const channel = channelOf(c.req.path);
    if (channel !== undefined) {
      const credential = await readCredential(
        { header: (name) => c.req.header(name), cookie: (name) => getCookie(c, name) },
        channel,
        deps.auth,
        deps.now,
      );
      c.set("caller", identifyCaller(credential, channel, identify));
    }
    await next();
  };
}

const HOUR_MS = 3_600_000;

/**
 * Per-grant limits (threat model "Abuse limits", F1): requests on `/v1`, decisions and exports on
 * the approval channel. Runs after authentication, so only callers with an active grant count.
 * `/mcp` limits itself in its route, because its limit depends on the JSON-RPC method (D131).
 */
function limitRates(deps: RouteDeps): MiddlewareHandler<AppEnv> {
  const limits = deps.config.limits;
  const { requests, decisions } = deps;
  const exports = new RateLimiter(limits.exports_per_hour, deps.now, HOUR_MS);
  const limiterOf = (caller: Caller, path: string): RateLimiter | undefined => {
    if (path === "/mcp") return undefined;
    if (caller.channel !== "approval" || path === ASKS_PAGE_PATH || DISCARD_READ_PATH.test(path)) return requests;
    if (DECISION_PATH.test(path) || path === BULK_DECISION_PATH || path === BULK_REVOKE_PATH || path === RESTORE_PATH || STRUCTURE_PATH.test(path) || REDACTIONS_PATH.test(path) || REDACTION_PAGES.test(path) || ASK_DISMISS_PATH.test(path) || DISCARD_ACTION_PATH.test(path)) return decisions;
    return EXPORT_PATH.test(path) ? exports : undefined;
  };
  return async (c, next) => {
    const caller = c.get("caller");
    const limiter = caller === undefined ? undefined : limiterOf(caller, c.req.path);
    if (caller !== undefined && limiter !== undefined) {
      const retryAfter = limiter.take(caller.grant.id);
      if (retryAfter > 0) {
        deps.log.warn("access-denied", { grant: caller.grant.id, channel: caller.channel, code: "rate-limited" });
        throw rateLimited(retryAfter);
      }
    }
    await next();
  };
}

/**
 * The body limit of each path, before any route parses it: a declared `content-length` above it is refused at once, a
 * body without one is counted chunk by chunk and held in memory only.
 */
function limitBodies(): MiddlewareHandler<AppEnv> {
  const tooLarge = (): never => {
    throw new ApiError(413, "payload-too-large");
  };
  const other = bodyLimit({ maxSize: BODY_LIMIT, onError: tooLarge });
  return (c, next) => {
    // The event routes, `POST /v1/sealed`, the operation and release request routes and `POST /v1/sources` read their own limit, after the checks that come first
    // (docs/feeders.md §8.1, §8.2; architecture.md §16.13 3d: right and sealed scope decide the limit before a byte is
    // read; 6.2, D429: the right and a place in the budget before a byte is read).
    const own = EVENT_PATH.test(c.req.path) || CLICKUP_EVENT_PATH.test(c.req.path) || c.req.path === SEALED_PATH || isOperationsPath(c.req.path) || isReleaseRequestPath(c.req.path) || c.req.path === SOURCES_PATH;
    return own ? next() : other(c, next);
  };
}

/** The public app. Credentials are checked before any body is read. */
export function createApp(deps: AppDeps): App {
  const routeDeps: RouteDeps = {
    ...deps,
    auth: authSettings(deps.env, deps.config, deps.keys),
    errors: { publicUrl: deps.config.public_url, log: deps.log },
    requests: new RateLimiter(deps.config.limits.requests_per_minute, deps.now),
    decisions: new RateLimiter(deps.config.limits.decisions_per_minute, deps.now),
    proposalProbes: new RateLimiter(deps.config.limits.grant_requests_per_minute, deps.now),
    quoteRefusals: new RateLimiter(deps.config.limits.requests_per_minute, deps.now),
    openAnswers: deps.openAnswers ?? new OpenAnswers(OPEN_ANSWERS_PER_GRANT, OPEN_ANSWER_BYTES, LARGE_ANSWER_BYTES),
    openExports: deps.openExports ?? new OpenAnswers(1),
    exportBuilds: deps.exportBuilds ?? new OpenAnswers(1, 1),
    callerStore: deps.callerStore ?? callerStoreFor(deps.config.sealed),
    releaseWaits: new WaitPlaces(),
  };
  const app = new Hono<AppEnv>();
  app.use("*", authenticate(routeDeps));
  app.use("*", limitRates(routeDeps));
  const delegate = delegateAuth(routeDeps);
  app.use("*", delegate.openProof);
  app.use("*", limitBodies());
  app.use("*", delegate.identify);
  // After every route: an answer from 1 MiB on needs a place of its caller until it is sent (D432).
  app.use("*", holdAnswers(routeDeps.openAnswers));

  registerHealth(app, routeDeps);
  registerWellKnown(app, routeDeps);
  const { memory } = deps;
  registerSources(app, routeDeps, { listener: memory.listener, attachmentText: memory.attachmentText });
  registerEvents(app, routeDeps);
  registerNotionEvents(app, { config: deps.config, ops: deps.ops, connectors: memory.notionConnectors, env: memory.connectorEnv, now: deps.now, log: deps.log });
  registerGmailEvents(app, { config: deps.config, feederCounters: deps.feederCounters, ops: deps.ops, keys: deps.gmailKeys ?? googleKeySet(), now: deps.now, log: deps.log });
  registerClickupEvents(app, { config: deps.config, secret: (name) => memory.connectorEnv[name], fetch: memory.fetch, handoff: memory.handoff, now: deps.now, log: deps.log });
  registerExtraction(app, { ...routeDeps, extraction: memory.extraction });
  registerSampleJudge(app, routeDeps);
  knowledgeRoutes(memory.knowledge)(app, routeDeps);
  handoffRoutes(memory.handoff, memory.entries)(app, routeDeps);
  registerSearch(app, routeDeps);
  registerFeedback(app, routeDeps);
  registerRules(app, routeDeps);
  registerProvenance(app, routeDeps);
  registerStatus(app, routeDeps, memory.gate);
  registerExport(app, routeDeps);
  registerProposals(app, routeDeps);
  registerEntities(app, routeDeps);
  registerLinks(app, routeDeps);
  registerMcp(app, routeDeps);
  registerDecision(app, routeDeps);
  registerAsks(app, routeDeps);
  registerRetract(app, routeDeps);
  registerSealedRoutes(app, routeDeps);
  registerSealedOperations(app, routeDeps);
  registerSealedReleases(app, routeDeps);
  registerStructure(app, routeDeps);
  registerRedactions(app, routeDeps);
  registerApproval(app, routeDeps);
  registerAskPages(app, routeDeps, memory.gate);
  registerDiscardPages(app, routeDeps, memory.gate);
  registerRedactionPages(app, routeDeps);
  registerIdentityPages(app, routeDeps);
  registerExpiredPages(app, routeDeps);
  registerKnowledge(app, { ...routeDeps, knowledge: memory.knowledge, quality: memory.gate, renderers: memory.renderers });

  app.notFound((c) =>
    wantsApprovalHtml(c) ? approvalErrorPage(c, new ApiError(404, "not-found"), routeDeps) : errorResponse(404, "not-found", {}, routeDeps.errors),
  );
  app.onError((error, c) =>
    wantsApprovalHtml(c) ? approvalErrorPage(c, error, routeDeps) : toErrorResponse(error, routeDeps.errors),
  );
  return app;
}
