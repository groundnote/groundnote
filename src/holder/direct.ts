import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { Logger } from "../log.js";
import { canonicalJson } from "../sealed/chain.js";
import { SpawnBudget } from "../sealed/channel.js";
import { firstRequestDeadline, limitPerPeer, PEER_BOUNDS } from "../sealed/peer-limits.js";
import { DIRECT_BODY_LIMIT, DIRECT_PATHS, DIRECT_SPAWN_LIMIT, DirectProbe, DirectStatement, type DirectAnswer, type DirectKind, type DirectRefusal } from "../sealed/direct.js";
import { sshSign, type SshSignResult } from "../sealed/ssh-signature.js";
import { SealedHolderState, SealedRevokeReceipt } from "../sealed/statements.js";
import { HolderError } from "./config.js";
import { LIST_NAMESPACE, precheck, REVOKE_NAMESPACE, servedStrict, storeList, type HeldRevocations, type StatementGate, type VerifyPort } from "./revocations.js";
import type { OpenedState, SignedLine } from "./state.js";

/**
 * The holder's listener of the direct path signer tool → holder (docs/architecture.md §16.9, §16.14 4h, D427, U6), on
 * the private interface of `direct.listen`, plain HTTP: every message and answer is a signed statement, so the address
 * carries no trust. It takes a `SealedRevoke`, a `SealedRevocationList` and the probe of `sealed revocations status`;
 * every pre-check that costs no process runs before a place in the spawn budget is taken, and a receipt is signed only
 * once the revocation or list is durable (B2). It takes them in a fresh state and while a stop stands (4d-2), so a
 * revocation reaches the holder whatever its state; an `unlock` is held like every other, and how it binds (the role
 * that may sign it) comes with PR 8. The connections have the bounds of the key-holder channel (`PEER_BOUNDS`, 4d-1).
 * Nothing it receives is forwarded or logged.
 */

const RECEIPT_NAMESPACE = "groundnote-sealed-revoke-receipt";
const HOLDER_STATE_NAMESPACE = "groundnote-sealed-holder-state";
const SIGN_TIMEOUT_MS = 15_000;
/** Receipts this process signed, by `state_id` and hash; the oldest go first and are signed again under the budget. */
const RECEIPT_CACHE = 16_384;

/** One `ssh-keygen -Y sign` with the holder's `signing_key`; a test passes a counted double. */
export type SignPort = (namespace: typeof RECEIPT_NAMESPACE | typeof HOLDER_STATE_NAMESPACE, bytes: Buffer) => Promise<SshSignResult>;

export function signingKeyPort(input: { keygen: string; signingKey: string; signEnv: { HOME: string; SSH_AUTH_SOCK?: string } }): SignPort {
  return (namespace, bytes) => sshSign({ keygen: input.keygen, keyFile: input.signingKey, namespace, bytes, env: input.signEnv, timeoutMs: SIGN_TIMEOUT_MS });
}

export interface DirectDeps {
  instance: string;
  holder: string;
  keygen: string;
  state: Pick<OpenedState, "dir" | "writer" | "current" | "servedScopes" | "pinStore">;
  held: HeldRevocations;
  now: () => Date;
  log: Pick<Logger, "info" | "error">;
  /** Each call is one `ssh-keygen` and runs only inside a place of the budget. */
  verify: VerifyPort;
  sign: SignPort;
}

interface Outcome {
  status: number;
  body: DirectAnswer | DirectRefusal | null;
}

const refused = (status: 400 | 404 | 413 | 415, reason: string): Outcome => ({ status, body: { error: "sealed-direct-refused", reason } });
const BUSY: Outcome = { status: 503, body: { error: "sealed-direct-busy" } };
const UNSIGNED: Outcome = { status: 500, body: null };

/** A refused signature names the check; a verification without verdict (timeout) is no refusal, the tool sends again. */
function verdictOutcome(verdict: "refused" | "timeout"): Outcome {
  return verdict === "timeout" ? BUSY : refused(400, "signature");
}

const KINDS: readonly DirectKind[] = ["revoke", "list", "probe"];

/** Exactly one of the three paths, no query: anything else is `404`. */
function kindOf(req: IncomingMessage): DirectKind | null {
  if (req.method !== "POST") return null;
  return KINDS.find((kind) => DIRECT_PATHS[kind] === req.url) ?? null;
}

/** `application/json`, parameters such as `charset` allowed; checked before a byte of the body is read. */
function jsonContent(req: IncomingMessage): boolean {
  return (req.headers["content-type"] ?? "").split(";")[0]?.trim().toLowerCase() === "application/json";
}

/** The body up to `limit`, counted while it streams; null as soon as it exceeds it, before anything is parsed. */
function readBody(req: IncomingMessage, limit: number): Promise<Buffer | null> {
  if (Number(req.headers["content-length"] ?? "0") > limit) return Promise.resolve(null);
  return new Promise((done, fail) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const onData = (chunk: Buffer): void => {
      size += chunk.length;
      if (size <= limit) {
        chunks.push(chunk);
        return;
      }
      req.off("data", onData);
      req.off("end", onEnd);
      done(null);
    };
    const onEnd = (): void => {
      done(Buffer.concat(chunks));
    };
    req.on("data", onData);
    req.once("end", onEnd);
    req.once("error", fail);
  });
}

function parseJson(body: Buffer): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(body.toString("utf8")) };
  } catch (error) {
    if (error instanceof SyntaxError) return { ok: false };
    throw error;
  }
}

class DirectHandler {
  private readonly budget = new SpawnBudget(DIRECT_SPAWN_LIMIT);
  private readonly receipts = new Map<string, DirectAnswer>();
  private readonly gate: StatementGate;

  constructor(private readonly deps: DirectDeps) {
    this.gate = { instance: deps.instance, now: deps.now, strictOf: servedStrict(deps.state) };
  }

  serve(req: IncomingMessage, res: ServerResponse): void {
    void this.answer(req).then(
      (outcome) => {
        send(req, res, outcome);
      },
      (error: unknown) => {
        // A write that did not sync, a released state: no receipt goes out, and the signer tool keeps warning.
        this.deps.log.error("holder-direct-failed", { code: error instanceof HolderError ? error.code : error instanceof Error ? error.name : "unknown" });
        send(req, res, UNSIGNED);
      },
    );
  }

  private async answer(req: IncomingMessage): Promise<Outcome> {
    const kind = kindOf(req);
    if (kind === null) return refused(404, "path");
    if (!jsonContent(req)) return refused(415, "content-type");
    const body = await readBody(req, DIRECT_BODY_LIMIT[kind]);
    if (body === null) return refused(413, "body-limit");
    const json = parseJson(body);
    if (!json.ok) return refused(400, "json");
    const peer = req.socket.remoteAddress ?? "unknown";
    if (kind === "probe") return this.probe(json.value, peer);
    const form = DirectStatement.safeParse(json.value);
    if (!form.success) return refused(400, "form");
    return kind === "revoke" ? this.revoke(form.data, peer) : this.list(form.data, peer);
  }

  /** Runs `task` in the peer's place of the budget; without one, `503` at once, waiting for none (U6). */
  private async placed(peer: string, task: () => Promise<Outcome>): Promise<Outcome> {
    const release = this.budget.acquire(peer);
    if (release === null) return BUSY;
    try {
      return await task();
    } finally {
      release();
    }
  }

  private async signed(namespace: Parameters<SignPort>[0], statement: string): Promise<Outcome> {
    const signed = await this.deps.sign(namespace, Buffer.from(statement, "utf8"));
    if (!signed.ok) {
      this.deps.log.error("holder-direct-sign-failed", { started: signed.started });
      return UNSIGNED;
    }
    return { status: 200, body: { statement, signature: signed.signature } };
  }

  private cacheKey(sha256: string): string {
    return `${this.deps.state.current().state_id}:${sha256}`;
  }

  /** The receipt over `sha256` for the current `state_id` (U1), signed once per process and then answered from memory. */
  private async receipt(scope: string, sha256: string): Promise<Outcome> {
    const { instance, holder } = this.deps;
    const statement = SealedRevokeReceipt.parse({ v: 1, instance, scope, holder, revoke_sha256: sha256, state_id: this.deps.state.current().state_id, at: this.deps.now().toISOString() });
    const outcome = await this.signed(RECEIPT_NAMESPACE, canonicalJson(statement));
    if (outcome.status !== 200 || outcome.body === null || "error" in outcome.body) return outcome;
    if (this.receipts.size >= RECEIPT_CACHE) this.receipts.delete(this.receipts.keys().next().value ?? "");
    this.receipts.set(this.cacheKey(sha256), outcome.body);
    return outcome;
  }

  private cached(sha256: string): Outcome | null {
    const answer = this.receipts.get(this.cacheKey(sha256));
    return answer === undefined ? null : { status: 200, body: answer };
  }

  /** A revocation held already is only receipted, never verified again (after a restart signed once more). */
  private async revoke(line: SignedLine, peer: string): Promise<Outcome> {
    const checked = precheck(this.gate, REVOKE_NAMESPACE, line);
    if (!checked.ok) return refused(400, checked.reason);
    const { scope } = checked.statement;
    const cached = this.cached(checked.sha256);
    if (cached !== null) return cached;
    return this.placed(peer, async () => {
      if (!this.deps.held.has(checked.sha256)) {
        const verdict = await this.deps.verify({ keygen: this.deps.keygen, instance: this.deps.instance, scope }, checked.strict, REVOKE_NAMESPACE, { bytes: checked.bytes, signature: line.signature });
        if (verdict !== "ok") return verdictOutcome(verdict);
        await this.deps.held.hold(line);
      }
      return this.receipt(scope, checked.sha256);
    });
  }

  /**
   * A list only for this holder and its current `state_id`, and only when every revocation it names is held as one of
   * its own scope (U1): a hash of another scope's revocation leaves the list incomplete.
   */
  private async list(line: SignedLine, peer: string): Promise<Outcome> {
    const checked = precheck(this.gate, LIST_NAMESPACE, line);
    if (!checked.ok) return refused(400, checked.reason);
    const list = checked.statement;
    const stateId = this.deps.state.current().state_id;
    if (list.holder !== this.deps.holder) return { status: 409, body: { error: "sealed-revocation-list-state", reason: "holder" } };
    if (list.state_id !== stateId) return { status: 409, body: { error: "sealed-revocation-list-state", reason: "state-id" } };
    if (!list.revoke_sha256.every((hash) => this.deps.held.holds(hash, list.scope))) return { status: 409, body: { error: "sealed-revocation-list-incomplete" } };
    const cached = this.cached(checked.sha256);
    if (cached !== null) return cached;
    return this.placed(peer, async () => {
      const verdict = await this.deps.verify({ keygen: this.deps.keygen, instance: this.deps.instance, scope: list.scope }, checked.strict, LIST_NAMESPACE, { bytes: checked.bytes, signature: line.signature });
      if (verdict !== "ok") return verdictOutcome(verdict);
      await storeList(this.deps.state, stateId, list.scope, line);
      return this.receipt(list.scope, checked.sha256);
    });
  }

  /** The probe: the current `state_id` over the signer tool's nonce; one sign, so it takes a place too. */
  private probe(value: unknown, peer: string): Promise<Outcome> {
    const probe = DirectProbe.safeParse(value);
    if (!probe.success) return Promise.resolve(refused(400, "form"));
    if (probe.data.instance !== this.deps.instance) return Promise.resolve(refused(400, "instance"));
    if (this.gate.strictOf(probe.data.scope) === undefined) return Promise.resolve(refused(400, "scope"));
    return this.placed(peer, () => {
      const { instance, holder } = this.deps;
      const statement = SealedHolderState.parse({ v: 1, instance, scope: probe.data.scope, holder, state_id: this.deps.state.current().state_id, nonce: probe.data.nonce, at: this.deps.now().toISOString() });
      return this.signed(HOLDER_STATE_NAMESPACE, canonicalJson(statement));
    });
  }
}

/** A request whose body was not read to its end (a refusal before the body, a body over its limit) closes its connection. */
function send(req: IncomingMessage, res: ServerResponse, outcome: Outcome): void {
  const unread = !req.complete;
  if (unread) {
    res.once("finish", () => {
      req.socket.destroy();
    });
  }
  const text = outcome.body === null ? "" : JSON.stringify(outcome.body);
  res.writeHead(outcome.status, { "content-type": "application/json", "content-length": String(Buffer.byteLength(text)), ...(unread ? { connection: "close" } : {}) });
  res.end(text);
}

export interface DirectListener {
  /** The port bound; a test listens on port 0. */
  readonly port: number;
  /** Stops taking connections and cuts open ones; a write already queued is drained by the run's end, before the lock goes. */
  close(): Promise<void>;
}

function closeServer(server: Server): Promise<void> {
  return new Promise((done) => {
    server.close(() => {
      done();
    });
    server.closeAllConnections();
  });
}

/** Binds the listener to `listen` (`directListenParts` of `direct.listen`); a bind that fails ends the start. */
export function startDirect(deps: DirectDeps, listen: { host: string; port: number }): Promise<DirectListener> {
  const handler = new DirectHandler(deps);
  const deadline = PEER_BOUNDS.requestDeadlineMs;
  const server = createServer({ headersTimeout: deadline, requestTimeout: deadline, connectionsCheckingInterval: PEER_BOUNDS.checkIntervalMs }, (req, res) => {
    handler.serve(req, res);
  });
  server.maxConnections = PEER_BOUNDS.maxConnections;
  limitPerPeer(server, PEER_BOUNDS);
  firstRequestDeadline(server, deadline, "connection");
  return new Promise((done, fail) => {
    const onError = (error: Error): void => {
      fail(new HolderError("sealed-holder-config-invalid", `direct.listen cannot be bound (${"code" in error ? String(error.code) : error.name})`));
    };
    server.once("error", onError);
    server.listen(listen.port, listen.host, () => {
      server.off("error", onError);
      server.on("error", (error) => {
        deps.log.error("holder-direct-failed", { code: "code" in error ? String(error.code) : error.name });
      });
      const address = server.address();
      done({ port: typeof address === "object" && address !== null ? address.port : listen.port, close: () => closeServer(server) });
    });
  });
}
