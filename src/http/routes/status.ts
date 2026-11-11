import { lstatSync } from "node:fs";
import { join, resolve } from "node:path";
import { authorizeScopes, logAccess } from "../../auth/scope-check.js";
import { scopeStatuses } from "../../domain/rules.js";
import type { GrantKind } from "../../db/ops-store.js";
import { checkBackupAge, checkRestoreProbe, type BackupItem } from "../../ops/doctor/service-checks.js";
import type { CheckId, FindingStatus } from "../../ops/schemas.js";
import type { QualityGatePort } from "../../contracts/ports.js";
import { qualityOf } from "../../quality/status.js";
import type { StageReadiness } from "../../search/stage.js";
import { callerOf, type App, type RouteDeps } from "../app.js";

/**
 * The stages as a search of this grant would meet them now (section 7.8): b `loading` until its
 * model is loaded, c `budget` once the monthly cap, the agents' (for an agent) or the grant's is reached. States only, no amount or path.
 */
function stages(deps: RouteDeps, scopes: readonly string[], grant: { id: string; kind: GrantKind }): { a: "on"; b: StageReadiness; c: StageReadiness } {
  return { a: "on", b: deps.stages.b?.readiness(scopes, grant.id, grant.kind) ?? "off", c: deps.stages.c?.readiness(scopes, grant.id, grant.kind) ?? "off" };
}

function mtimeMs(path: string): number | null {
  try {
    return lstatSync(path).mtimeMs;
  } catch {
    return null;
  }
}

/**
 * `checks` of `/v1/status` (D99): doctor's pure `backup-age` and `restore-probe` over the grant's
 * created scopes only (the copy of `ops.sqlite` is the ops side's, seen by doctor), reduced to id and
 * status, so no path, no other scope and no message leaves the service.
 */
function statusChecks(deps: RouteDeps, scopes: readonly string[]): { id: CheckId; status: FindingStatus }[] {
  const now = deps.now();
  const { backup, doctor } = deps.config;
  const directory = backup.kind === "copy" ? resolve(backup.directory) : null;
  const copy = (file: string): number | null => (directory === null ? null : mtimeMs(join(directory, file)));
  const created = scopes.filter((scope) => deps.scopes.exists(scope)).map((scope) => ({ scope, state: deps.ops.getBackupState(scope) }));
  const items: BackupItem[] = created.map(({ scope, state }) => ({
    name: scope,
    recordedAt: state?.lastBackupAt ?? null,
    copyMtimeMs: copy(join("scopes", `${scope}.sqlite.age`)),
  }));
  const age = checkBackupAge({ host: true, now, kind: backup.kind, maxHours: doctor.max_backup_age_hours, items });
  const probe = checkRestoreProbe({
    host: true,
    now,
    maxHours: doctor.max_probe_age_hours,
    scopes: created.map(({ scope, state }) => {
      const proven = deps.ops.provenKey(scope)?.keyId;
      return { scope, probedAt: state?.probedAt ?? null, probeOk: state?.probeOk ?? null, provenKeyDiscarded: proven !== undefined && deps.ops.discardedKeyIds(scope).has(proven) };
    }),
  });
  return [age, probe].map((f) => ({ id: f.id, status: f.status }));
}

/**
 * `GET /v1/status`: every scope of the grant; a locked scope is reported, not a 503. With the quality
 * gate wired, `quality` names per scope what is red and what it holds (docs/memory.md §10, step 1).
 */
export function registerStatus(app: App, deps: RouteDeps, quality?: QualityGatePort): void {
  app.get("/v1/status", (c) => {
    const caller = callerOf(c);
    const scopes = authorizeScopes(caller, { operation: "status", scopes: "grant", crossScope: false }, deps.log);
    const result = scopeStatuses(deps, scopes);
    logAccess(result.opened, {
      caller,
      operation: "status",
      outcome: 200,
      crossScope: scopes.length > 1,
      refs: [],
      at: deps.now(),
    });
    const checks = statusChecks(deps, scopes);
    const body = { instance: deps.config.instance, version: deps.version, scopes: result.scopes, stages: stages(deps, scopes, caller.grant), checks };
    return c.json(quality === undefined ? body : { ...body, quality: qualityOf(quality, scopes) }, 200);
  });
}
