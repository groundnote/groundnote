import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { IncomingMessage } from "node:http";
import { networkInterfaces } from "node:os";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import type { Db } from "../db/connection.js";
import { ScopeLockedError, ScopeNotCreatedError } from "../db/scope-store.js";
import { Instant } from "../domain/schemas.js";
import type { Logger } from "../log.js";
import { nextVerifyTask, submitAttestation } from "../sealed/attestations.js";
import type { EpochOut } from "../sealed/chain-store.js";
import type { ReportRead } from "../sealed/integrity-report.js";
import { RELAY_PAGE, RELAY_PATH, type RelayAnswer } from "../sealed/direct.js";
import type { StoredManifest } from "../sealed/manifest-store.js";
import { revocationsSince, type StoredRevocation } from "../sealed/operations.js";
import type { SshSignatureCode } from "../sealed/ssh-signature.js";
import {
  AttestationBody,
  authenticateChannel,
  CHANNEL_MESSAGE_HEADER,
  CHANNEL_SIGNATURE_HEADER,
  ChannelHello,
  parseVerifySkip,
  skipRefText,
  VERIFY_REF_HEADER,
  type ChannelGate,
  type ChannelHolder,
  type ChannelPresence,
  type ChannelStatus,
  type HostFacts,
  type VerifyTask,
} from "../sealed/channel.js";
import { IDLE_TIMEOUT_MS, listen, type Listener } from "./listen.js";

/**
 * The key-holder channel's routes `/keyholder/v1/*` (docs/architecture.md §16.9, §16.14 4d-1), apart from the public and
 * the ops listener. Every request is authenticated by `authenticateChannel` before a route sees it; nothing is served to
 * a holder no stored epoch names (16.5).
 */

/** A channel body is a hello or, from 4e on, an attestation; none comes near this. */
export const CHANNEL_BODY_LIMIT = 64 * 1024;

export interface KeyholderChannelDeps {
  gate: ChannelGate;
  presence: ChannelPresence;
  /** Scopes under `sealed.scopes`. */
  scopes: readonly string[];
  /** Every stored epoch of a scope with its pin confirmations (`listEpochs`). */
  epochs(scope: string): EpochOut[];
  /** The scope file of a scope; undefined without one; it may throw for a locked scope. Asked only for a scope of `scopes`. */
  scopeDb(scope: string): Db | undefined;
  /** The host's integrity report read at this call, and the newest stored manifest (16.16, 4f-1c). */
  integrity: { report(): ReportRead; manifest(): StoredManifest | null };
  log: Logger;
  /** The peer address of the connection from the server's bindings (`c.env`), or null where none is known. */
  peer(bindings: unknown): string | null;
}

export interface KeyholderChannelEnv {
  Variables: { holder: string; body: Uint8Array };
}

const Since = z.object({ since: Instant.optional() }).strict();

/** The codes of the signature check, answered as they are; every other refusal of an attestation is `sealed-attest-invalid`. */
const SIGNATURE_CODES: ReadonlySet<string> = new Set(["sealed-signature-malformed", "sealed-not-a-signer", "sealed-signature-invalid"] satisfies SshSignatureCode[]);

/** The scope file, or `scope-locked` for one that cannot be served until restart (as `openForExpiry` in main.ts). */
function openScope(deps: KeyholderChannelDeps, scope: string): Db | "scope-locked" | undefined {
  try {
    return deps.scopeDb(scope);
  } catch (error) {
    if (error instanceof ScopeLockedError || error instanceof ScopeNotCreatedError) return "scope-locked";
    throw error;
  }
}

/** The row of `key_holder` a message names, looked up by id only (D425 S3). */
export function channelHolderOf(ops: Db): (id: string) => ChannelHolder | undefined {
  const statement = ops.prepare("SELECT auth_key, revoked_at FROM key_holder WHERE id = ?");
  return (id) => {
    const row = statement.get(id) as { auth_key: string; revoked_at: string | null } | undefined;
    return row === undefined ? undefined : { auth_key: row.auth_key, revoked: row.revoked_at !== null };
  };
}

/** The signed body as JSON; undefined for one that does not parse, which the schema then refuses. */
function jsonOf(body: Uint8Array): unknown {
  try {
    return JSON.parse(Buffer.from(body).toString("utf8"));
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
}

function names(epoch: EpochOut, holder: string): boolean {
  return epoch.recipients.after.some((recipient) => recipient.holder === holder);
}

function newer(epoch: EpochOut, since: string | undefined): boolean {
  if (since === undefined) return true;
  const after = Date.parse(since);
  return Date.parse(epoch.received_at) > after || epoch.confirmations.some((confirm) => Date.parse(confirm.received_at) > after);
}

/** The stored sets and pin confirmations as signed, of the scopes whose chains name the holder. */
function chainsFor(deps: KeyholderChannelDeps, holder: string, since: string | undefined): { scope: string; epochs: object[] }[] {
  const out: { scope: string; epochs: object[] }[] = [];
  for (const scope of deps.scopes) {
    const epochs = deps.epochs(scope);
    if (!epochs.some((epoch) => names(epoch, holder))) continue;
    out.push({
      scope,
      epochs: epochs
        .filter((epoch) => newer(epoch, since))
        .map((epoch) => ({ tier: epoch.tier, epoch: epoch.epoch, statement: epoch.statement, signature: epoch.signature, received_at: epoch.received_at, voided_by: epoch.voided_by, confirmations: epoch.confirmations })),
    });
  }
  return out;
}

/**
 * The revocations of the scopes whose chains name the holder, verbatim, received at `since` or later, ordered by
 * `received_at`, scope and op, at most `RELAY_PAGE` (16.14 4h, R14). A locked scope is passed over, as in `verify`.
 */
function relayFor(deps: KeyholderChannelDeps, holder: string, since: string | undefined): RelayAnswer {
  const rows: (StoredRevocation & { scope: string })[] = [];
  for (const scope of deps.scopes) {
    if (!deps.epochs(scope).some((epoch) => names(epoch, holder))) continue;
    const db = openScope(deps, scope);
    if (db === undefined || db === "scope-locked") continue;
    for (const row of revocationsSince(db, since, RELAY_PAGE)) rows.push({ ...row, scope });
  }
  const order = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
  rows.sort((a, b) => order(a.received_at, b.received_at) || order(a.scope, b.scope) || order(a.op, b.op));
  return { revocations: rows.slice(0, RELAY_PAGE).map((row) => ({ scope: row.scope, statement: row.statement, signature: row.signature, received_at: row.received_at })) };
}

export function createKeyholderChannelApp(deps: KeyholderChannelDeps): Hono<KeyholderChannelEnv> {
  const app = new Hono<KeyholderChannelEnv>();
  app.use("*", bodyLimit({ maxSize: CHANNEL_BODY_LIMIT, onError: () => Response.json({ error: "payload-too-large" }, { status: 413 }) }));
  app.use("*", async (c, next) => {
    const url = new URL(c.req.url);
    const body = new Uint8Array(await c.req.arrayBuffer());
    const auth = await authenticateChannel(deps.gate, {
      method: c.req.method,
      path: `${url.pathname}${url.search}`,
      body,
      message: c.req.header(CHANNEL_MESSAGE_HEADER),
      signature: c.req.header(CHANNEL_SIGNATURE_HEADER),
    });
    if (!auth.ok) return Response.json({ error: auth.code }, { status: auth.status });
    c.set("holder", auth.message.holder);
    c.set("body", body);
    deps.presence.contact(auth.message.holder, deps.peer(c.env), deps.gate.now());
    return next();
  });

  app.post("/keyholder/v1/hello", (c) => {
    const parsed = ChannelHello.safeParse(jsonOf(c.get("body")));
    if (!parsed.success) return Response.json({ error: "validation-failed" }, { status: 400 });
    deps.presence.hello(c.get("holder"), parsed.data, deps.peer(c.env), deps.gate.now());
    return c.body(null, 204);
  });

  app.get("/keyholder/v1/chains", (c) => {
    const parsed = Since.safeParse(c.req.query());
    if (!parsed.success) return Response.json({ error: "validation-failed" }, { status: 400 });
    return c.json({ scopes: chainsFor(deps, c.get("holder"), parsed.data.since) });
  });

  // `since` as the holder remembered it, written again as `toISOString` writes `received_at`, so text order holds.
  app.get(RELAY_PATH, (c) => {
    const parsed = Since.safeParse(c.req.query());
    if (!parsed.success) return Response.json({ error: "validation-failed" }, { status: 400 });
    const since = parsed.data.since === undefined ? undefined : new Date(parsed.data.since).toISOString();
    return c.json(relayFor(deps, c.get("holder"), since));
  });

  // The report read in this request and the newest manifest of the store (16.16, 4f-1c); a holder no stored epoch names
  // gets nothing, as `chains` gives it nothing, and reads no report.
  app.get("/keyholder/v1/integrity", (c) => {
    if (new URL(c.req.url).search !== "") return Response.json({ error: "validation-failed" }, { status: 400 });
    const holder = c.get("holder");
    const instance = deps.gate.instance;
    if (!deps.scopes.some((scope) => deps.epochs(scope).some((epoch) => names(epoch, holder)))) return c.json({ instance, report: null, manifest: null });
    const read = deps.integrity.report();
    if (!read.ok) return Response.json({ error: read.code, reason: read.reason }, { status: 503 });
    const stored = deps.integrity.manifest();
    return c.json({ instance, report: read.report, manifest: stored === null ? null : { statement: stored.statement, signatures: stored.signatures } });
  });

  // One blob of the holder's chains without its `full` attestation, the oldest over every scope first (16.14 4e-1),
  // passing over the refs the holder deferred (`skip`, 4e-2); a ref of another scope finds nothing to pass over.
  app.get("/keyholder/v1/verify", (c) => {
    const skip = parseVerifySkip(new URL(c.req.url).search);
    if (!skip.ok) return Response.json({ error: "validation-failed" }, { status: 400 });
    let next: { task: VerifyTask; createdAt: string } | undefined;
    for (const scope of deps.scopes) {
      // A locked scope is passed over, so it holds up no other scope.
      const db = openScope(deps, scope);
      const own = skip.refs.filter((ref) => ref.scope === scope);
      const found = db === undefined || db === "scope-locked" ? undefined : nextVerifyTask(db, scope, c.get("holder"), own);
      if (found !== undefined && (next === undefined || found.createdAt < next.createdAt)) next = found;
    }
    if (next === undefined) return c.body(null, 204);
    // Before the body: a holder that cannot take the blob names this ref in `skip`, so it holds no blob behind it (5g).
    c.header(VERIFY_REF_HEADER, skipRefText(next.task));
    return c.json(next.task, 200);
  });

  app.post("/keyholder/v1/attestations", async (c) => {
    const parsed = AttestationBody.safeParse(jsonOf(c.get("body")));
    if (!parsed.success) return Response.json({ error: "validation-failed" }, { status: 400 });
    const holder = c.get("holder");
    const release = deps.gate.budget.acquire(holder);
    if (release === null) return Response.json({ error: "keyholder-busy" }, { status: 503 });
    try {
      const ctx = { instance: deps.gate.instance, keygen: deps.gate.keygen, verify: deps.gate.verify, scopeDb: (scope: string) => (deps.scopes.includes(scope) ? openScope(deps, scope) : undefined) };
      const signed = { bytes: Buffer.from(parsed.data.statement, "utf8"), signature: parsed.data.signature };
      const result = await submitAttestation(ctx, holder, signed, deps.gate.now());
      if (result.ok) return c.json(result.answer, result.answer.stored ? 201 : 200);
      if (result.code === "sealed-attest-exists") return Response.json({ error: result.code }, { status: 409 });
      if (SIGNATURE_CODES.has(result.code)) return Response.json({ error: result.code }, { status: 400 });
      return Response.json({ error: "sealed-attest-invalid", reason: result.code }, { status: 400 });
    } finally {
      release();
    }
  });

  app.notFound(() => Response.json({ error: "not-found" }, { status: 404 }));
  // As the ops app: the log names the error's class and a request id, never its message, which may hold a path or a value.
  app.onError((error) => {
    const requestId = randomUUID();
    deps.log.error("keyholder-channel-internal", { request_id: requestId, name: error.name });
    return Response.json({ error: "internal", message: `request ${requestId}` }, { status: 500 });
  });
  return app;
}

/** Node's server bindings carry the incoming request; its socket names the peer. */
export function nodePeer(bindings: unknown): string | null {
  if (typeof bindings !== "object" || bindings === null || !("incoming" in bindings) || !(bindings.incoming instanceof IncomingMessage)) return null;
  return bindings.incoming.socket.remoteAddress ?? null;
}

/** The host's own addresses and its machine id (`/etc/machine-id`, null where there is none) for `sealed-holder-same-machine`. */
export function hostFacts(machineIdFile = "/etc/machine-id"): HostFacts {
  const addresses = Object.values(networkInterfaces()).flatMap((list) => (list ?? []).map((entry) => entry.address));
  let machine: string | null = null;
  try {
    machine = readFileSync(machineIdFile, "utf8").trim();
  } catch (error) {
    if (!(error instanceof Error && "code" in error)) throw error;
  }
  return { addresses, machine: machine === "" ? null : machine };
}

export type ChannelTlsLoad = { ok: true; tls: { keyPem: string; certPem: string; spki_sha256: string; not_after: string } } | { ok: false; code: string; detail: string };

export interface OpenChannelInput {
  /** `sealed.channel.listen`; undefined without it, and then nothing opens. */
  listen: { host: string; port: number } | undefined;
  /** Reads the TLS key the CLI wrote; asked only when `listen` is set. */
  tls(): ChannelTlsLoad;
  deps: Omit<KeyholderChannelDeps, "peer">;
}

/** Opens the channel listener when `sealed.channel` is set and its TLS key is readable; otherwise it stays closed (D439). */
export async function openKeyholderChannel(input: OpenChannelInput): Promise<{ status: ChannelStatus; listener: Listener | null; detail: string | null }> {
  if (input.listen === undefined) return { status: { state: "off" }, listener: null, detail: null };
  const loaded = input.tls();
  if (!loaded.ok) return { status: { state: "closed", code: loaded.code }, listener: null, detail: loaded.detail };
  const app = createKeyholderChannelApp({ ...input.deps, peer: nodePeer });
  const { host, port } = input.listen;
  const listener = await listen(app.fetch, host, port, IDLE_TIMEOUT_MS, { key: loaded.tls.keyPem, cert: loaded.tls.certPem });
  const address = host.includes(":") ? `[${host}]:${String(listener.port)}` : `${host}:${String(listener.port)}`;
  return { status: { state: "open", listen: address, spki_sha256: loaded.tls.spki_sha256, not_after: loaded.tls.not_after }, listener, detail: null };
}
