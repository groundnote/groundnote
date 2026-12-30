import { checkAccess, logAccess } from "../../auth/scope-check.js";
import { ScopeName } from "../../config/file.js";
import { ClaimRequest, ClaimResponse, JobId, ResultRequest, type ExtractionError, type ResultResponse } from "../../contracts/extraction.js";
import type { ExtractionService } from "../../extraction/service.js";
import { scopeOfJob } from "../../extraction/service.js";
import { callerOf } from "../route-context.js";
import type { App, RouteDeps } from "../app.js";
import { ApiError, readJson, validationFailed } from "../errors.js";

/**
 * The external runner's two routes (docs/memory.md §2), right `extract` on the api channel. A claim
 * holds source text and server-rendered prompts; a result is checked like one from the internal runner.
 * The integration registers them and gives `/v1/extraction/jobs/:id/result` the larger body limit of
 * `/v1/sources`, since one result carries up to 200 windows.
 */

const STATUS: Readonly<Record<ExtractionError, 404 | 409 | 422>> = {
  "job-not-found": 404,
  "lease-expired": 409,
  "lease-mismatch": 409,
  "windows-incomplete": 422,
};

const MESSAGE: Readonly<Record<ExtractionError, string>> = {
  "job-not-found": "no such job in this scope",
  "lease-expired": "the lease ran out or the job is no longer claimed; claim again",
  "lease-mismatch": "the lease does not belong to this claim",
  "windows-incomplete": "deliver exactly one output per window of the claim",
};

/**
 * The answer without `relations_dropped` (D501): an external runner is updated on its own and reads the answer strictly,
 * so a new key would fail its run after the server had booked the delivery. The count stands in the job and in the log.
 */
function forRunner(response: ResultResponse): ResultResponse {
  if (response.outcome.state !== "done") return response;
  const outcome = { ...response.outcome };
  delete outcome.relations_dropped;
  return { ...response, outcome };
}

export interface ExtractionRouteDeps extends RouteDeps {
  extraction: ExtractionService;
}

export function registerExtraction(app: App, deps: ExtractionRouteDeps): void {
  app.post("/v1/extraction/jobs/claim", async (c) => {
    const caller = callerOf(c);
    const parsed = ClaimRequest.safeParse(await readJson(c));
    if (!parsed.success) throw validationFailed(parsed.error);
    const scopes = [...new Set(parsed.data.scopes)];
    const access = checkAccess(caller, { operation: "claim_extraction", scopes, crossScope: scopes.length > 1 }, deps);
    const jobs = await deps.extraction.claim({ ...parsed.data, scopes: access.scopes });
    logAccess(access.dbs.values(), {
      caller,
      operation: "claim_extraction",
      outcome: 200,
      crossScope: scopes.length > 1,
      refs: jobs.map((job) => `extraction/${job.job}`),
      at: deps.now(),
    });
    return c.json(ClaimResponse.parse({ jobs }), 200);
  });

  app.post("/v1/extraction/jobs/:id/result", async (c) => {
    const caller = callerOf(c);
    const id = JobId.safeParse(c.req.param("id"));
    const scope = id.success ? ScopeName.safeParse(scopeOfJob(id.data)) : undefined;
    if (!id.success || scope?.success !== true) throw new ApiError(400, "validation-failed", { message: "invalid job id" });
    const parsed = ResultRequest.safeParse(await readJson(c));
    if (!parsed.success) throw validationFailed(parsed.error);
    const access = checkAccess(caller, { operation: "deliver_extraction", scopes: [scope.data], crossScope: false }, deps);
    const answer = await deps.extraction.deliver(id.data, parsed.data);
    logAccess(access.dbs.values(), {
      caller,
      operation: "deliver_extraction",
      outcome: answer.ok ? 200 : STATUS[answer.error],
      crossScope: false,
      refs: [`extraction/${id.data}`],
      at: deps.now(),
    });
    if (!answer.ok) throw new ApiError(STATUS[answer.error], answer.error, { message: MESSAGE[answer.error] });
    deps.scopes.recordWrite(scope.data);
    return c.json(forRunner(answer.response), 200);
  });
}
