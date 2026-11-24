import { createHash } from "node:crypto";
import { BlockList, isIP } from "node:net";
import { z } from "zod";
import { ScopeName } from "../config/scope-name.js";
import { Day, Instant } from "../domain/schemas.js";
import { clientBlobLimit } from "./blob-structure.js";
import { canonicalJson, FUTURE_SKEW_MS } from "./chain.js";
import { MediaType } from "./envelope.js";
import { PeerSlots, peerKeys } from "./peer-limits.js";
import { SEALED_CHANNEL_NAMESPACE, type verifySshSignature } from "./ssh-signature.js";
import { GrantId, HolderId, JournalHead, N, Nonce, OpId, ReleaseId, ResealRunId, SealedKind, SealedRef, SealedVersionRef, Sha256, Sid, Sink, sshKeyBlob, Subject, type SshPublicKey } from "./statements.js";

/**
 * The key-holder channel on the host (docs/architecture.md §16.9, §16.14 4d-1): every message signs the canonical
 * `{v, instance, holder, method, path, body_sha256, at, nonce}` with the holder's `auth_key` under
 * `groundnote-sealed-channel`. The host binds every signed field to the request it read and runs every check that
 * needs no process before it spawns `ssh-keygen` (S6); the holder is resolved by the id the message names, never by
 * the key a signature names (D425 S3).
 */

export const ChannelMessage = z
  .object({
    v: z.literal(1),
    instance: z.string().min(1).max(128),
    holder: HolderId,
    method: z.enum(["GET", "POST"]),
    path: z.string().regex(/^\/keyholder\/v1\/[\x21-\x7e]*$/).max(2048),
    body_sha256: Sha256,
    at: Instant,
    nonce: Nonce,
  })
  .strict();
export type ChannelMessage = z.infer<typeof ChannelMessage>;

/** The canonical message, base64; the armored SSH signature over it, base64 (proposed transport). */
export const CHANNEL_MESSAGE_HEADER = "x-groundnote-channel";
export const CHANNEL_SIGNATURE_HEADER = "x-groundnote-channel-signature";
/** A message is a few hundred bytes and an SSH signature under 1 KiB; anything longer is refused before parsing. */
const MAX_HEADER_BYTES = 4096;
/** One `ssh-keygen` per holder at a time and this many per instance (16.14 4d-1, U6). */
export const CHANNEL_SPAWN_LIMIT = 4;
/** Signature checks at once of messages from an address other than their holder's last (#424), beside the holders'. */
export const STRANGER_CHECK_LIMIT = 2;

export function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** Nonces of accepted messages, each kept as long as its `at` lies within the window; taken only after the signature holds. */
export class NonceWindow {
  private readonly seen = new Map<string, number>();

  has(nonce: string): boolean {
    return this.seen.has(nonce);
  }

  take(nonce: string, at: Date, now: Date): void {
    for (const [kept, until] of this.seen) if (until < now.getTime()) this.seen.delete(kept);
    this.seen.set(nonce, at.getTime() + FUTURE_SKEW_MS);
  }
}

/** Places for `ssh-keygen`: one per holder at a time, `limit` per instance; a message without a place waits for none. */
export class SpawnBudget {
  private readonly busy = new Set<string>();

  constructor(private readonly limit: number = CHANNEL_SPAWN_LIMIT) {}

  acquire(holder: string): (() => void) | null {
    if (this.busy.has(holder) || this.busy.size >= this.limit) return null;
    this.busy.add(holder);
    return () => {
      this.busy.delete(holder);
    };
  }
}

/**
 * The places of the signature check of a message from an address other than the one its holder last authenticated
 * from (#424): apart from the holders' places, so such a sender never takes one; one per address and one per IPv6 /64,
 * since one machine commonly holds a whole /64 (as `PeerSlots`), and `limit` per instance.
 */
export class StrangerChecks {
  private readonly peers = new PeerSlots({ maxPerAddress: 1, maxPerPrefix: 1 });
  private taken = 0;

  constructor(private readonly limit: number = STRANGER_CHECK_LIMIT) {}

  acquire(peer: string | null): (() => void) | null {
    if (this.taken >= this.limit) return null;
    const slot = this.peers.take(peer ?? "");
    if (slot === null) return null;
    this.taken += 1;
    return () => {
      this.taken -= 1;
      slot();
    };
  }
}

/** The row of `key_holder` the message names; nothing else of it is needed here. */
export interface ChannelHolder {
  auth_key: SshPublicKey;
  revoked: boolean;
}

export interface ChannelGate {
  instance: string;
  keygen: string;
  holder(id: string): ChannelHolder | undefined;
  nonces: NonceWindow;
  /** The places of the signature check of a message from an address other than its holder's last (#424). */
  strangers: StrangerChecks;
  /**
   * The holders' places, by holder: for the signature check of a message from the address its holder last authenticated
   * from, otherwise only once the signature holds (#424).
   */
  budget: SpawnBudget;
  /** `verifySshSignature` in production; a counted double in tests. */
  verify: typeof verifySshSignature;
  now(): Date;
  /**
   * When the service started. The nonces are kept in memory only, so a message dated before the start is refused: a
   * restart forgets the nonces of the last 5 minutes and would otherwise accept their messages again (S3).
   */
  startedAt: Date;
  /** `chainKeys` over every sealed scope: a holder whose `auth_key` stands public in a chain is refused. */
  chainKeys(): ReadonlySet<string>;
}


export interface ChannelRequest {
  method: string;
  /** Path and query as the request line names them. */
  path: string;
  /**
   * The body, or `null` for a re-seal upload (16.19 4j-1), whose body is read only after this check: its caller then
   * compares `message.body_sha256` with the bytes it reads, before anything else sees them.
   */
  body: Uint8Array | null;
  message: string | undefined;
  signature: string | undefined;
  /** The peer address of the connection, null where none is known. */
  peer: string | null;
  /** Whether `peer` is the address `holder` last authenticated from (`ChannelPresence.atKnownPeer`). */
  atKnownPeer(holder: string): boolean;
}

/**
 * `place` is the holder's place the check took, still held when the caller asked to keep it, otherwise null. A busy
 * refusal names the holder its message named; `counted` when it is the holder's own for `ChannelPresence.busy`: its
 * holder's place was held, and the message came from the holder's last address or its signature held (#424).
 */
export type ChannelAuth =
  | { ok: true; message: ChannelMessage; place: (() => void) | null }
  | { ok: false; status: 401; code: "keyholder-auth" }
  | { ok: false; status: 503; code: "keyholder-busy"; holder: string; counted: boolean };

const REFUSED = { ok: false, status: 401, code: "keyholder-auth" } as const;

function decodeHeader(value: string | undefined): Buffer | null {
  if (value === undefined || value.length > MAX_HEADER_BYTES || !/^[A-Za-z0-9+/]+={0,2}$/.test(value)) return null;
  return Buffer.from(value, "base64");
}

/** Every check that needs no process, in the order of 16.14 4d-1; null when the message may reach `ssh-keygen`. */
function precheck(gate: ChannelGate, request: ChannelRequest, bytes: Buffer): { message: ChannelMessage; authKey: SshPublicKey } | null {
  let raw: unknown;
  try {
    raw = JSON.parse(bytes.toString("utf8"));
  } catch (error) {
    if (error instanceof SyntaxError) return null;
    throw error;
  }
  const parsed = ChannelMessage.safeParse(raw);
  if (!parsed.success || canonicalJson(parsed.data) !== bytes.toString("utf8")) return null;
  const message = parsed.data;
  if (message.instance !== gate.instance || message.method !== request.method || message.path !== request.path) return null;
  if (request.body !== null && message.body_sha256 !== sha256Hex(request.body)) return null;
  const holder = gate.holder(message.holder);
  if (holder === undefined || holder.revoked) return null;
  const at = Date.parse(message.at);
  if (Math.abs(gate.now().getTime() - at) > FUTURE_SKEW_MS || at < gate.startedAt.getTime()) return null;
  if (gate.nonces.has(message.nonce)) return null;
  return { message, authKey: holder.auth_key };
}

/** The holder's `auth_key` stands in no chain and signed `bytes` under the channel's namespace. */
async function signatureHolds(gate: ChannelGate, authKey: SshPublicKey, bytes: Buffer, signature: Buffer): Promise<boolean> {
  // Reading every chain costs more than the checks before it, so it comes last, still before any process.
  if (gate.chainKeys().has(sshKeyBlob(authKey).toString("base64"))) return false;
  const verified = await gate.verify({ keygen: gate.keygen, namespace: SEALED_CHANNEL_NAMESPACE, message: bytes, signature: signature.toString("utf8"), signers: [authKey] });
  return verified.ok;
}

/**
 * Authenticates one channel request. An unknown, revoked, stale, replayed or wrongly signed holder gets the same
 * `keyholder-auth`. Only a message that passed every other check reaches a place for its signature (#424): from the
 * address its holder last authenticated from the holder's place of `budget`, as before; from any other address a place
 * of `strangers`, and the holder's place only once the signature holds, so a sender elsewhere never holds it. With
 * `keep` an authenticated request keeps the holder's place for the `ssh-keygen` of its own body (an outcome or a
 * report, 4g-3) and gives it back through `place`; otherwise it is given back here.
 */
export async function authenticateChannel(gate: ChannelGate, request: ChannelRequest, keep = false): Promise<ChannelAuth> {
  const bytes = decodeHeader(request.message);
  const signature = decodeHeader(request.signature);
  if (bytes === null || signature === null) return REFUSED;
  const checked = precheck(gate, request, bytes);
  if (checked === null) return REFUSED;
  const holder = checked.message.holder;
  const own = request.atKnownPeer(holder);
  const check = own ? gate.budget.acquire(holder) : gate.strangers.acquire(request.peer);
  if (check === null) return { ok: false, status: 503, code: "keyholder-busy", holder, counted: own };
  let holds = false;
  try {
    holds = await signatureHolds(gate, checked.authKey, bytes, signature);
  } finally {
    if (!own || !holds) check();
  }
  if (!holds) return REFUSED;
  // From here on nothing awaits: an equal message checked beside this one from another address meets the nonce here.
  const release = own ? check : gate.budget.acquire(holder);
  if (release === null) return { ok: false, status: 503, code: "keyholder-busy", holder, counted: true };
  let kept = false;
  try {
    if (gate.nonces.has(checked.message.nonce)) return REFUSED;
    gate.nonces.take(checked.message.nonce, new Date(checked.message.at), gate.now());
    kept = keep;
  } finally {
    if (!kept) release();
  }
  return { ok: true, message: checked.message, place: kept ? release : null };
}

/** The body of `POST /keyholder/v1/hello` (proposed): the holder's machine id, a random value per process, its `state_id`. */
export const ChannelHello = z
  .object({
    machine: z.string().regex(/^[\x21-\x7e]{1,128}$/),
    process: z.string().regex(/^[0-9a-f]{32}$/),
    // `off` while the holder's `identity` or `age` fails its check (16.14 4e-2): doctor `sealed-holder-verify-off`.
    verify: z.enum(["on", "off"]),
    // `integrity_gate` of the holder's file (16.16 4f-1e-2b-2 point 4): required, so host and holder are updated
    // together, as for `verify` (decided by the coordinator, 2026-11-17); doctor `sealed-holder-integrity`.
    integrity: z.enum(["on", "off"]),
    // Whether the holder made its wiring of release (16.18 4i-6c, w21): required as `integrity` is (k3, decided by the
    // coordinator, 2026-11-18); doctor `sealed-holder-release`.
    release: z.enum(["on", "off"]),
    // The journal's head with the `state_id` (16.18 4i-4, S7): required, so host and holder are updated together (c2,
    // decided by the coordinator, 2026-11-18).
    ...JournalHead.shape,
  })
  .strict();
export type ChannelHello = z.infer<typeof ChannelHello>;

/** A signed statement as the host stored it: its bytes and the armored signature, never re-encoded. */
const Verbatim = z.object({ statement: z.string().min(1).max(65_536), signature: z.string().min(1).max(4096) }).strict();

/**
 * The stored `SealedResealMap`s of a version verbatim, from generation 1 to the served blob in generation order, empty
 * for generation 1 (16.19 4j-2, j8): required in `VerifyTask` and `ReleaseTask`, so host and holder change together.
 * The holder checks each with the signer's `signing_key`; the host's word is only which maps it serves.
 */
const Maps = z.array(Verbatim);

/**
 * The answer of `GET /keyholder/v1/verify` (16.14 4e-1, proposed form): one blob of the holder's chains without its
 * `full` attestation, with the fields of P6 as the host stores them in `sealed_entry`, `sealed_version`, row `seq` 1 and
 * `sealed_blob`. `fields` is the host's word; the holder compares it with the envelope it decrypted itself. `maps` is
 * the chain from generation 1 to the served blob (16.19 4j-2).
 */
export const VerifyTask = z
  .object({
    scope: ScopeName,
    sid: Sid,
    n: N,
    tier: z.enum(["standard", "strict"]),
    epoch: z.number().int().min(1),
    blob_sha256: Sha256,
    blob: z.string().regex(/^[A-Za-z0-9+/]+={0,2}$/),
    fields: z
      .object({
        v: z.literal(1),
        scope: ScopeName,
        sid: Sid,
        version: N,
        kind: SealedKind,
        form: z.enum(["value", "document"]),
        subject: Subject,
        media_type: MediaType.nullable(),
        valid_until: Day.nullable(),
        document_date: Day.nullable(),
        size_bucket: z.number().int().positive(),
      })
      .strict(),
    // The version's `SealedDates` verbatim from `sealed_version_dates`, null without a row (16.14 4e-1b); the holder checks it in 4e-2.
    dates: z.object({ statement: z.string().min(1).max(4096), signature: z.string().min(1).max(4096) }).strict().nullable(),
    maps: Maps,
  })
  .strict();
export type VerifyTask = z.infer<typeof VerifyTask>;

/**
 * A ref of `skip` (16.14 4e-2): `<scope>/<sid>@<n>`, a bounded form of `SealedRef` (a sid of 4 to 12 digits, an `n` of 1
 * to 9 digits without a leading zero), so a query has a bounded length.
 */
const SKIP_REF = /^([a-z][a-z0-9-]{1,39})\/(s\d{4,12})@([1-9]\d{0,8})$/;
export const MAX_SKIP_REFS = 16;
export const VERIFY_PATH = "/keyholder/v1/verify";
/**
 * The header of a `200` of `verify` naming its task in the form of a `skip` ref, so a holder that cannot read the answer
 * still knows which ref to pass over (5g, decided by the coordinator, 2026-11-17).
 */
export const VERIFY_REF_HEADER = "x-groundnote-verify-ref";

/**
 * Room in a `verify` answer beside the blob's base64 (5g): `dates` holds two strings of at most 4096 characters, each
 * character at most 6 bytes as a JSON escape (`\uXXXX`), so 48 KiB; the other fields are bounded names, ids and days
 * the host writes, together under 1 KiB. 64 KiB covers both.
 */
export const VERIFY_TASK_OVERHEAD = 64 * 1024;

/**
 * The longest `verify` answer a host of `max_document_bytes` = `maxDocument` serves: the largest client blob
 * (`clientBlobLimit`) as base64, 4 × ⌈bytes / 3⌉, plus `VERIFY_TASK_OVERHEAD`. A host's own blob of such a document has
 * fewer stanzas than the header allowance and stays below it.
 */
export function verifyAnswerLimit(maxDocument: number): number {
  return 4 * Math.ceil(clientBlobLimit(maxDocument) / 3) + VERIFY_TASK_OVERHEAD;
}

export interface SkipRef {
  scope: string;
  sid: string;
  n: number;
}

/** A ref in the form of `skip`, `<scope>/<sid>@<n>`. */
export function skipRefText(ref: SkipRef): string {
  return `${ref.scope}/${ref.sid}@${String(ref.n)}`;
}

/** One ref of `skip` or of `VERIFY_REF_HEADER`; undefined out of form. */
export function parseSkipRef(text: string): SkipRef | undefined {
  const [, scope, sid, n] = SKIP_REF.exec(text) ?? [];
  return scope === undefined || sid === undefined || n === undefined ? undefined : { scope, sid, n: Number(n) };
}

/**
 * The query of `verify`: none, or exactly one `skip` with 1 to `MAX_SKIP_REFS` refs and no other parameter. A check of
 * form only (S10): a well-formed ref of a scope the holder has no chain in is ignored by the caller, not refused.
 */
export function parseVerifySkip(search: string): { ok: true; refs: SkipRef[] } | { ok: false } {
  const params = [...new URLSearchParams(search)];
  if (params.length === 0) return { ok: true, refs: [] };
  const [only] = params;
  if (params.length !== 1 || only?.[0] !== "skip") return { ok: false };
  const parts = only[1].split(",");
  if (parts.length > MAX_SKIP_REFS) return { ok: false };
  const refs: SkipRef[] = [];
  for (const part of parts) {
    const ref = parseSkipRef(part);
    if (ref === undefined) return { ok: false };
    refs.push(ref);
  }
  return { ok: true, refs };
}

/** The path the holder signs and requests: `skip` only when it defers a blob. */
export function verifyPath(refs: readonly SkipRef[]): string {
  return refs.length === 0 ? VERIFY_PATH : `${VERIFY_PATH}?skip=${refs.map(skipRefText).join(",")}`;
}

/** The body of `POST /keyholder/v1/attestations` (proposed): a `SealedAttest` as signed and the holder's armored signature. */
export const AttestationBody = z.object({ statement: z.string().min(1).max(4096), signature: z.string().min(1).max(4096) }).strict();
export type AttestationBody = z.infer<typeof AttestationBody>;

/** Its answer: what was attested, and whether this request stored it (false: the same bytes were stored before). */
export const AttestationAnswer = z
  .object({ scope: ScopeName, sid: Sid, n: N, verify_kind: z.enum(["structural", "full"]), ok: z.boolean(), stored: z.boolean() })
  .strict();
export type AttestationAnswer = z.infer<typeof AttestationAnswer>;

/** The longest `wait` of `GET /keyholder/v1/requests`, in seconds; well inside the idle time of 60 s (16.14 4d-1, D430). */
export const REQUEST_WAIT_CEILING_S = 30;
export const REQUESTS_PATH = "/keyholder/v1/requests";
export const OUTCOMES_PATH = "/keyholder/v1/outcomes";
export const REPORTS_PATH = "/keyholder/v1/deliveries";
/** a6: the host marks a request `expired` only 5 minutes after `expires_at`, so a holder's late answer still finds it open. */
export const EXPIRY_GRACE_MS = 5 * 60 * 1000;
/** b3: a request stays open until the earlier of the operation's `not_after` and 5 minutes after it was made. */
export const REQUEST_TTL_MS = 5 * 60 * 1000;

/**
 * The answer of `GET /keyholder/v1/requests` (16.14 4g, 16.17 4g-3): one request, handed to the always-on holder of the
 * served blob's epoch. `asked` is the ref as stored (R9), `ref` the version the outcome names; the host's `n` is never the
 * holder's word: it checks `n` against the signed operation it gets verbatim (condition for 4i). `requester` is what the
 * host asserts, `expires_at` the earlier of `not_after` and the request plus 5 minutes (b3), after which the holder
 * refuses (a6, condition for 4i). `confirmation` is the signer's `SealedConfirm` with the greatest `at`, `revocations`
 * those of the operation, both verbatim; `dates` the version's `SealedDates` verbatim or null, beside its two columns;
 * `maps` the chain from generation 1 to the served blob (16.19 4j-2).
 */
export const ReleaseTask = z
  .object({
    scope: ScopeName,
    release_id: ReleaseId,
    asked: SealedRef,
    ref: SealedVersionRef,
    n: N,
    op: OpId,
    sink: Sink,
    requester: z.object({ grant: GrantId, asserted_by: z.literal("host") }).strict(),
    requested_at: Instant,
    expires_at: Instant,
    tier: z.enum(["standard", "strict"]),
    epoch: z.number().int().min(1),
    blob_sha256: Sha256,
    blob: z.string().regex(/^[A-Za-z0-9+/]+={0,2}$/),
    operation: Verbatim,
    revocations: z.array(Verbatim.extend({ received_at: Instant })),
    confirmation: Verbatim.nullable(),
    valid_until: Day.nullable(),
    document_date: Day.nullable(),
    dates: Verbatim.nullable(),
    maps: Maps,
  })
  .strict();
export type ReleaseTask = z.infer<typeof ReleaseTask>;

/** The sub-paths of a re-seal run (16.14 4j, 16.19 4j-1): start, one blob post per item, end. */
export const RESEAL_START_PATH = "/keyholder/v1/reseal/start";
export const RESEAL_BLOB_PATH = "/keyholder/v1/reseal/blob";
export const RESEAL_END_PATH = "/keyholder/v1/reseal/end";
/** The namespaces of the re-seal statements (16.4): the host stores them, the holder checks the maps it is served. */
export const RESEAL_START = "groundnote-sealed-reseal-start";
export const RESEAL_MAP = "groundnote-sealed-reseal-map";
export const RESEAL_END = "groundnote-sealed-reseal-end";

/**
 * One item of a re-seal run (16.19 j4): a current `standard` blob of an epoch below the run's that the run's holder is
 * named in, with its two columns, its `SealedDates` verbatim or null, and the stored maps verbatim from generation 1 to
 * this blob, empty for generation 1 (4e-1b).
 */
export const ResealItem = z
  .object({
    scope: ScopeName,
    sid: Sid,
    n: N,
    epoch: z.number().int().min(1),
    blob_sha256: Sha256,
    blob: z.string().regex(/^[A-Za-z0-9+/]+={0,2}$/),
    valid_until: Day.nullable(),
    document_date: Day.nullable(),
    dates: Verbatim.nullable(),
    maps: Maps,
  })
  .strict();
export type ResealItem = z.infer<typeof ResealItem>;

/** The answer of `start` and of every `blob` post: whether this request stored, and the next item or null (j4). */
export const ResealAnswer = z.object({ run: ResealRunId, stored: z.boolean(), next: ResealItem.nullable() }).strict();
export type ResealAnswer = z.infer<typeof ResealAnswer>;

/** The answer of `end`. */
export const ResealEndAnswer = z.object({ run: ResealRunId, stored: z.boolean() }).strict();

/**
 * A `blob` post without an upload (j4): the item the holder skipped and its code, so the run's next answer passes over
 * it. The host keeps it in memory for the run only and stores nothing.
 */
export const ResealSkip = z
  .object({ run: ResealRunId, scope: ScopeName, sid: Sid, n: N, code: z.string().regex(/^[a-z][a-z0-9-]{1,63}$/) })
  .strict();
export type ResealSkip = z.infer<typeof ResealSkip>;

/**
 * The body of `POST /keyholder/v1/outcomes` and `/deliveries`: a `SealedReleaseOutcome` or `SealedDelivery` as signed and
 * the holder's armored signature. Strict, so a plaintext part beside it is refused until 4g-4 brings its frame.
 */
export const SignedBody = AttestationBody;

/** What the host knows of a holder from the channel, in memory only; `keyholder list` shows it. */
export interface HolderPresence {
  holder: string;
  last_contact: string;
  peer: string | null;
  machine: string | null;
  process: string | null;
  state_id: string | null;
  verify: ChannelHello["verify"] | null;
  integrity: ChannelHello["integrity"] | null;
  release: ChannelHello["release"] | null;
}

/** Process values that alternate within this span mean two processes run as one holder (16.14 4d-1, R17). */
export const DUPLICATE_WINDOW_MS = 15 * 60_000;
/** The span over which `503 keyholder-busy` refusals of a holder are counted for doctor (#417, D462). */
export const BUSY_WINDOW_MS = 24 * 60 * 60_000;
/** One counter per hour: the window is the current hour and the 23 before it. */
export const BUSY_BUCKET_MS = 60 * 60_000;
const BUSY_BUCKETS = BUSY_WINDOW_MS / BUSY_BUCKET_MS;

/**
 * Where a `503 keyholder-busy` came from (#417, D462): `window` is a refusal of the channel check or of the attestation's
 * second place, which the long poll's window can cause; `second-poll` a second open long poll of a holder that passed the
 * channel check, which no window causes.
 */
export type BusyKind = "window" | "second-poll";

/**
 * A holder's refusals within `BUSY_WINDOW_MS`: `window` in hours without a re-seal request of the holder, `reseal` in
 * hours with one (a re-seal meets the window at nearly every poll start), `second_poll` apart.
 */
export interface BusyCount {
  window: number;
  reseal: number;
  second_poll: number;
}

interface BusyBucket {
  hour: number;
  window: number;
  second_poll: number;
  reseal: boolean;
}

const hourOf = (now: Date): number => Math.floor(now.getTime() / BUSY_BUCKET_MS);

/**
 * Per holder: last contact, peer address and its last hello; the changes of its `process` value for `duplicate`; its
 * `503 keyholder-busy` refusals and re-seal requests in hourly buckets over `BUSY_WINDOW_MS`, in memory since the
 * service started. A refusal costs O(1) and a holder at most `BUSY_BUCKETS` buckets; only holders the channel check
 * knows and that are not revoked are counted.
 */
export class ChannelPresence {
  private readonly current = new Map<string, HolderPresence>();
  private readonly changes = new Map<string, { process: string; at: number }[]>();
  private readonly buckets = new Map<string, BusyBucket[]>();

  /** A refusal `503 keyholder-busy` of a message naming `holder`. */
  busy(holder: string, now: Date, kind: BusyKind): void {
    const bucket = this.bucket(holder, now);
    if (kind === "window") bucket.window += 1;
    else bucket.second_poll += 1;
  }

  /**
   * Whether `peer` is the address `holder` last authenticated from: a refusal before the signature is the holder's own
   * only from there (#424); from any other address it may be a stranger's who copied the holder's id.
   */
  atKnownPeer(holder: string, peer: string | null): boolean {
    const known = this.current.get(holder)?.peer ?? null;
    return known !== null && peer !== null && peerKeys(known).address === peerKeys(peer).address;
  }

  /** An authenticated re-seal request of `holder`: its hour's window refusals count as the re-seal's. */
  resealing(holder: string, now: Date): void {
    this.bucket(holder, now).reseal = true;
  }

  busyCount(holder: string, now: Date): BusyCount {
    const since = hourOf(now) - BUSY_BUCKETS;
    const count: BusyCount = { window: 0, reseal: 0, second_poll: 0 };
    for (const bucket of this.buckets.get(holder) ?? []) {
      if (bucket.hour <= since) continue;
      if (bucket.reseal) count.reseal += bucket.window;
      else count.window += bucket.window;
      count.second_poll += bucket.second_poll;
    }
    return count;
  }

  /** The buckets kept over every holder: the memory bound of R4, at most `BUSY_BUCKETS` per holder ever counted. */
  busyBuckets(): number {
    let kept = 0;
    for (const buckets of this.buckets.values()) kept += buckets.length;
    return kept;
  }

  /** The bucket of `now`'s hour, which replaces the one 24 hours before it. */
  private bucket(holder: string, now: Date): BusyBucket {
    const hour = hourOf(now);
    const kept = this.buckets.get(holder) ?? Array.from({ length: BUSY_BUCKETS }, () => ({ hour: -1, window: 0, second_poll: 0, reseal: false }));
    this.buckets.set(holder, kept);
    const index = hour % BUSY_BUCKETS;
    const found = kept[index];
    if (found?.hour === hour) return found;
    const fresh = { hour, window: 0, second_poll: 0, reseal: false };
    kept[index] = fresh;
    return fresh;
  }

  contact(holder: string, peer: string | null, now: Date): void {
    const known = this.current.get(holder);
    this.current.set(holder, { holder, last_contact: now.toISOString(), peer, machine: known?.machine ?? null, process: known?.process ?? null, state_id: known?.state_id ?? null, verify: known?.verify ?? null, integrity: known?.integrity ?? null, release: known?.release ?? null });
  }

  hello(holder: string, hello: ChannelHello, peer: string | null, now: Date): void {
    this.current.set(holder, { holder, last_contact: now.toISOString(), peer, machine: hello.machine, process: hello.process, state_id: hello.state_id, verify: hello.verify, integrity: hello.integrity, release: hello.release });
    const window = this.window(holder, now);
    if (window.at(-1)?.process !== hello.process) window.push({ process: hello.process, at: now.getTime() });
    this.changes.set(holder, window);
  }

  /** The changes within the window and the one before it, which was the value in force when the window began. */
  private window(holder: string, now: Date): { process: string; at: number }[] {
    const since = now.getTime() - DUPLICATE_WINDOW_MS;
    const changes = this.changes.get(holder) ?? [];
    const before = changes.findLast((change) => change.at < since);
    const kept = changes.filter((change) => change.at >= since);
    return before === undefined ? kept : [before, ...kept];
  }

  list(): HolderPresence[] {
    return [...this.current.values()].sort((a, b) => a.holder.localeCompare(b.holder));
  }

  /**
   * An older `process` value came back after a newer one within the window: two processes with a `state_dir` each run
   * as one holder. A restart brings a new value and never the old one back, so it does not count.
   */
  duplicate(holder: string, now: Date): boolean {
    // Equal neighbours are never recorded twice, so any repeated value reappeared after another one.
    const values = this.window(holder, now).map((change) => change.process);
    return new Set(values).size < values.length;
  }
}

/** The host as `sealed-holder-same-machine` compares it: its own addresses and its machine id (16.14 4d-1, F3). */
export interface HostFacts {
  addresses: readonly string[];
  machine: string | null;
}

export type SameMachineSignal = "peer-loopback" | "peer-own-address" | "machine-id";

/** The signal that host and holder share a machine, or null; a warning only, and blind behind Docker's gateway (F3). */
export function sameMachineSignal(presence: HolderPresence, host: HostFacts): SameMachineSignal | null {
  const peer = presence.peer?.replace(/^::ffff:/, "") ?? null;
  if (peer !== null && isIP(peer) !== 0) {
    const loopback = new BlockList();
    loopback.addSubnet("127.0.0.0", 8, "ipv4");
    loopback.addAddress("::1", "ipv6");
    if (loopback.check(peer, isIP(peer) === 4 ? "ipv4" : "ipv6")) return "peer-loopback";
    if (host.addresses.includes(peer)) return "peer-own-address";
  }
  if (host.machine !== null && presence.machine === host.machine) return "machine-id";
  return null;
}

/** The channel as the service runs it: off without `sealed.channel`, closed without a readable TLS key (D439). */
export type ChannelStatus = { state: "off" } | { state: "closed"; code: string } | { state: "open"; listen: string; spki_sha256: string; not_after: string };

/** What `keyholder list` and doctor see of the channel. */
export interface KeyholderChannelView {
  status: ChannelStatus;
  presence: ChannelPresence;
  host: HostFacts;
}
