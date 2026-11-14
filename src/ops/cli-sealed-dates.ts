import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { z } from "zod";
import { ScopeName } from "../config/scope-name.js";
import { Day } from "../domain/schemas.js";
import { writeAtomically } from "../sealed/atomic-file.js";
import { parseSignedStatement, verifyScopeStatement, type SealedContext, type SignedBytes } from "../sealed/chain.js";
import { blobStrictEpoch, DATES_NAMESPACE, datesEpochCovers, datesMatch } from "../sealed/dates.js";
import { trustedSshKeygen } from "../sealed/keygen-path.js";
import { SealedDatesView, type SealedOrigin } from "../sealed/meta.js";
import { checkPrivate, openPinStore, PinStoreError, withLock, type PinStore } from "../sealed/pin-store.js";
import { SEALED_REF } from "../sealed/ref.js";
import { IMAGE_SSH_KEYGEN, sshFingerprint } from "../sealed/ssh-signature.js";
import { N, SealedVersionRef, Sha256, Sid, type StrictRecipientSet } from "../sealed/statements.js";
import { JSON_FLAG } from "./cli-args.js";
import { apiCredential, cliConfigPath } from "./cli-credentials.js";
import { callApi } from "./cli-http.js";
import { CommandError, CommandUsageError, EXIT, jsonLine, type CommandIo } from "./cli-io.js";
import { visible } from "./cli-sealed-sign.js";

/**
 * `groundnote sealed dates <ref>` (architecture.md §16.14 4e-4, cli.md) and the reader's date pin `dates.jsonl` beside
 * the pins of instance and scope (16.5). The host's columns are its word; on the operator's machine the signer's
 * `SealedDates` is checked against the own pin of the strict chain, and what a first look saw is pinned, so a later
 * change by the host is an alarm here. This file is the pin file's only writer (`sealed create` writes through it).
 */

export const DATES_FILE = "dates.jsonl";
/** Exit 4 of this command alone (D434 widens D98): the days are the host's word, nothing failed, nothing was found. */
export const EXIT_UNBOUND = 4;

const DatePin = z
  .object({ v: z.literal(1), sid: Sid, n: N, statement_sha256: Sha256.nullable(), valid_until: Day.nullable(), document_date: Day.nullable() })
  .strict();
export type DatePin = z.infer<typeof DatePin>;

function corrupt(path: string, detail: string): PinStoreError {
  return new PinStoreError("sealed-pin-store-corrupt", `${path} ${detail}`);
}

function missing(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

/** Every line of `dates.jsonl` in `dir`: 0600 and the own user's, one JSON line per (sid, `n`), none twice. */
export function readDatePins(dir: string): DatePin[] {
  const path = join(dir, DATES_FILE);
  try {
    checkPrivate(path, "file");
  } catch (error) {
    if (missing(error)) return [];
    throw error;
  }
  const lines = readFileSync(path, "utf8").split("\n");
  if (lines.pop() !== "") throw corrupt(path, "does not end with a newline");
  const pins: DatePin[] = [];
  for (const line of lines) {
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      throw corrupt(path, "holds a line that is not JSON");
    }
    const parsed = DatePin.safeParse(value);
    if (!parsed.success) throw corrupt(path, "holds a line that is no date pin");
    if (pins.some((pin) => pin.sid === parsed.data.sid && pin.n === parsed.data.n)) throw corrupt(path, `pins ${parsed.data.sid}@${String(parsed.data.n)} twice`);
    pins.push(parsed.data);
  }
  return pins;
}

function samePin(a: DatePin, b: DatePin): boolean {
  return a.statement_sha256 === b.statement_sha256 && a.valid_until === b.valid_until && a.document_date === b.document_date;
}

/**
 * A first look under the pin store's lock (S3): the file read again, a line another run wrote meanwhile decides as a
 * pin would (`same` or `differs`, nothing written), otherwise `line` is added by a new file renamed over the old one.
 */
export function pinFirstLook(dir: string, line: DatePin): "new" | "same" | "differs" {
  return withLock(dir, "dates", () => {
    const pins = readDatePins(dir);
    const known = pins.find((pin) => pin.sid === line.sid && pin.n === line.n);
    if (known !== undefined) return samePin(known, line) ? "same" : "differs";
    writeAtomically(dir, DATES_FILE, [...pins, line].map((pin) => `${JSON.stringify(pin)}\n`).join(""));
    return "new";
  });
}

export function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/** How the statement's signature is checked: `verifyScopeStatement` in the command, a wrapper in a test that races it. */
export type CheckDates = (ctx: SealedContext, strict: StrictRecipientSet, signed: SignedBytes) => Promise<{ ok: true; signer: { fingerprint: string } } | { ok: false; code: string }>;
const checkDates: CheckDates = (ctx, strict, signed) => verifyScopeStatement(ctx, strict, DATES_NAMESPACE, signed);

type AlarmCode = "sealed-dates-mismatch" | "sealed-instance-mismatch";
type AlarmReason = "ref" | "pin" | "statement" | "fields" | "epoch" | "signature";

class Alarm extends Error {
  constructor(
    readonly code: AlarmCode,
    readonly reason: AlarmReason | null,
    message: string,
  ) {
    super(message);
  }
}

/** The one `--json` line (16.14 4e-4); fields without an answer to fill them are null. */
interface Report {
  ref: string;
  binding: "signer" | "host" | "none" | null;
  valid_until: string | null;
  document_date: string | null;
  origin: SealedOrigin | null;
  signer: { fingerprint: string; strict_epoch: number; at: string; in_newest_pin: boolean } | null;
  pinned: "new" | "same" | null;
  alarm: { code: AlarmCode; reason: AlarmReason | null } | null;
  unbound: { reason: "client" | "host" } | null;
  stopped: { code: string } | null;
}

interface Target {
  ref: string;
  instance: string;
  scope: string;
  sid: string;
  n: number;
}

interface Look {
  io: CommandIo;
  target: Target;
  store: PinStore;
  keygen: string;
  check: CheckDates;
  report: Report;
}

function fromStore<T>(read: () => T): T {
  try {
    return read();
  } catch (error) {
    if (error instanceof PinStoreError) throw new CommandError(error.code, error.detail);
    throw error;
  }
}

function errnoOf(error: unknown): string | null {
  return error instanceof Error && "code" in error && typeof error.code === "string" && /^E[A-Z]{1,15}$/.test(error.code) ? error.code : null;
}

/**
 * A stop (exit 1): the command's own codes, the pin store's, read anywhere, and any file system error (`internal` with
 * the errno only, never a path or a stack), so every end past the arguments keeps its one `--json` line (R1, S4). The
 * message may hold a host's or a path's text: whoever prints it on a terminal makes it visible first (S1).
 */
export function stopOf(error: unknown): { code: string; message: string } | null {
  if (error instanceof CommandError) return { code: error.code, message: error.message };
  if (error instanceof PinStoreError) return { code: error.code, message: error.detail };
  const errno = errnoOf(error);
  return errno === null ? null : { code: "internal", message: `unexpected error (${errno})` };
}

function strictPins(store: PinStore): StrictRecipientSet[] {
  return store.history("strict").flatMap((pin) => (pin.set.tier === "strict" ? [pin.set] : []));
}

function behind(what: string, pinned: number | undefined): CommandError {
  return new CommandError("sealed-pin-behind", `${what}, the pin is ${pinned === undefined ? "empty" : `at epoch ${String(pinned)}`}; run groundnote sealed chain pin first`);
}

/** The blob's strict epoch from the own pins, never from the host (S5 of 4e-1b): above them the pin is behind. */
function blobStrictFromPins(store: PinStore, blob: SealedDatesView["blob"]): number {
  const history = store.history(blob.tier);
  const pinned = history.find((pin) => pin.set.epoch === blob.epoch);
  if (pinned !== undefined) return blobStrictEpoch(pinned.set);
  const newest = history.at(-1)?.set.epoch;
  if (blob.epoch > (newest ?? 0)) throw behind(`the blob is sealed to ${blob.tier} epoch ${String(blob.epoch)}`, newest);
  throw new Alarm("sealed-dates-mismatch", "epoch", `the blob's ${blob.tier} epoch ${String(blob.epoch)} is not in the pin history here`);
}

/** Step 5: canonical bytes, instance, the version, the epochs from the own pins, then the signature. */
async function checkStatement(look: Look, view: SealedDatesView, dates: NonNullable<SealedDatesView["dates"]>): Promise<NonNullable<Report["signer"]> & { valid_until: string | null; document_date: string | null }> {
  const { target, store } = look;
  const bytes = Buffer.from(dates.statement, "utf8");
  const parsed = parseSignedStatement(DATES_NAMESPACE, bytes);
  if (!parsed.ok) throw new Alarm("sealed-dates-mismatch", "statement", `the stored statement is no canonical SealedDates (${parsed.code})`);
  const statement = parsed.statement;
  if (statement.instance !== target.instance) throw new Alarm("sealed-instance-mismatch", null, `the statement names instance ${visible(statement.instance)}, --instance is ${target.instance}`);
  const version = { instance: target.instance, scope: target.scope, sid: target.sid, n: target.n, blobSha256: view.blob.sha256, validUntil: view.valid_until, documentDate: view.document_date };
  if (!datesMatch(statement, version)) throw new Alarm("sealed-dates-mismatch", "fields", "the statement names another version, blob or days than the host answers");
  const blobEpoch = blobStrictFromPins(store, view.blob);
  if (!datesEpochCovers(statement, blobEpoch)) throw new Alarm("sealed-dates-mismatch", "epoch", `the statement names strict epoch ${String(statement.strict_epoch)}, below the blob's ${String(blobEpoch)}`);
  const strict = strictPins(store);
  const newest = strict.at(-1);
  if (statement.strict_epoch > (newest?.epoch ?? 0)) throw behind(`the statement names strict epoch ${String(statement.strict_epoch)}`, newest?.epoch);
  const epoch = strict.find((set) => set.epoch === statement.strict_epoch);
  if (epoch === undefined || newest === undefined) throw new Alarm("sealed-dates-mismatch", "epoch", `strict epoch ${String(statement.strict_epoch)} is not in the pin history here`);
  const verified = await look.check({ keygen: look.keygen, instance: target.instance, scope: target.scope }, epoch, { bytes, signature: dates.signature });
  if (!verified.ok) throw new Alarm("sealed-dates-mismatch", "signature", `the signature does not hold against strict epoch ${String(epoch.epoch)} (${verified.code})`);
  const fingerprint = verified.signer.fingerprint;
  return {
    fingerprint, strict_epoch: statement.strict_epoch, at: statement.at, in_newest_pin: newest.signers.some((signer) => sshFingerprint(signer.key) === fingerprint),
    valid_until: statement.valid_until, document_date: statement.document_date,
  };
}

const day = (value: string | null): string => (value === null ? "none" : visible(value));

/** Steps 2 to 6 of 16.14 4e-4 after the pin store, `ssh-keygen` and the SSH session were looked at. */
async function look(input: Look): Promise<number> {
  const { io, target, store, report } = input;
  let body: unknown;
  try {
    body = (await callApi(io, apiCredential(io), "sealedDates", { query: { ref: target.ref } })).body;
  } catch (error) {
    const gone = error instanceof CommandError && error.status === 404 && (error.code === "sealed-unknown" || error.code === "version-unknown");
    if (gone && fromStore(() => readDatePins(store.dir)).some((pin) => pin.sid === target.sid && pin.n === target.n)) {
      throw new Alarm("sealed-dates-mismatch", "pin", `the host answers ${error.code} for a version pinned here`);
    }
    throw error;
  }
  const parsed = SealedDatesView.safeParse(body);
  if (!parsed.success) throw new CommandError("unexpected-response", "the dates answer has an unknown shape");
  const view = parsed.data;
  const dated = view.valid_until !== null || view.document_date !== null;
  Object.assign(report, { origin: view.origin, valid_until: view.valid_until, document_date: view.document_date, binding: view.dates !== null ? "signer" : dated ? "host" : "none" });
  if (view.ref !== target.ref) throw new Alarm("sealed-dates-mismatch", "ref", `the host answered ${visible(view.ref)} for ${target.ref}`);

  const line: DatePin = { v: 1, sid: target.sid, n: target.n, statement_sha256: view.dates === null ? null : sha256Hex(view.dates.statement), valid_until: view.valid_until, document_date: view.document_date };
  const pin = fromStore(() => readDatePins(store.dir)).find((known) => known.sid === target.sid && known.n === target.n);
  if (pin !== undefined && !samePin(pin, line)) throw new Alarm("sealed-dates-mismatch", "pin", "the host answers another statement or other days than this machine pinned at its first look");

  let exit: number = EXIT.ok;
  if (view.dates !== null) {
    const { valid_until, document_date, ...signer } = await checkStatement(input, view, view.dates);
    Object.assign(report, { signer, valid_until, document_date });
  } else if (dated) {
    report.unbound = { reason: view.origin === "client" ? "client" : "host" };
    exit = EXIT_UNBOUND;
  }
  const pinned = pin === undefined ? fromStore(() => pinFirstLook(store.dir, line)) : "same";
  if (pinned === "differs") throw new Alarm("sealed-dates-mismatch", "pin", "another run pinned other values for this version meanwhile");
  report.pinned = pinned;
  showOutcome(io, report, strictPins(store).at(-1)?.epoch ?? 0);
  return exit;
}

function showOutcome(io: CommandIo, report: Report, newest: number): void {
  const days = `valid_until ${day(report.valid_until)}, document_date ${day(report.document_date)}`;
  const pinText = report.pinned === "new" ? "pinned at this first look" : "as pinned at the first look";
  if (report.signer !== null) {
    io.stderr(`${report.ref}: bound by signer ${report.signer.fingerprint} of strict epoch ${String(report.signer.strict_epoch)}, signed ${visible(report.signer.at)}\n`);
    io.stderr(`  ${days} (from the signed statement), ${pinText}\n`);
    if (!report.signer.in_newest_pin) io.stderr(`  not a signer of the newest pinned strict epoch ${String(newest)}\n`);
    return;
  }
  if (report.unbound !== null) {
    io.stderr(`sealed-dates-unbound (${report.unbound.reason}): ${report.ref}: ${days}, stated by the host (origin ${String(report.origin)}), ${pinText}\n`);
    return;
  }
  io.stderr(`${report.ref}: no day, as stated by the host (an absent day is never signed), ${pinText}\n`);
}

const OPTIONS = { ...JSON_FLAG, instance: { type: "string" }, "pin-dir": { type: "string" }, "ssh-keygen": { type: "string" } } as const;

function targetOf(positionals: readonly string[], instance: string | undefined): Target {
  const ref = positionals.length === 1 ? SealedVersionRef.safeParse(positionals[0]) : undefined;
  const match = ref?.success === true ? SEALED_REF.exec(ref.data) : null;
  const n = N.safeParse(Number(match?.[3]));
  if (match?.[1] === undefined || match[2] === undefined || !n.success) throw new CommandUsageError("sealed dates needs exactly one ref groundnote:sealed/<scope>/<sid>@<n>");
  const name = ScopeName.safeParse(instance);
  if (!name.success) throw new CommandUsageError("--instance <name> with the instance's name is required");
  return { ref: match[0], instance: name.data, scope: match[1], sid: match[2], n: n.data };
}

/** The pin store of `--instance` and the ref's scope (never created here), its strict pin and the trusted `ssh-keygen`. */
function start(io: CommandIo, target: Target, values: { "pin-dir"?: string; "ssh-keygen"?: string }): { store: PinStore; keygen: string } {
  if (io.env.SSH_CONNECTION !== undefined || io.env.SSH_CLIENT !== undefined) {
    io.stderr("warning: this runs in an SSH session; a pin store on the host checks nothing against the host\n");
  }
  const root = values["pin-dir"] === undefined ? join(dirname(cliConfigPath(io)), "sealed-pins") : resolve(io.cwd, values["pin-dir"]);
  const store = fromStore(() => openPinStore({ root, instance: target.instance, scope: target.scope, create: false }));
  if (fromStore(() => strictPins(store)).length === 0) throw behind(`no strict epoch of ${target.scope} is pinned here`, undefined);
  const keygen = trustedSshKeygen(values["ssh-keygen"] ?? IMAGE_SSH_KEYGEN);
  if (!keygen.ok) throw new CommandError(keygen.code, keygen.detail);
  return { store, keygen: keygen.path };
}

export async function sealedDates(args: string[], io: CommandIo, check: CheckDates = checkDates): Promise<number> {
  const { values, positionals } = parseArgs({ args, strict: true, allowPositionals: true, options: OPTIONS });
  const target = targetOf(positionals, values.instance);
  const report: Report = { ref: target.ref, binding: null, valid_until: null, document_date: null, origin: null, signer: null, pinned: null, alarm: null, unbound: null, stopped: null };
  let exit: number;
  try {
    const { store, keygen } = start(io, target, values);
    exit = await look({ io, target, store, keygen, check, report });
  } catch (error) {
    // After an alarm or a stop nothing is bound: `binding` is null, the days stay what the host stated (S3).
    Object.assign(report, { binding: null, signer: null, pinned: null, unbound: null });
    if (error instanceof Alarm) {
      report.alarm = { code: error.code, reason: error.reason };
      io.stderr(`ALARM ${error.code}${error.reason === null ? "" : ` (${error.reason})`}: ${target.ref}: ${error.message}; the pin stays\n`);
      exit = EXIT.verifyFailed;
    } else {
      const stop = stopOf(error);
      if (stop === null) throw error;
      report.stopped = { code: stop.code };
      io.stderr(`${visible(stop.code)}: ${visible(stop.message)}\n`);
      exit = EXIT.failed;
    }
  }
  if (values.json === true) io.stdout(`${jsonLine(report)}\n`);
  return exit;
}
