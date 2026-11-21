import { randomBytes } from "node:crypto";
import { request } from "node:http";
import { isIP } from "node:net";
import { connect, type TLSSocket } from "node:tls";
import { canonicalJson } from "../sealed/chain.js";
import { MAX_DOCUMENT_BYTES } from "../config/sealed.js";
import { CHANNEL_MESSAGE_HEADER, CHANNEL_SIGNATURE_HEADER, REQUESTS_PATH, sha256Hex, VERIFY_REF_HEADER, verifyAnswerLimit, type ChannelMessage } from "../sealed/channel.js";
import { SEALED_CHANNEL_NAMESPACE, sshSign } from "../sealed/ssh-signature.js";
import { channelAddress, HolderError, type HolderConfig } from "./config.js";
import { SerialWriter } from "./state.js";

/**
 * The holder's side of the key-holder channel (docs/architecture.md §16.9, §16.14 4d-1, 4d-2). The host is pinned by
 * the SHA-256 of the SPKI DER of the certificate it shows, as `keyholder channel init` prints it, never by a CA or by
 * `getPeerCertificate().pubkey`; with another pin the socket is destroyed before a byte of the request is written
 * (fail-closed, `sealed-channel-key-mismatch`). Every request is a `ChannelMessage` signed with the `auth_key` under
 * `groundnote-sealed-channel`.
 */

const CONNECT_TIMEOUT_MS = 15_000;
const SIGN_TIMEOUT_MS = 15_000;
/**
 * The whole of one request, from the signature to the last byte of the answer (S2 of the 4d-2 review): the long poll
 * of 4g waits up to 30 s for a request, and 15 s more cover signature, handshake and answer. Without it a host that
 * sends one byte at a time would hold the poll as long as it likes.
 */
export const REQUEST_DEADLINE_MS = 45_000;
/** The longest answer of `hello`, `chains`, `integrity`, `attestations` and the relay of revocations; the answer of `chains` for every scope of a holder stays far below this. */
export const CHANNEL_ANSWER_BYTES = 8 * 1024 * 1024;
/**
 * The longest `verify` answer the holder reads: one for a document of the ceiling of `max_document_bytes`, which every
 * host's `max_document_bytes` stays at or below, so the holder needs no value of the host's config (5g, decided by the
 * coordinator, 2026-11-17). Only `verify` asks with it (S4 of its security review).
 */
export const VERIFY_ANSWER_BYTES = verifyAnswerLimit(MAX_DOCUMENT_BYTES);

function deadlineError(ms: number): HolderError {
  return new HolderError("sealed-holder-channel-failed", `no complete answer from the host within ${String(ms)} ms`);
}

/** Opens TLS 1.3 to the host and resolves only when the certificate's SPKI pin equals `pin`. */
export function pinnedConnect(input: { host: string; port: number; pin: string; timeoutMs?: number; signal?: AbortSignal }): Promise<TLSSocket> {
  return new Promise((done, fail) => {
    const socket = connect({ host: input.host, port: input.port, ...(isIP(input.host) === 0 ? { servername: input.host } : {}), rejectUnauthorized: false, minVersion: "TLSv1.3" });
    const onHandshakeTimeout = (): void => {
      socket.destroy(new HolderError("sealed-holder-channel-failed", "the host did not complete the TLS handshake in time"));
    };
    socket.setTimeout(input.timeoutMs ?? CONNECT_TIMEOUT_MS, onHandshakeTimeout);
    const onAbort = (): void => {
      socket.destroy(input.signal?.reason instanceof HolderError ? input.signal.reason : new HolderError("sealed-holder-channel-failed", "the request was cut"));
    };
    input.signal?.addEventListener("abort", onAbort, { once: true });
    socket.once("close", () => input.signal?.removeEventListener("abort", onAbort));
    socket.once("error", (error: Error) => {
      fail(error instanceof HolderError ? error : new HolderError("sealed-holder-channel-failed", `no TLS connection to the host (${"code" in error ? String(error.code) : error.name})`));
    });
    socket.once("secureConnect", () => {
      const cert = socket.getPeerX509Certificate();
      const seen = cert === undefined ? null : sha256Hex(cert.publicKey.export({ type: "spki", format: "der" }));
      if (seen !== input.pin) {
        socket.destroy();
        fail(new HolderError("sealed-channel-key-mismatch", "the host's channel key is not the one pinned in the holder's file; nothing was sent"));
        return;
      }
      // The listener goes with the timer: a later idle timer on this socket must not end it as a handshake.
      socket.setTimeout(0);
      socket.removeListener("timeout", onHandshakeTimeout);
      input.signal?.removeEventListener("abort", onAbort);
      done(socket);
    });
  });
}

export interface ChannelAnswer {
  status: number;
  body: unknown;
  /**
   * Set when an answer that named its task in `VERIFY_REF_HEADER` was not read to its end (5g): `bound` when it passed
   * the request's bound, `slow` when the deadline or the idle timeout cut it. `body` is null and `verifyRef` is the
   * header as sent. Without the header, or for a request other than `verify`, such an answer fails the request.
   */
  unread?: { verifyRef: string; reason: UnreadReason };
}

export type UnreadReason = "bound" | "slow";

export interface HolderClientDeps {
  config: HolderConfig;
  /** The checked absolute path of `ssh-keygen` (`trustedSshKeygen`). */
  keygen: string;
  /** What `ssh-keygen -Y sign` gets: `HOME` and the agent socket, nothing else. */
  signEnv: { HOME: string; SSH_AUTH_SOCK?: string };
  now: () => Date;
  /** `REQUEST_DEADLINE_MS`; a test shortens it. */
  deadlineMs?: number;
  /** The idle timeout of a request, `CONNECT_TIMEOUT_MS`; a test shortens it. */
  idleMs?: number;
}

/**
 * How one request reads its answer: at most `maxBytes`, and whether an answer named in `VERIFY_REF_HEADER` and not read
 * to its end comes back as `unread` (only `verify`, 5g) or fails the request.
 */
export interface AnswerRead {
  maxBytes: number;
  unread: boolean;
}

/** `hello`, `chains`, `integrity`, `attestations` and the relay of revocations: 8 MiB, an answer cut short fails. */
export const CHANNEL_ANSWER: AnswerRead = { maxBytes: CHANNEL_ANSWER_BYTES, unread: false };
/** `verify` alone (S4 and point 2 of the security reviews of 5g, decided by the coordinator, 2026-11-17). */
export const VERIFY_ANSWER: AnswerRead = { maxBytes: VERIFY_ANSWER_BYTES, unread: true };
/**
 * The answers of the re-seal paths `start` and `blob` (16.19 4j-3): an item carries a blob as a `verify` task does, with
 * fewer fields beside it, so it takes the bound of `verify`, derived from the ceiling of `max_document_bytes` as the host
 * derives the upload's (4j-1); `CHANNEL_ANSWER` would refuse a large document. An answer cut short fails.
 */
export const RESEAL_ANSWER: AnswerRead = { maxBytes: VERIFY_ANSWER_BYTES, unread: false };

function bodyOf(raw: Buffer): unknown {
  if (raw.length === 0) return null;
  try {
    return JSON.parse(raw.toString("utf8"));
  } catch (error) {
    if (error instanceof SyntaxError) return null;
    throw error;
  }
}

/** One request as `within` takes it. */
interface Timed {
  method: "GET" | "POST";
  path: string;
  bytes: Buffer;
  contentType: string | null;
  signal: AbortSignal | undefined;
  answer: AnswerRead;
}

/** The long poll of 4g, a `GET`: the host holds no place of its `SpawnBudget` while it waits for a request. */
function placeless(input: Pick<Timed, "method" | "path">): boolean {
  return input.method === "GET" && (input.path === REQUESTS_PATH || input.path.startsWith(`${REQUESTS_PATH}?`));
}

export class HolderClient {
  /**
   * The holder's one place on the host (#417, D462): the host checks one message of a holder at a time and answers a
   * second `503 keyholder-busy`, so each request of this client holds this place from its signature to the last byte of
   * its answer, and `run` makes one client. The long poll alone waits for the place without holding it: the host holds
   * none while it waits, and the round must not wait up to 30 s behind it. Nothing that holds the place waits for another
   * queue: the head of a hello or a poll is read before the request comes here.
   */
  private readonly place = new SerialWriter();

  constructor(private readonly deps: HolderClientDeps) {}

  /** The signed message of one request, canonical, as the host checks it (16.14 4d-1). */
  async signed(method: "GET" | "POST", path: string, body: Buffer): Promise<{ message: string; signature: string }> {
    const message: ChannelMessage = {
      v: 1,
      instance: this.deps.config.instance,
      holder: this.deps.config.holder,
      method,
      path,
      body_sha256: sha256Hex(body),
      at: this.deps.now().toISOString(),
      nonce: randomBytes(32).toString("hex"),
    };
    const text = canonicalJson(message);
    const signed = await sshSign({ keygen: this.deps.keygen, keyFile: this.deps.config.auth_key, namespace: SEALED_CHANNEL_NAMESPACE, bytes: Buffer.from(text, "utf8"), env: this.deps.signEnv, timeoutMs: SIGN_TIMEOUT_MS });
    if (!signed.ok) throw new HolderError("sealed-holder-channel-failed", signed.started ? `ssh-keygen -Y sign exited with ${String(signed.exit)}` : "ssh-keygen could not be started");
    return { message: text, signature: signed.signature };
  }

  /**
   * One request within `REQUEST_DEADLINE_MS` in all; past it, or when `signal` (the run's end, R2) aborts, the socket
   * goes and the request fails. `answer` bounds the answer: `CHANNEL_ANSWER` unless the caller is `verify` (S4 of the 5g
   * security review). With `answer.unread`, an answer that named its task in `VERIFY_REF_HEADER` and then passed the
   * bound, the deadline or the idle timeout is not read further but returned as `unread` (5g).
   */
  async request(method: "GET" | "POST", path: string, body?: unknown, signal?: AbortSignal, answer: AnswerRead = CHANNEL_ANSWER): Promise<ChannelAnswer> {
    const bytes = body === undefined ? Buffer.alloc(0) : Buffer.from(JSON.stringify(body), "utf8");
    return this.within({ method, path, bytes, contentType: body === undefined ? null : "application/json", signal, answer });
  }

  /**
   * One `POST` of `frame` as it is, a JSON head, a newline and a raw part (16.17 4g-4, a7), within the same deadline as
   * `request`. The bytes are never copied into a string; the caller owns `frame` and zeroes it once this settled. When
   * `signal` (the run's end, 16.18 4i-6a w25) aborts, the socket goes and the request fails, as in `request`. `answer`
   * bounds the answer as there (`RESEAL_ANSWER` for a re-seal upload).
   */
  postFrame(path: string, frame: Buffer, signal?: AbortSignal, answer: AnswerRead = CHANNEL_ANSWER): Promise<ChannelAnswer> {
    return this.within({ method: "POST", path, bytes: frame, contentType: "application/octet-stream", signal, answer });
  }

  /** One request in the place, or after it for the long poll; the deadline counts from when it is this request's turn. */
  private async within(input: Timed): Promise<ChannelAnswer> {
    if (!placeless(input)) return this.place.run(() => this.timed(input));
    await this.place.run(() => undefined);
    return this.timed(input);
  }

  private async timed(input: Timed): Promise<ChannelAnswer> {
    const { signal, ...rest } = input;
    // A request whose run ended while it waited for the place spawns no `ssh-keygen` (S3 of the #422 review).
    if (signal?.aborted === true) throw signal.reason;
    const ms = this.deps.deadlineMs ?? REQUEST_DEADLINE_MS;
    const cut = new AbortController();
    const timer = setTimeout(() => {
      cut.abort(deadlineError(ms));
    }, ms);
    try {
      return await this.exchange({ ...rest, signal: signal === undefined ? cut.signal : AbortSignal.any([cut.signal, signal]), deadline: cut.signal });
    } finally {
      clearTimeout(timer);
    }
  }

  private async exchange(input: { method: "GET" | "POST"; path: string; bytes: Buffer; contentType: string | null; signal: AbortSignal; deadline: AbortSignal; answer: AnswerRead }): Promise<ChannelAnswer> {
    const { method, path, bytes, contentType, signal, deadline, answer } = input;
    const limit = answer.maxBytes;
    const { message, signature } = await this.signed(method, path, bytes);
    if (signal.aborted) throw signal.reason;
    const address = channelAddress(this.deps.config);
    const socket = await pinnedConnect({ ...address, pin: this.deps.config.host.channel_spki_sha256, signal });
    return new Promise((resolve, reject) => {
      // Settled once, and only then does the abort listener go: until then the deadline and the run's end settle it,
      // whatever the socket does (S1 of the #422 review: a `101` destroyed the socket without `response` or `error`).
      let settled = false;
      const settle = (): void => {
        settled = true;
        signal.removeEventListener("abort", onAbort);
      };
      const done = (result: ChannelAnswer): void => {
        settle();
        resolve(result);
      };
      const fail = (error: unknown): void => {
        settle();
        reject(error instanceof Error ? error : new HolderError("sealed-holder-channel-failed", "the request failed"));
      };
      const headers: Record<string, string> = {
        [CHANNEL_MESSAGE_HEADER]: Buffer.from(message, "utf8").toString("base64"),
        [CHANNEL_SIGNATURE_HEADER]: Buffer.from(signature, "utf8").toString("base64"),
        "content-length": String(bytes.length),
        ...(contentType === null ? {} : { "content-type": contentType }),
      };
      // The task a `verify` answer named before its body, with the answer's status; set once the head of the answer is in.
      let named: { verifyRef: string; status: number } | null = null;
      const req = request({ host: address.host, port: address.port, method, path, headers, createConnection: () => socket, timeout: this.deps.idleMs ?? CONNECT_TIMEOUT_MS }, (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        const verifyRef = res.headers[VERIFY_REF_HEADER];
        if (answer.unread && typeof verifyRef === "string") named = { verifyRef, status: res.statusCode ?? 0 };
        res.on("data", (chunk: Buffer) => {
          if (size > limit) return;
          size += chunk.length;
          if (size <= limit) {
            chunks.push(chunk);
            return;
          }
          chunks.length = 0;
          if (unread("bound")) return;
          fail(new HolderError("sealed-holder-channel-failed", "the host's answer is too long"));
          req.destroy();
        });
        // A named answer whose body stalls for the idle time is `slow` (5g). Set on the socket here: the request's
        // `timeout` option does not reach a socket handed in through `createConnection` already connected.
        if (named !== null) {
          socket.setTimeout(this.deps.idleMs ?? CONNECT_TIMEOUT_MS, () => {
            unread("slow");
          });
        }
        // A response cut by `req.destroy` ends in `aborted`; once settled above this changes nothing.
        res.on("error", (error) => {
          fail(error instanceof HolderError ? error : new HolderError("sealed-holder-channel-failed", "the host's answer was cut"));
        });
        res.on("end", () => {
          // An answer over the bound was settled when it passed it; what arrived is not read.
          if (size > limit) return;
          socket.end();
          done({ status: res.statusCode ?? 0, body: bodyOf(Buffer.concat(chunks)) });
        });
      });
      // The task is named before its body: the round can pass it over in `skip` instead of asking for it again (5g).
      const unread = (reason: UnreadReason): boolean => {
        if (named === null) return false;
        done({ status: named.status, body: null, unread: { verifyRef: named.verifyRef, reason } });
        req.destroy();
        socket.destroy();
        return true;
      };
      // An idle timeout alone lets a host that drips one byte at a time hold the request; the deadline cuts it whole.
      const onAbort = (): void => {
        // Only the request's own deadline makes a named answer `slow`; the run's end and the round's budget fail it.
        if (deadline.aborted && unread("slow")) return;
        const reason = signal.reason instanceof HolderError ? signal.reason : new HolderError("sealed-holder-channel-failed", "the request was cut");
        req.destroy(reason);
        socket.destroy(reason);
        fail(reason);
      };
      signal.addEventListener("abort", onAbort, { once: true });
      // An abort between the connect and here fired no listener: settle it now, or nothing would.
      if (signal.aborted) onAbort();
      // Every end of the connection without an answer fails the request, a switch of protocols included.
      socket.once("close", () => {
        if (!settled) fail(new HolderError("sealed-holder-channel-failed", "the host closed the connection without an answer"));
      });
      req.on("upgrade", (_res, upgraded) => {
        upgraded.destroy();
        fail(new HolderError("sealed-holder-channel-failed", "the host switched protocols"));
      });
      req.on("timeout", () => {
        if (!unread("slow")) req.destroy(new HolderError("sealed-holder-channel-failed", "the host did not answer in time"));
      });
      req.on("error", (error) => {
        socket.destroy();
        fail(error instanceof HolderError ? error : new HolderError("sealed-holder-channel-failed", `the request to the host failed (${error.name})`));
      });
      req.end(bytes);
    });
  }
}

/** What the channel's queue sends: a plain request, or a frame with its part (16.17 4g-4). */
export type ChannelPort = Pick<HolderClient, "request" | "postFrame">;

/**
 * The one queue of the channel per process (16.18 4i-6b, w6): hello, the request poll of 4i-6c, the outcome's POST, the
 * frame of `caller` and the report go through it one request at a time, each with the run's signal, so an outcome in
 * flight and a hello never pass each other. `chains`, the relay, `verify`, `integrity` and the attestations stay on the
 * plain client: a decision asks the integrity gate in its own turn while a hello waits in this queue for that turn, so
 * the gate's request in this queue would wait for itself. The re-seal of 4j-3 stays on the plain client for the same
 * reason: each item holds a turn of the decisions' queue while it sends. The plain client holds one place for every request
 * of the holder, this queue's included, so none of them meets another at the host (#417).
 */
export class ChannelQueue implements ChannelPort {
  private readonly turn = new SerialWriter();

  constructor(private readonly deps: { client: ChannelPort; signal: AbortSignal }) {}

  request(method: "GET" | "POST", path: string, body?: unknown, signal?: AbortSignal, answer: AnswerRead = CHANNEL_ANSWER): Promise<ChannelAnswer> {
    return this.turn.run(() => this.deps.client.request(method, path, body, this.cut(signal), answer));
  }

  postFrame(path: string, frame: Buffer, signal?: AbortSignal): Promise<ChannelAnswer> {
    return this.turn.run(() => this.deps.client.postFrame(path, frame, this.cut(signal)));
  }

  /**
   * One request that carries a head: `head` is read in the queue's turn right before the request is sent, so nothing
   * sent before it in the queue was made after the head it carries (4i-4a, w5).
   */
  headed<H>(head: () => Promise<H>, build: (head: H) => { method: "GET" | "POST"; path: string; body?: unknown }, signal?: AbortSignal): Promise<ChannelAnswer> {
    return this.turn.run(async () => {
      const { method, path, body } = build(await head());
      return this.deps.client.request(method, path, body, this.cut(signal));
    });
  }

  private cut(signal: AbortSignal | undefined): AbortSignal {
    return signal === undefined ? this.deps.signal : AbortSignal.any([this.deps.signal, signal]);
  }
}
