import { checkAccess, logAccess } from "../../auth/scope-check.js";
import { ScopeName } from "../../domain/schemas.js";
import { buildExport, exportArchive } from "../../export/export.js";
import { encryptBuffer } from "../../keys/age.js";
import { callerOf } from "../route-context.js";
import type { App, RouteDeps } from "../app.js";
import { ApiError, validationFailed } from "../errors.js";
import { liftIdleTimeout } from "../idle-timeout.js";
import { answersRefused, untilSent } from "../open-answers.js";

/** A build of up to `max_plain_bytes`; a minute is what a small scope needs. */
export const EXPORT_RETRY_S = 60;

/** Another export of this instance is being built (D432). */
function exportRunning(): ApiError {
  return new ApiError(
    503,
    "export-running",
    { message: `Another export is running. Try again in ${String(EXPORT_RETRY_S)} s.`, retry_after_s: EXPORT_RETRY_S },
    { "retry-after": String(EXPORT_RETRY_S) },
  );
}

/** `<scope>-export-20261105T120000Z.tar.gz.age` */
export function exportFileName(scope: string, at: Date): string {
  return `${scope}-export-${at.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "")}.tar.gz.age`;
}

export function registerExport(app: App, deps: RouteDeps): void {
  app.get("/v1/export/:scope", async (c) => {
    const caller = callerOf(c);
    const scope = ScopeName.safeParse(c.req.param("scope"));
    if (!scope.success) throw validationFailed(scope.error);
    const access = checkAccess(caller, { operation: "export", scopes: [scope.data], crossScope: false }, deps);
    const db = access.dbs.get(scope.data);
    if (db === undefined) throw new Error("checked scope has no handle");
    // To the scope's current key only (decision 2): an export to a reader's own key could never be shredded.
    const key = deps.ops.currentKey(scope.data);
    if (deps.env.keyDir === undefined || key === undefined) throw new ApiError(409, "key-missing");
    // One export per caller from before its build until its archive is sent or its connection is closed, and one build
    // per instance: a build holds up to `max_plain_bytes` and the archive. The send counts in `openAnswers` with the
    // archive's bytes, held here before the access row, since its size is known only once it is built (D432).
    const own = deps.openExports.take(caller.grant.id);
    if (typeof own === "string") throw answersRefused(own);
    const build = deps.exportBuilds.take(caller.grant.id);
    if (typeof build === "string") {
      own();
      throw exportRunning();
    }
    const at = deps.now();
    // Building, gzipping and encrypting up to `max_plain_bytes` runs without traffic before the first byte (D430).
    const armIdleTimeout = liftIdleTimeout(c.env);
    let result;
    let archive;
    try {
      result = buildExport(db, { zone: deps.config.zone, now: at });
      const plain = exportArchive(result);
      if (plain.length > deps.config.backup.max_plain_bytes) throw new ApiError(409, "backup-too-large");
      archive = await encryptBuffer(plain, key.recipient);
    } catch (error) {
      own();
      throw error;
    } finally {
      build();
      armIdleTimeout();
    }
    untilSent(c.env, own);
    const refusal = deps.openAnswers.hold(caller.grant.id, archive.length, c.env);
    if (refusal !== undefined) throw answersRefused(refusal);
    c.set("answerHeld", true);
    logAccess([db], { caller, operation: "export", outcome: 200, crossScope: false, refs: [], at });
    deps.log.info("export", {
      grant: caller.grant.id,
      channel: caller.channel,
      scope: scope.data,
      rules: result.manifest.counts.rule ?? 0,
      rows: Object.values(result.manifest.counts).reduce((a, b) => a + b, 0),
      bytes: archive.length,
    });
    return c.body(new Uint8Array(archive), 200, {
      "content-type": "application/octet-stream",
      "content-disposition": `attachment; filename="${exportFileName(scope.data, at)}"`,
      "cache-control": "no-store",
    });
  });
}
