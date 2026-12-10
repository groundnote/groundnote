/**
 * Every HTTP request the CLI can make (architecture §2, AT6): the api channel with the caller's own
 * credential, `GET /health` without any credential, the two approval-channel reads `GET /v1/export/:scope` and
 * `GET /v1/sealed/releases` (the release audit, 16.17 4g-2), and the ops socket. No route here decides, reviews,
 * archives or opens an approval page; the architecture test reads this table.
 */
export interface CliRoute {
  readonly method: "GET" | "POST";
  readonly path: string;
  readonly channel: "public" | "api" | "approval" | "ops";
}

export const CLI_ROUTES = {
  search: { method: "POST", path: "/v1/search", channel: "api" },
  rule: { method: "GET", path: "/v1/rules/:id", channel: "api" },
  provenance: { method: "GET", path: "/v1/provenance/:id", channel: "api" },
  proposalsList: { method: "GET", path: "/v1/proposals", channel: "api" },
  propose: { method: "POST", path: "/v1/proposals", channel: "api" },
  ruleRetract: { method: "POST", path: "/v1/rules/:id/retract", channel: "api" },
  entityResolve: { method: "GET", path: "/v1/entities/resolve", channel: "api" },
  entityList: { method: "GET", path: "/v1/entities", channel: "api" },
  entityTree: { method: "GET", path: "/v1/entities/:id/tree", channel: "api" },
  entityPath: { method: "GET", path: "/v1/entities/:id/path", channel: "api" },
  entityCreate: { method: "POST", path: "/v1/entities", channel: "api" },
  entityMove: { method: "POST", path: "/v1/entities/:id/move", channel: "api" },
  linkList: { method: "GET", path: "/v1/links", channel: "api" },
  linkPropose: { method: "POST", path: "/v1/links", channel: "api" },
  sourceAdd: { method: "POST", path: "/v1/sources", channel: "api" },
  sourceGet: { method: "GET", path: "/v1/sources/:id", channel: "api" },
  status: { method: "GET", path: "/v1/status", channel: "api" },
  sealedNext: { method: "GET", path: "/v1/sealed/:scope/next", channel: "api" },
  sealedCreate: { method: "POST", path: "/v1/sealed", channel: "api" },
  sealedDates: { method: "GET", path: "/v1/sealed/dates", channel: "api" },
  sealedOperationDraft: { method: "POST", path: "/v1/sealed/operations", channel: "api" },
  sealedOperation: { method: "GET", path: "/v1/sealed/operations/:op", channel: "api" },
  sealedOperationSign: { method: "POST", path: "/v1/sealed/operations/:op/signature", channel: "api" },
  sealedOperationRevoke: { method: "POST", path: "/v1/sealed/operations/:op/revoke", channel: "api" },
  sealedRelease: { method: "POST", path: "/v1/sealed/:scope/:sid/releases", channel: "api" },
  sealedReleaseStatus: { method: "GET", path: "/v1/sealed/releases/:rid", channel: "api" },
  health: { method: "GET", path: "/health", channel: "public" },
  export: { method: "GET", path: "/v1/export/:scope", channel: "approval" },
  sealedReleaseAudit: { method: "GET", path: "/v1/sealed/releases", channel: "approval" },
  scopeCreate: { method: "POST", path: "/ops/scopes", channel: "ops" },
  grantsList: { method: "GET", path: "/ops/grants", channel: "ops" },
  grantsAdd: { method: "POST", path: "/ops/grants", channel: "ops" },
  grantsDisable: { method: "POST", path: "/ops/grants/:id/disable", channel: "ops" },
  ruleAttest: { method: "POST", path: "/ops/rules/:scope/:id/attest", channel: "ops" },
  trustWeekly: { method: "GET", path: "/ops/trust/weekly", channel: "ops" },
  trustRerun: { method: "POST", path: "/ops/trust/:scope/rerun", channel: "ops" },
  approvalRerun: { method: "POST", path: "/ops/approval/:scope/rerun", channel: "ops" },
  approvalRejudge: { method: "POST", path: "/ops/approval/:scope/rejudge", channel: "ops" },
  approvalBrakeRelease: { method: "POST", path: "/ops/approval/:scope/brake/release", channel: "ops" },
  sampleJudgeStatus: { method: "GET", path: "/ops/approval/:scope/sample/judge", channel: "ops" },
  discardDraft: { method: "POST", path: "/ops/approval/:scope/discard-policies", channel: "ops" },
  discardList: { method: "GET", path: "/ops/approval/:scope/discard-policies", channel: "ops" },
  discardPreview: { method: "GET", path: "/ops/approval/:scope/discard-policies/:id", channel: "ops" },
  discardAttest: { method: "POST", path: "/ops/approval/:scope/discard-policies/:id/attest", channel: "ops" },
  discardRevoke: { method: "POST", path: "/ops/approval/:scope/discard-policies/:id/revoke", channel: "ops" },
  discardWithdraw: { method: "POST", path: "/ops/approval/:scope/discard-policies/:id/withdraw", channel: "ops" },
  discardApply: { method: "POST", path: "/ops/approval/:scope/discard-policies/apply", channel: "ops" },
  standingList: { method: "GET", path: "/ops/approval/:scope/standing-discard", channel: "ops" },
  standingAttest: { method: "POST", path: "/ops/approval/:scope/standing-discard/attest", channel: "ops" },
  standingRevoke: { method: "POST", path: "/ops/approval/:scope/standing-discard/:id/revoke", channel: "ops" },
  standingSample: { method: "POST", path: "/ops/approval/:scope/standing-discard/sample", channel: "ops" },
  backupVerify: { method: "POST", path: "/ops/backup/verify", channel: "ops" },
  backupRun: { method: "POST", path: "/ops/backup/run", channel: "ops" },
  backupProbe: { method: "POST", path: "/ops/backup/probe", channel: "ops" },
  backupReseeded: { method: "POST", path: "/ops/backup/reseeded", channel: "ops" },
  opsStatus: { method: "GET", path: "/ops/status", channel: "ops" },
  vectorIndexRebuild: { method: "POST", path: "/ops/vector-index/:scope/rebuild", channel: "ops" },
  vectorIndexStatus: { method: "GET", path: "/ops/vector-index", channel: "ops" },
  keysRegister: { method: "POST", path: "/ops/keys", channel: "ops" },
  keysList: { method: "GET", path: "/ops/keys", channel: "ops" },
  keysDiscard: { method: "POST", path: "/ops/keys/discard", channel: "ops" },
  feedersStatus: { method: "GET", path: "/ops/feeders", channel: "ops" },
  feederLogin: { method: "POST", path: "/ops/feeders/:id/login", channel: "ops" },
  feederLoginPoll: { method: "POST", path: "/ops/feeders/:id/login/:login", channel: "ops" },
  sourceRefresh: { method: "POST", path: "/ops/sources/:scope/:id/refresh", channel: "ops" },
  extractionStatus: { method: "GET", path: "/ops/extraction/:scope", channel: "ops" },
  extractionBackfill: { method: "POST", path: "/ops/extraction/:scope/backfill", channel: "ops" },
  evalRun: { method: "POST", path: "/ops/eval/run", channel: "ops" },
  evalStatus: { method: "GET", path: "/ops/eval/status", channel: "ops" },
  evalUse: { method: "POST", path: "/ops/eval/nutzen", channel: "ops" },
  evalCheck: { method: "POST", path: "/ops/eval/check", channel: "ops" },
  notionVerification: { method: "GET", path: "/ops/notion/verification", channel: "ops" },
  sealedChain: { method: "GET", path: "/ops/sealed/:scope/chain", channel: "ops" },
  sealedChainDraft: { method: "POST", path: "/ops/sealed/:scope/chain/draft", channel: "ops" },
  sealedChainSubmit: { method: "POST", path: "/ops/sealed/:scope/chain", channel: "ops" },
  sealedVerification: { method: "GET", path: "/ops/sealed/:scope/verification", channel: "ops" },
  sealedManifestDraft: { method: "POST", path: "/ops/sealed/manifest/draft", channel: "ops" },
  sealedManifest: { method: "GET", path: "/ops/sealed/manifest", channel: "ops" },
  sealedManifestSubmit: { method: "POST", path: "/ops/sealed/manifest", channel: "ops" },
  keyholderList: { method: "GET", path: "/ops/keyholders", channel: "ops" },
  keyholderEnrollStart: { method: "POST", path: "/ops/keyholders/enroll", channel: "ops" },
  keyholderEnrollFinish: { method: "POST", path: "/ops/keyholders/enroll/finish", channel: "ops" },
  keyholderDisable: { method: "POST", path: "/ops/keyholders/:id/disable", channel: "ops" },
} as const satisfies Record<string, CliRoute>;

export type RouteName = keyof typeof CLI_ROUTES;

export interface RouteRequest {
  params?: Readonly<Record<string, string>>;
  query?: Readonly<Record<string, string | undefined>>;
}

/** Path and query of a route; every `:param` must be given and is percent-encoded. */
export function routeTarget(name: RouteName, request: RouteRequest = {}): string {
  const path = CLI_ROUTES[name].path.replace(/:([a-z]+)/g, (_, key: string) => {
    const value = request.params?.[key];
    if (value === undefined) throw new Error(`route ${name} needs :${key}`);
    return encodeURIComponent(value);
  });
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(request.query ?? {})) if (value !== undefined) query.set(key, value);
  const search = query.toString();
  return search === "" ? path : `${path}?${search}`;
}
