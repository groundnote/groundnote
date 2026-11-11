import type { Finding } from "../schemas.js";
import { fail, NO_HOST, ok, skip, warn } from "./checks.js";

/**
 * The pure checks of `groundnote doctor` that read the running service and the API (cli.md §6).
 * `checkBackupAge` and `checkRestoreProbe` also serve `GET /v1/status` (D99), which reports only
 * their status.
 */

/** The outcome of `GET /ops/status`; `not-sent` when the socket or the token kept doctor from asking. */
export type OpsAnswer =
  | { kind: "not-sent" }
  | { kind: "untrusted"; message: string }
  | { kind: "unreachable"; message: string }
  | { kind: "rejected" }
  | { kind: "invalid"; message: string }
  | { kind: "status" };

/** `ops-socket`: `checkOpsSocket` accepts the socket and the listener answers `GET /ops/status` (200, or 401 for a rejected token); not asked → `skip`. */
export function checkOpsListener(input: { host: boolean; socket: string; answer: OpsAnswer }): Finding {
  if (!input.host) return skip("ops-socket", NO_HOST);
  const { answer } = input;
  if (answer.kind === "untrusted") {
    return fail("ops-socket", `ops-socket-untrusted: ${answer.message}`, "the data dir must be 0700 and this user's, every parent root's or this user's and not writable by others");
  }
  if (answer.kind === "unreachable") return fail("ops-socket", `ops-unreachable: ${answer.message}`, "start the service (groundnote serve) as the data dir's owner; if it refuses to start, see the service's start log for the refusing code");
  if (answer.kind === "not-sent") return skip("ops-socket", `${input.socket} accepted; GET /ops/status not asked without a valid ops token (see ops-token)`);
  if (answer.kind === "invalid") return fail("ops-socket", `the listener answered unexpectedly: ${answer.message}`, "run the same version of CLI and service");
  if (answer.kind === "rejected") return ok("ops-socket", `${input.socket} answers (401, see ops-token)`);
  return ok("ops-socket", `${input.socket} answers`);
}

/** `ops-token`: set, long enough and accepted. Never echoes the token, not even its length. */
export function checkOpsToken(input: { host: boolean; token: "missing" | "short" | "set"; answer: OpsAnswer }): Finding {
  if (!input.host) return skip("ops-token", NO_HOST);
  if (input.answer.kind === "untrusted") return skip("ops-token", "not sent: the ops socket is untrusted");
  const remedy = "set GROUNDNOTE_OPS_TOKEN to the service's ops token (at least 32 characters)";
  if (input.token === "missing") return fail("ops-token", "GROUNDNOTE_OPS_TOKEN is not set", remedy);
  if (input.token === "short") return fail("ops-token", "GROUNDNOTE_OPS_TOKEN is shorter than 32 characters", remedy);
  if (input.answer.kind === "rejected") return fail("ops-token", "the service rejected GROUNDNOTE_OPS_TOKEN (401)", remedy);
  if (input.answer.kind === "status") return ok("ops-token", "accepted by the service");
  return ok("ops-token", "set; not verified (the service did not answer)");
}

const HOUR_MS = 60 * 60 * 1000;

const VERSION_TEXT = /^[0-9A-Za-z.+-]{1,64}$/;
const CODE_TEXT = /^[a-z0-9-]{1,64}$/;
export const UNEXPECTED = "unexpected value";

/** A code the service or the API sent, shown only when it looks like one; foreign text never reaches a finding. */
export const shownCode = (code: string): string => (CODE_TEXT.test(code) ? code : UNEXPECTED);

/** One backed-up file: `ops.sqlite` or a created scope. */
export interface BackupItem {
  name: string;
  /** `ops_backup_at` or `backup_state.last_backup_at`; `undefined` when the service could not be asked. */
  recordedAt: string | null | undefined;
  /** mtime of the copy in `backup.directory`; `null` when the copy is missing. */
  copyMtimeMs: number | null;
}

function itemProblem(item: BackupItem, now: number, maxMs: number): string | undefined {
  if (item.recordedAt === null) return `${item.name}: never backed up`;
  if (item.copyMtimeMs === null) return `${item.name}: copy missing`;
  const recorded = item.recordedAt === undefined ? Number.POSITIVE_INFINITY : Date.parse(item.recordedAt);
  if (Number.isNaN(recorded)) return `${item.name}: recorded backup time unreadable`;
  const age = now - Math.min(recorded, item.copyMtimeMs);
  return age > maxMs ? `${item.name}: last backup ${(age / HOUR_MS).toFixed(1)} h ago` : undefined;
}

/** `backup-age`: every copy younger than `doctor.max_backup_age_hours`; Litestream's lag is not visible. */
export function checkBackupAge(input: { host: boolean; now: Date; kind: "copy" | "litestream"; maxHours: number; items: readonly BackupItem[] }): Finding {
  if (!input.host) return skip("backup-age", NO_HOST);
  if (input.kind === "litestream") {
    return warn("backup-age", "litestream: replication lag is not visible to doctor", "watch Litestream itself and the dead-man switch of the nightly run");
  }
  const problems = input.items.map((i) => itemProblem(i, input.now.getTime(), input.maxHours * HOUR_MS)).filter((p) => p !== undefined);
  if (problems.length > 0) {
    return fail("backup-age", `${problems.join("; ")} (limit ${String(input.maxHours)} h)`, "run groundnote backup run, and check the nightly timer (groundnote backup nightly)");
  }
  const unknown = input.items.some((i) => i.recordedAt === undefined) ? "; recorded times unknown (service not asked), copy times only" : "";
  return ok("backup-age", `${String(input.items.length)} copies younger than ${String(input.maxHours)} h${unknown}`);
}

export interface ProbeItem {
  scope: string;
  probedAt: string | null;
  probeOk: boolean | null;
  /** The newest passed verify or probe decrypted with a key that is discarded by now; such a proof shows nothing a restore can still do. */
  provenKeyDiscarded?: boolean;
}

/** `restore-probe`: every created scope's newest probe passed on a key that is not discarded and is younger than `doctor.max_probe_age_hours`. */
export function checkRestoreProbe(input: { host: boolean; now: Date; maxHours: number; scopes: readonly ProbeItem[] | null }): Finding {
  if (!input.host) return skip("restore-probe", NO_HOST);
  if (input.scopes === null) return skip("restore-probe", "the service did not answer; probe results live in ops.sqlite");
  const maxMs = input.maxHours * HOUR_MS;
  const problems = input.scopes.flatMap((s) => {
    if (s.probedAt === null) return [`${s.scope}: never probed`];
    if (s.probeOk !== true) return [`${s.scope}: newest probe failed`];
    const probed = Date.parse(s.probedAt);
    if (Number.isNaN(probed)) return [`${s.scope}: recorded probe time unreadable`];
    if (s.provenKeyDiscarded === true) return [`${s.scope}: newest probe rests on a discarded key`];
    const age = input.now.getTime() - probed;
    return age > maxMs ? [`${s.scope}: newest probe ${(age / HOUR_MS).toFixed(1)} h ago`] : [];
  });
  if (problems.length > 0) {
    return fail("restore-probe", `${problems.join("; ")} (limit ${String(input.maxHours)} h)`, "run groundnote backup probe and read its failed checks");
  }
  return ok("restore-probe", `${String(input.scopes.length)} scopes probed within ${String(input.maxHours)} h`);
}

/** The credential source as doctor sees it; never the secret itself. */
export type ApiSource =
  | { kind: "none" }
  | { kind: "invalid"; code: string; message: string }
  | { kind: "ok"; origin: string; urlOk: boolean; ambiguous: boolean; hasApi: boolean; accessJwtExp: number | null | undefined };

/** The outcome of one API call. */
export type ApiAnswer = { kind: "ok"; service?: string } | { kind: "rejected"; status: number } | { kind: "error"; code: string } | { kind: "not-sent" };

function expiryFinding(exp: number | null | undefined, now: Date): Finding | undefined {
  if (exp === undefined) return undefined;
  const remedy = "renew it: cloudflared access token -app <url>, then groundnote config init or GROUNDNOTE_ACCESS_JWT";
  if (exp === null) return warn("api-credentials", "access_jwt has no readable exp", remedy);
  const left = exp * 1000 - now.getTime();
  if (left <= 0) return warn("api-credentials", "access_jwt has expired", remedy);
  if (left < HOUR_MS) return warn("api-credentials", "access_jwt expires within 1 h", remedy);
  return undefined;
}

/** `api-credentials`: a usable source, https, the health answer is Groundnote, the status route accepts the api credential. */
export function checkApiCredentials(input: { now: Date; source: ApiSource; health: ApiAnswer; status: ApiAnswer }): Finding {
  const { source } = input;
  if (source.kind === "none") return skip("api-credentials", "no credentials configured");
  const remedy = "check GROUNDNOTE_URL and the credential (groundnote config init), and that the service is reachable";
  if (source.kind === "invalid") return fail("api-credentials", `${source.code}: ${source.message}`, remedy);
  if (!source.urlOk) return fail("api-credentials", "the url must be https (http only for loopback)", remedy);
  if (source.ambiguous) return fail("api-credentials", "credentials-ambiguous: both a service token and an api Access JWT are set", "keep exactly one of them");
  const { health, status } = input;
  if (health.kind !== "ok") return fail("api-credentials", `health of ${source.origin}: ${health.kind === "error" ? shownCode(health.code) : health.kind}`, remedy);
  if (health.service !== "groundnote") return fail("api-credentials", `${source.origin} is not a Groundnote service`, remedy);
  if (status.kind === "rejected") return fail("api-credentials", `the api credential was rejected (${String(status.status)})`, "check the grant: groundnote grants list");
  if (status.kind === "error") return fail("api-credentials", `status of ${source.origin}: ${shownCode(status.code)}`, remedy);
  return expiryFinding(source.accessJwtExp, input.now) ?? ok("api-credentials", `${source.origin} answers${source.hasApi ? " and accepts the api credential" : ""}`);
}

/** `version`: CLI and service run the same version. */
export function checkVersion(input: { cli: string; service: string | null }): Finding {
  if (input.service === null) return skip("version", "neither the ops socket nor the API answered");
  if (input.service === input.cli) return ok("version", `CLI and service ${input.cli}`);
  const service = VERSION_TEXT.test(input.service) ? input.service : UNEXPECTED;
  return warn("version", `CLI ${input.cli}, service ${service}`, "install the same version for CLI and service");
}
