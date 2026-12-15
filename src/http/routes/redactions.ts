import type { ServerResponse } from "node:http";
import type { Context } from "hono";
import { csrfPasses } from "../../auth/csrf.js";
import { checkAccess, logAccess, type Caller } from "../../auth/scope-check.js";
import type { Db } from "../../db/connection.js";
import { ScopeLockedError } from "../../db/scope-store.js";
import { RedactionCategory, ScopeName } from "../../domain/schemas.js";
import { searchSettings } from "../../domain/rules.js";
import { todayIn } from "../../domain/time.js";
import { z } from "zod";
import {
  checkPreview,
  oldBackupsAfterCommit,
  previewRedaction,
  redact,
  RedactionRefused,
  requiredMissing,
  stampUnchanged,
  scrubOtherScopes,
  startFollowUpBackup,
  type PreviewPage,
} from "../../redaction/redact.js";
import { removeWorkLeftovers, workLeftovers } from "../../redaction/purge.js";
import { RedactionRequest, RedactionTarget, type RedactionResult } from "../../redaction/schemas.js";
import { callerOf } from "../route-context.js";
import type { App, AppEnv, RouteDeps } from "../app.js";
import { ApiError, readForm, readJson, validationFailed } from "../errors.js";
import { liftIdleTimeout } from "../idle-timeout.js";

export const PreviewQuery = z.object({ scope: ScopeName, target: RedactionTarget }).strict();

const CSRF_FIELD = "csrf";

function refused(error: unknown): unknown {
  if (!(error instanceof RedactionRefused)) return error;
  switch (error.code) {
    case "invalid-target":
      return new ApiError(400, "validation-failed", { message: "the ref does not belong to this scope" });
    case "not-found":
      return new ApiError(404, "not-found");
    case "already-redacted":
      return new ApiError(409, "already-redacted");
    case "required-missing":
      return new ApiError(400, "validation-failed", { message: "targets must hold every link that copies the quote of the rule" });
  }
}

/** The preview as both routes answer it: one `search_log` row `preview_redaction`, refused targets included. */
export function previewFor(deps: RouteDeps, caller: Caller, db: Db, query: { scope: string; target: string }): PreviewPage {
  const at = deps.now();
  try {
    const page = previewRedaction(
      { ops: deps.ops, backup: deps.config.backup, secret: deps.auth.sessionSecret, now: deps.now, retentionDays: deps.config.backup.retention_days, today: todayIn(deps.config.zone, at) },
      db,
      { ...query, identity: caller.credential.identity },
    );
    logAccess([db], { caller, operation: "preview_redaction", outcome: 200, crossScope: false, refs: [query.target], at });
    return page;
  } catch (error) {
    const mapped = refused(error);
    if (mapped instanceof ApiError) logAccess([db], { caller, operation: "preview_redaction", outcome: mapped.status, crossScope: false, refs: [], at });
    throw mapped;
  }
}

function text(name: string, value: unknown): string {
  if (typeof value !== "string") throw new ApiError(400, "validation-failed", { message: `${name} must not be a file` });
  return value;
}

/** Form fields → the JSON shape of `RedactionRequest`; a checkbox that is sent is `true`. */
function formToRequest(fields: Readonly<Record<string, unknown>>): { body: Record<string, unknown>; csrf: string | undefined } {
  const body: Record<string, unknown> = {};
  let csrf: string | undefined;
  for (const [name, value] of Object.entries(fields)) {
    if (name === CSRF_FIELD) csrf = text(name, value);
    else if (name === "targets") body.targets = (Array.isArray(value) ? value : [value]).map((v) => text(name, v));
    else if (name === "rotate_key") body.rotate_key = true;
    else body[name] = text(name, value);
  }
  return { body, csrf };
}

async function readRedactionBody(c: Context<AppEnv>): Promise<{ body: unknown; csrf: string | undefined; form: boolean }> {
  const type = (c.req.header("content-type") ?? "").split(";")[0]?.trim().toLowerCase();
  if (type === "application/json") return { body: await readJson(c), csrf: c.req.header(CSRF_FIELD), form: false };
  if (type === "application/x-www-form-urlencoded" || type === "multipart/form-data") {
    const { body, csrf } = formToRequest(await readForm(c, { all: true }));
    return { body, csrf: csrf ?? c.req.header(CSRF_FIELD), form: true };
  }
  throw new ApiError(400, "validation-failed", { message: "body must be JSON or a form" });
}

/** Step 2 of docs/redaction.md 5.5: the category is named apart from every other field. */
function parseRequest(body: unknown): RedactionRequest {
  const category = typeof body === "object" && body !== null && "category" in body ? body.category : undefined;
  if (!RedactionCategory.safeParse(category).success) throw new ApiError(400, "category-unknown");
  const parsed = RedactionRequest.safeParse(body);
  if (!parsed.success) throw validationFailed(parsed.error);
  return parsed.data;
}

/** A response queued behind a pipelined request, or one nobody reads, has no end of its own; the backup lock must not wait for it. */
const ANSWER_LEFT_LIMIT_MS = 30_000;

/**
 * Settles when the response has closed, at the latest after `ANSWER_LEFT_LIMIT_MS`; through `app.request`, which has no
 * socket, after this turn. The node server hands its response over in `env`, and the clearing of other scopes must not show
 * in the time of this answer (docs/redaction.md 4.4). A client that left before this line took the only `close` with it.
 */
function answerLeft(env: unknown): Promise<void> {
  const outgoing = (env as { outgoing?: ServerResponse } | undefined)?.outgoing;
  return new Promise((resolve) => {
    if (outgoing === undefined || outgoing.closed || outgoing.destroyed || outgoing.writableFinished) {
      setImmediate(resolve);
      return;
    }
    const left = (): void => {
      clearTimeout(limit);
      outgoing.off("close", left);
      resolve();
    };
    const limit = setTimeout(left, ANSWER_LEFT_LIMIT_MS);
    outgoing.once("close", left);
  });
}


/**
 * `POST /v1/redactions`, the check order of docs/redaction.md 5.5. The lock of run, probe and verify is
 * held from step 6 on and passes to the follow-up in step 12, so no copy overlaps a redaction.
 */
export function registerRedactions(app: App, deps: RouteDeps): void {
  app.get("/v1/redactions/preview", (c) => {
    const caller = callerOf(c);
    const query = PreviewQuery.safeParse(c.req.query());
    if (!query.success) throw validationFailed(query.error);
    const access = checkAccess(caller, { operation: "preview_redaction", scopes: [query.data.scope], crossScope: false }, deps);
    const db = access.dbs.get(query.data.scope);
    if (db === undefined) throw new Error("checked scope has no handle");
    return c.json(previewFor(deps, caller, db, query.data).preview, 200);
  });

  app.post("/v1/redactions", async (c) => {
    const caller = callerOf(c);
    const { body, csrf, form } = await readRedactionBody(c);
    const csrfOk = csrfPasses({
      origin: c.req.header("origin"),
      secFetchSite: c.req.header("sec-fetch-site"),
      token: csrf,
      publicUrl: deps.config.public_url,
      secret: deps.auth.sessionSecret,
      identity: caller.credential.identity,
    });
    if (!csrfOk) {
      deps.log.warn("access-denied", { grant: caller.grant.id, channel: caller.channel, code: "csrf-failed" });
      throw new ApiError(403, "csrf-failed");
    }
    const request = parseRequest(body);

    const token = checkPreview(deps.auth.sessionSecret, request.preview, caller.credential.identity, deps.now());
    if (!token.ok) throw new ApiError(409, token.code);
    const { payload } = token;
    if (request.confirm !== payload.primary) throw new ApiError(400, "confirmation-mismatch");
    const allowed = new Set([payload.primary, ...payload.offered]);
    if (!request.targets.includes(payload.primary) || !request.targets.every((target) => allowed.has(target))) {
      throw new ApiError(400, "validation-failed", { message: "targets must hold the primary and only what the preview offered" });
    }

    const access = checkAccess(caller, { operation: "redact", scopes: [payload.scope], crossScope: false }, deps);
    const db = access.dbs.get(payload.scope);
    if (db === undefined) throw new Error("checked scope has no handle");

    const release = deps.backup.lock.tryAcquire("redact");
    if (release === null) throw new ApiError(409, "backup-running");
    let outcome;
    // The transaction and the purge's `VACUUM` run without traffic and wait between compaction attempts (D430).
    const armIdleTimeout = liftIdleTimeout(c.env);
    try {
      if (!stampUnchanged(db, payload)) throw new ApiError(409, "preview-outdated");
      if (requiredMissing(db, payload.primary, request.targets).length > 0) {
        throw new ApiError(400, "validation-failed", { message: "targets must hold every link that copies the quote of the rule" });
      }
      // Stopped before too, so a run's copy is mostly gone when the purge looks for leftovers; again below for a run started meanwhile.
      void deps.standingJobs.forgetAll();
      outcome = await redact(
        { ops: deps.ops, scopes: deps.scopes, lexical: searchSettings(deps.config).lexical, backup: deps.config.backup, log: deps.log, now: deps.now, ...(deps.backup.mountGuard === undefined ? {} : { mountGuard: deps.backup.mountGuard }) },
        {
          scope: payload.scope,
          targets: request.targets,
          category: request.category,
          rotateKey: request.rotate_key,
          decidedBy: caller.grant.id,
          decidedByIdentity: caller.credential.identity,
          channel: caller.channel,
          audit: (scopeDb, tombstones) => {
            const refs = tombstones.flatMap((tombstone) => [tombstone.id, tombstone.target]);
            logAccess([scopeDb], { caller, operation: "redact", outcome: 200, crossScope: false, refs, at: deps.now() });
          },
        },
      );
    } catch (error) {
      release();
      // The scope transaction failed: the journal is ahead of the file, and the answer is the one every later request gets.
      if (deps.scopes.lockReason(payload.scope) === "redaction-replay-failed") throw new ScopeLockedError(payload.scope, "redaction-replay-failed");
      throw refused(error);
    } finally {
      armIdleTimeout();
    }

    const settled = outcome;
    // A standing dry run's copy of a scope file may still hold what was erased (D499): every run stops before its next
    // step and removes its copy. Not awaited, so the answer tells nothing of other scopes; a copy still there holds this
    // scope's purge at `pending` (`workLeftovers`) only where removing it failed, the follow-up below removes it at once.
    void deps.standingJobs.forgetAll();
    const backup = startFollowUpBackup(
      {
        lock: deps.backup.lock,
        release,
        run: deps.backup.run,
        backup: deps.config.backup,
        log: deps.log,
        // A run started on another scope before its scrub copied the lines the scrub clears (security review S1 of D499):
        // after the scrub every run stops, and under the backup lock still held here every copy left goes.
        scrub: async () => {
          scrubOtherScopes({ ops: deps.ops, scopes: deps.scopes, backup: deps.config.backup, log: deps.log }, payload.scope, settled.foreign);
          await deps.standingJobs.forgetAll();
          const stuck = removeWorkLeftovers(deps.scopes.dataDir);
          for (const code of stuck) deps.log.error("work-leftover-remove-failed", { code });
          // Fail closed: a copy that could not go holds this redaction's purge, and the retry removes it under the lock.
          if (stuck.length > 0 || workLeftovers(deps.scopes.dataDir).length > 0) deps.ops.setPurgeState(settled.tombstones.map((tombstone) => tombstone.id), "pending");
        },
        answered: answerLeft(c.env),
      },
      payload.scope,
    );
    const first = outcome.tombstones[0];
    if (first === undefined) throw new Error("a redaction wrote no tombstone");
    if (form) {
      c.header("Cache-Control", "no-store");
      return c.redirect(`/approval/redactions/${encodeURIComponent(first.id)}?backup=${backup}`, 303);
    }
    const today = todayIn(deps.config.zone, deps.now());
    const result: RedactionResult = {
      tombstones: outcome.tombstones,
      removed: outcome.removed,
      purge: outcome.purge,
      old_backups: oldBackupsAfterCommit({ ops: deps.ops, log: deps.log }, payload.scope, deps.config.backup.retention_days, today),
      rotation: request.rotate_key ? "requested" : "not-requested",
      backup,
    };
    return c.json(result, 200);
  });
}
