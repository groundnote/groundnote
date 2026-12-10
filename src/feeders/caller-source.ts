import { checkAccess, logAccess, type Caller } from "../auth/scope-check.js";
import { agentEmailsOf, type Config } from "../config/file.js";
import type { SourceVersionListener } from "../contracts/ports.js";
import type { ScopeStore } from "../db/scope-store.js";
import { storeAndRefresh } from "../decision/policy/source-refresh.js";
import type { RefreshStanding } from "./ingest.js";
import type { ReleaseLinks } from "../domain/release-links.js";
import { searchSettings } from "../domain/rules.js";
import { checkSourceContent, checkSourceShape, type SourceCheck, type SourceLimits, type SourceRequest, type SourceStored } from "../domain/source-schemas.js";
import type { Logger } from "../log.js";
import { notifyStored } from "./ingest.js";

/**
 * A source a grant sends itself, through `POST /v1/sources` or the MCP tool `source_store`: one path for both surfaces,
 * without Hono, so the MCP closure never reaches src/http/** (architecture.md §9, AT1).
 */

export interface CallerSourceDeps {
  config: Config;
  scopes: ScopeStore;
  log: Logger;
  now: () => Date;
  /** Package `extraction`'s: every new version stored here gets its job in the same transaction (docs/memory.md §2). */
  listener: SourceVersionListener | undefined;
  /** Text of attachments named by a document store (`withPaperlessText`), filled before the store. */
  attachmentText: ((request: SourceRequest, caller: { grant: string }) => Promise<SourceRequest>) | undefined;
  /** What an adoption of a source refresh releases (D309). */
  release: ReleaseLinks | undefined;
  /** The standing discard policy's writer and the gate for a source refresh (D480, S4), brought by the memory runtime. */
  standing?: RefreshStanding;
}

export interface CallerSourceOptions {
  /** `new_version=refuse` of the route: a request may only add a source or repeat one (docs/feeders.md §16.3). */
  refuseNewVersion: boolean;
  /**
   * A check of the surface on the checked scope, after the access check and before the document store is asked; it
   * throws to refuse. `source_store` refuses a scope without `accept_mcp_sources` here.
   */
  admit?: (scope: string) => void;
}

export type CallerSourceResult =
  | { ok: true; stored: SourceStored; extractionQueued: boolean }
  | Exclude<SourceCheck, { ok: true }>
  | { ok: false; code: "source-conflict" };

/** The request with the store's text where it still fits the limits; otherwise as sent, never refused for it. The rule on content comes after. */
async function withAttachmentText(request: SourceRequest, grant: string, deps: CallerSourceDeps, limits: SourceLimits): Promise<SourceRequest> {
  if (deps.attachmentText === undefined) return request;
  const enriched = checkSourceShape(await deps.attachmentText(request, { grant }), limits);
  return enriched.ok ? enriched.request : request;
}

/**
 * Its shape, the scope check, the surface's own check, the attachment text, its content, then one transaction that
 * stores, notifies the extractor and logs the access. Refusals of the access check throw `AccessError`; every other
 * refusal is a closed code, and none of them wrote anything.
 */
export async function storeCallerSource(deps: CallerSourceDeps, caller: Caller, body: unknown, options: CallerSourceOptions): Promise<CallerSourceResult> {
  const shaped = checkSourceShape(body, deps.config.limits);
  if (!shaped.ok) return shaped;
  const access = checkAccess(caller, { operation: "store_source", scopes: [shaped.request.scope], crossScope: false }, deps);
  options.admit?.(shaped.request.scope);
  // After the access check: a caller without the right never makes Groundnote ask the document store.
  // Readable text is judged after it: an attachment's text may come from the store only.
  const checked = checkSourceContent(await withAttachmentText(shaped.request, caller.grant.id, deps, deps.config.limits));
  if (!checked.ok) return checked;
  const request = checked.request;
  const db = access.dbs.get(request.scope);
  if (db === undefined) throw new Error("checked scope has no handle");
  const at = deps.now();
  const { outcome, queued } = db.transaction(() => {
    const stored = storeAndRefresh(db, request, {
      feeder: caller.grant.id,
      now: at,
      search: searchSettings(deps.config),
      approval: deps.config.approval,
      log: deps.log,
      refuseNewVersion: options.refuseNewVersion,
      release: deps.release,
      agentEmails: agentEmailsOf(deps.config),
      feeders: deps.config.feeders,
      ...deps.standing,
    });
    const notified = notifyStored(deps.listener, db, { scope: request.scope, result: stored, extract: true });
    logAccess([db], {
      caller,
      operation: "store_source",
      outcome: stored.ok ? (stored.stored.created ? 201 : 200) : 409,
      crossScope: false,
      refs: [`source/${request.source.id}`],
      at,
    });
    return { outcome: stored, queued: notified };
  })();
  if (!outcome.ok) {
    deps.log.warn("source-conflict", { grant: caller.grant.id, scope: request.scope, reason: outcome.conflict });
    return { ok: false, code: "source-conflict" };
  }
  if (outcome.foreignCopy) deps.log.info("source-foreign-copy", { grant: caller.grant.id, scope: request.scope });
  if (outcome.refresh?.wroteVersions === true || outcome.passages) deps.scopes.recordWrite(request.scope);
  return { ok: true, stored: outcome.stored, extractionQueued: queued };
}
