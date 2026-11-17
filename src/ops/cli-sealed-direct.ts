import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import { writeAtomically } from "../sealed/atomic-file.js";
import { parseSignedStatement, type PinnedChains, type SealedContext } from "../sealed/chain.js";
import { DIRECT_ANSWER_LIMIT, DIRECT_PATHS, DIRECT_REQUEST_MS, DirectAddresses, DirectAnswer, DirectRefusal, type DirectKind, type DirectProbe, type DirectStatement } from "../sealed/direct.js";
import { notInFuture } from "../sealed/operation.js";
import { checkPrivate, PinStoreError, withLock } from "../sealed/pin-store.js";
import { verifySshSignature } from "../sealed/ssh-signature.js";
import type { SealedStatementOf, SshPublicKey } from "../sealed/statements.js";
import { cliConfigPath } from "./cli-credentials.js";
import { directPost } from "./cli-http.js";
import { CommandError, type CommandIo } from "./cli-io.js";

/**
 * The signer tool's own state under `<config dir>/sealed-signer/<instance>/<scope>/` and its direct path to the holders
 * (architecture.md §16.9, §16.14 4h, D427): holder addresses from the operator's own `direct.json`, never from the host;
 * a holder is pinned by the `signing_key` of the pinned chains, never by its address. A receipt or holder state counts
 * only when it verifies against that holder's `signing_key` and names the request's instance, scope, holder and
 * `revoke_sha256` (or nonce); anything else is `sealed-receipt-mismatch` and clears nothing.
 */

const RECEIPTS = "receipts.jsonl";
const ADDRESSES = "direct.json";

/** Why a holder has no valid receipt or state: never a value of its answer. `no-receipt`: none kept for its current state. */
export type Unreceipted = "no-address" | "unreachable" | "busy" | "refused" | "list-state" | "list-incomplete" | "mismatch" | "no-receipt" | "signer-state";

/** A holder of the pinned chains with every `signing_key` it has there (one id may stand in both chains). */
export interface DirectHolder {
  holder: string;
  keys: SshPublicKey[];
}

export interface Receipt {
  for: "revoke" | "list";
  holder: string;
  state_id: string;
  revoke_sha256: string;
}

const KeptReceipt = z.object({ for: z.enum(["revoke", "list"]), statement: z.string(), signature: z.string() }).strict();

export function fromStore<T>(read: () => T): T {
  try {
    return read();
  } catch (error) {
    if (error instanceof PinStoreError) throw new CommandError(error.code, error.detail);
    throw error;
  }
}

export function signerDir(io: CommandIo, instance: string, scope: string): string {
  return join(dirname(cliConfigPath(io)), "sealed-signer", instance, scope);
}

/**
 * `sealed-signer`, `<instance>` and `<scope>`, as far as they exist, each 0700 and the own user's, as `openPinStore`
 * checks its levels: a directory others may write could hide a revocation, so a missing file is no reason to skip it.
 */
export function checkLevels(dir: string): void {
  fromStore(() => {
    for (const level of [dirname(dirname(dir)), dirname(dir), dir]) if (existsSync(level)) checkPrivate(level, "dir");
  });
}

export function sha256Text(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function parsedJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** Every holder with a `signing_key` in the pinned strict and standard chains, ordered by id: each owes a receipt (P14). */
export function signingHolders({ strict, standard }: PinnedChains): DirectHolder[] {
  const keys = new Map<string, SshPublicKey[]>();
  for (const r of [...(strict?.set.recipients ?? []), ...(standard?.set.recipients ?? [])]) {
    if (r.kind === "recovery") continue;
    const own = keys.get(r.holder) ?? [];
    if (!own.includes(r.signing_key)) own.push(r.signing_key);
    keys.set(r.holder, own);
  }
  return [...keys].sort(([a], [b]) => (a < b ? -1 : 1)).map(([holder, list]) => ({ holder, keys: list }));
}

/** The operator's `direct.json` of the instance (0600 in 0700 levels); none is no address for any holder. */
export function readAddresses(io: CommandIo, instance: string): Map<string, string> {
  const dir = join(dirname(cliConfigPath(io)), "sealed-signer", instance);
  const path = join(dir, ADDRESSES);
  fromStore(() => {
    for (const level of [dirname(dir), dir]) if (existsSync(level)) checkPrivate(level, "dir");
  });
  if (!existsSync(path)) return new Map();
  fromStore(() => {
    checkPrivate(path, "file");
  });
  const parsed = DirectAddresses.safeParse(parsedJson(fsFailure("sealed-signer-state-read", path, () => readFileSync(path, "utf8"))));
  if (!parsed.success) throw new CommandError("sealed-signer-state-corrupt", `${path} is no {v: 1, holders: [{holder, url}]} of distinct holders with http://<ip>:<port>`);
  return new Map(parsed.data.holders.map((entry) => [entry.holder, entry.url]));
}

/** Every receipt kept for the scope; a line that is no receipt as signed stops the tool. */
export function readReceipts(dir: string): Receipt[] {
  const path = join(dir, RECEIPTS);
  checkLevels(dir);
  if (!existsSync(path)) return [];
  fromStore(() => {
    checkPrivate(path, "file");
  });
  return readFileSync(path, "utf8").split("\n").filter((line) => line !== "").map((line) => {
    const kept = KeptReceipt.safeParse(parsedJson(line));
    const parsed = kept.success ? parseSignedStatement("groundnote-sealed-revoke-receipt", Buffer.from(kept.data.statement, "utf8")) : null;
    if (!kept.success || parsed?.ok !== true) throw new CommandError("sealed-signer-state-corrupt", `${path} holds a line that is no signed receipt`);
    return { for: kept.data.for, holder: parsed.statement.holder, state_id: parsed.statement.state_id, revoke_sha256: parsed.statement.revoke_sha256 };
  });
}

/**
 * A file system error of the own state (ENOSPC, EIO, EISDIR …) as `code` with its errno code, never its message, which
 * names a path; so the caller decides on a `CommandError` like every other failure of the state (S4, R6).
 */
function fsFailure<T>(code: string, path: string, run: () => T): T {
  try {
    return run();
  } catch (error) {
    if (error instanceof CommandError || !(error instanceof Error && "code" in error && typeof error.code === "string")) throw error;
    throw new CommandError(code, `${path}: ${error.code}`);
  }
}

/** Appended by rename under a lock (0700, 0600) as `keepRevocation` does; a receipt kept already is not kept twice. */
function keepReceipt(dir: string, kind: Receipt["for"], answer: DirectAnswer): void {
  const line = `${JSON.stringify({ for: kind, statement: answer.statement, signature: answer.signature })}\n`;
  fsFailure("sealed-signer-state-write", join(dir, RECEIPTS), () => {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    checkLevels(dir);
    fromStore(() => {
      withLock(dir, "receipts", () => {
        const path = join(dir, RECEIPTS);
        const before = existsSync(path) ? readFileSync(path, "utf8") : "";
        if (!before.split("\n").includes(line.slice(0, -1))) writeAtomically(dir, RECEIPTS, `${before}${line}`);
      });
    });
  });
}

/** The answer's text, or null past `DIRECT_ANSWER_LIMIT`; the rest of the stream is cancelled, not read. */
async function readAnswer(response: Response): Promise<string | null> {
  if (response.body === null) return "";
  const reader = response.body.getReader() as ReadableStreamDefaultReader<Uint8Array>;
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return Buffer.concat(chunks).toString("utf8");
    total += value.byteLength;
    if (total > DIRECT_ANSWER_LIMIT) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
}

const REFUSALS: Readonly<Record<DirectRefusal["error"], Unreceipted>> = {
  "sealed-direct-refused": "refused",
  "sealed-direct-busy": "busy",
  "sealed-revocation-list-state": "list-state",
  "sealed-revocation-list-incomplete": "list-incomplete",
};

/** One `POST` to the holder: no redirect, `DIRECT_REQUEST_MS`, at most `DIRECT_ANSWER_LIMIT` bytes read. */
async function ask(io: CommandIo, url: string, kind: DirectKind, body: DirectStatement | DirectProbe): Promise<{ ok: true; answer: DirectAnswer } | { ok: false; reason: Unreceipted }> {
  let status: number;
  let text: string | null;
  try {
    const response = await directPost(io, `${url}${DIRECT_PATHS[kind]}`, JSON.stringify(body), DIRECT_REQUEST_MS);
    status = response.status;
    text = await readAnswer(response);
  } catch (error) {
    // What real `fetch` rejects with: network failure or refused redirect (`TypeError`), timeout or abort (`DOMException`).
    if (error instanceof TypeError || error instanceof DOMException) return { ok: false, reason: "unreachable" };
    throw error;
  }
  const json = text === null ? undefined : parsedJson(text);
  if (status !== 200) {
    const refusal = DirectRefusal.safeParse(json);
    return { ok: false, reason: refusal.success ? REFUSALS[refusal.data.error] : "refused" };
  }
  const answer = DirectAnswer.safeParse(json);
  return answer.success ? { ok: true, answer: answer.data } : { ok: false, reason: "mismatch" };
}

type AnswerNamespace = "groundnote-sealed-revoke-receipt" | "groundnote-sealed-holder-state";

/** The answer as signed by this holder's `signing_key`, naming the request's instance, scope and holder, `at` not ahead. */
async function verifiedAnswer<N extends AnswerNamespace>(ctx: SealedContext, h: DirectHolder, namespace: N, answer: DirectAnswer, fits: (statement: SealedStatementOf<N>) => boolean): Promise<SealedStatementOf<N> | null> {
  const bytes = Buffer.from(answer.statement, "utf8");
  const parsed = parseSignedStatement(namespace, bytes);
  if (!parsed.ok) return null;
  const statement: SealedStatementOf<AnswerNamespace> = parsed.statement;
  if (statement.instance !== ctx.instance || statement.scope !== ctx.scope || statement.holder !== h.holder || !notInFuture(statement.at, new Date()).ok || !fits(parsed.statement)) return null;
  const checked = await verifySshSignature({ keygen: ctx.keygen, namespace, message: bytes, signature: answer.signature, signers: h.keys });
  return checked.ok ? parsed.statement : null;
}

export interface Direct {
  io: CommandIo;
  ctx: SealedContext;
  /** The signer directory of the scope, where `receipts.jsonl` lies beside `revocations.jsonl`. */
  dir: string;
  addresses: ReadonlyMap<string, string>;
}

export type DirectResult = { ok: true; state_id: string } | { ok: false; reason: Unreceipted };

/** The holder's `SealedHolderState` over a fresh nonce: its current `state_id`, never one remembered (V6). */
export async function probe(d: Direct, h: DirectHolder, nonce: string): Promise<DirectResult> {
  const url = d.addresses.get(h.holder);
  if (url === undefined) return { ok: false, reason: "no-address" };
  const asked = await ask(d.io, url, "probe", { v: 1, instance: d.ctx.instance, scope: d.ctx.scope, nonce });
  if (!asked.ok) return asked;
  const state = await verifiedAnswer(d.ctx, h, "groundnote-sealed-holder-state", asked.answer, (s) => s.nonce === nonce);
  return state === null ? { ok: false, reason: "mismatch" } : { ok: true, state_id: state.state_id };
}

/**
 * Sends a revocation or a list as signed and keeps the receipt when it verifies: its `revoke_sha256` over the sent
 * bytes and, where `stateId` is given (a list), that `state_id`.
 */
export async function deliver(d: Direct, h: DirectHolder, kind: Receipt["for"], signed: DirectStatement, stateId?: string): Promise<DirectResult> {
  const url = d.addresses.get(h.holder);
  if (url === undefined) return { ok: false, reason: "no-address" };
  const asked = await ask(d.io, url, kind, signed);
  if (!asked.ok) return asked;
  const hash = sha256Text(signed.statement);
  const receipt = await verifiedAnswer(d.ctx, h, "groundnote-sealed-revoke-receipt", asked.answer, (s) => s.revoke_sha256 === hash && (stateId === undefined || s.state_id === stateId));
  if (receipt === null) return { ok: false, reason: "mismatch" };
  keepReceipt(d.dir, kind, asked.answer);
  return { ok: true, state_id: receipt.state_id };
}

/** A holder without a valid receipt: why, and for a failure of the signer's own state its code (never a value). */
export interface Missing {
  holder: string;
  reason: Unreceipted;
  code?: string;
}

/** A failure of the own state (`direct.json`, `receipts.jsonl`, its lock) as `signer-state` with its code; anything else is a bug and stays thrown. */
function stateFailure(holder: string, error: unknown): Missing {
  if (!(error instanceof CommandError)) throw error;
  return { holder, reason: "signer-state", code: error.code };
}

/**
 * One revocation straight to every holder at once (`sealed op revoke`, 16.14 4h); the holders without a valid receipt,
 * with why. The direct path never stops the revocation: an unreadable or too open `direct.json` or a receipt that cannot
 * be kept (a busy lock of a parallel run) leaves the holder unreceipted with the code, and the host is asked anyway.
 */
export async function deliverToAll(io: CommandIo, ctx: SealedContext, dir: string, holders: readonly DirectHolder[], signed: DirectStatement): Promise<Missing[]> {
  let addresses: Map<string, string>;
  try {
    addresses = readAddresses(io, ctx.instance);
  } catch (error) {
    return holders.map((h) => stateFailure(h.holder, error));
  }
  const d: Direct = { io, ctx, dir, addresses };
  const results = await Promise.all(
    holders.map(async (h): Promise<Missing | null> => {
      try {
        const result = await deliver(d, h, "revoke", signed);
        return result.ok ? null : { holder: h.holder, reason: result.reason };
      } catch (error) {
        return stateFailure(h.holder, error);
      }
    }),
  );
  return results.filter((m): m is Missing => m !== null);
}

/** The loud warning of `sealed op revoke` and `sealed revocations status` (16.14 4h): the holders and the holder stop. */
export function unreceiptedWarning(missing: readonly Missing[]): string {
  const names = missing.map((m) => `${m.holder} (${m.reason}${m.code === undefined ? "" : `: ${m.code}`})`).join(", ");
  return `WARNING sealed-revoke-unreceipted: no valid receipt for its current state from ${names}. Such a holder may not hold every revocation: until it has receipted them, set the holder stop on its machine (groundnote keyholder stop) if an operation must not release, then run groundnote sealed revocations resend for it.\n`;
}
