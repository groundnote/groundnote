import { AuthenticationFailure, ImapFlow, type ImapFlowOptions } from "imapflow";
import type { ImapFeederConfig, ImapSecrets } from "../../config/feeders.js";
import { MAX_ANSWER_BYTES } from "../provider-http.js";

/** The largest message read, as for an answer of Gmail; a larger one is asked for its size only. */
export const MAX_RAW_MAIL_BYTES = MAX_ANSWER_BYTES;

/**
 * The few IMAP reads the Proton feeder needs (docs/memory.md §8, §11): a folder is opened with `EXAMINE`
 * and a message is read with `BODY.PEEK[]`, so nothing on the server changes, not even the `\Seen` flag.
 * The interface has no way to store flags, expunge, copy, move or append.
 */
export interface ImapSession {
  /** `EXAMINE`: the folder read-only; `uidValidity` in decimal, as the server sent it. */
  open(folder: string): Promise<{ uidValidity: string; uidNext: number }>;
  /** The UIDs above `uid` in the open folder, ascending. */
  uidsSince(uid: number): Promise<number[]>;
  /** Every UID of the open folder, ascending. */
  allUids(): Promise<number[]>;
  /**
   * The whole message by `BODY.PEEK[]`, after its `RFC822.SIZE`; null when the UID no longer exists,
   * "too-large" when it holds more than `maxBytes`, which then is never read.
   */
  fetchRaw(uid: number, maxBytes: number): Promise<Uint8Array | null | "too-large">;
  /** The paths the server marks `\Sent` (RFC 6154 SPECIAL-USE), from `LIST`: the proof of a `sent` sighting (architecture.md §17.9 S2). */
  sentFolders(): Promise<string[]>;
  close(): Promise<void>;
}

export type OpenSession = (feeder: ImapFeederConfig, secrets: ImapSecrets) => Promise<ImapSession>;

/** Codes only: a server's answer can quote a folder name or an address, so its text is never kept. */
export type ImapFailureCode = "imap-connect-failed" | "imap-auth-failed" | "imap-tls-failed" | "imap-timeout" | "imap-folder-failed" | "imap-command-failed";

export class ImapSessionError extends Error {
  constructor(readonly code: ImapFailureCode) {
    super(code);
    this.name = "ImapSessionError";
  }
}

export interface ImapTimeouts {
  connectMs: number;
  greetingMs: number;
  /** Per command, and as imapflow's socket inactivity limit. */
  commandMs: number;
}

export const IMAP_TIMEOUTS: Readonly<ImapTimeouts> = { connectMs: 15_000, greetingMs: 10_000, commandMs: 60_000 };

/**
 * The Bridge answers STARTTLS with a certificate it signed itself, which no trust store knows. Not checking
 * it is acceptable only because `ImapFeeder.host` admits nothing but 127.0.0.1, ::1 and localhost: the
 * connection never leaves the machine, so there is no path a third party could sit on. Without
 * STARTTLS (`tls: none`, a loopback test server) imapflow never upgrades and never sends the password
 * over TLS it did not ask for.
 */
export function imapOptions(feeder: ImapFeederConfig, secrets: ImapSecrets, timeouts: Readonly<ImapTimeouts> = IMAP_TIMEOUTS): ImapFlowOptions {
  const starttls = feeder.tls === "starttls";
  return {
    host: feeder.host,
    port: feeder.port,
    secure: false,
    doSTARTTLS: starttls,
    ...(starttls ? { tls: { rejectUnauthorized: false } } : {}),
    auth: { user: feeder.username, pass: secrets.password },
    logger: false,
    emitLogs: false,
    disableAutoIdle: true,
    disableCompression: true,
    connectionTimeout: timeouts.connectMs,
    greetingTimeout: timeouts.greetingMs,
    socketTimeout: timeouts.commandMs,
  };
}

function codeOf(error: unknown, fallback: ImapFailureCode): ImapFailureCode {
  if (error instanceof ImapSessionError) return error.code;
  const fields = typeof error === "object" && error !== null ? (error as Record<string, unknown>) : {};
  if (error instanceof AuthenticationFailure || fields.authenticationFailed === true || fields.serverResponseCode === "AUTHENTICATIONFAILED") return "imap-auth-failed";
  if (fields.tlsFailed === true) return "imap-tls-failed";
  if (fields.code === "ETIMEOUT" || fields.code === "ETIMEDOUT" || fields.code === "CONNECT_TIMEOUT" || fields.code === "UPGRADE_TIMEOUT" || fields.code === "GREETING_TIMEOUT") return "imap-timeout";
  return fallback;
}

/** Every command under its own deadline; on expiry the connection is dropped, so nothing answers late. */
async function bounded<T>(client: ImapFlow, ms: number, run: () => Promise<T>, fallback: ImapFailureCode): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      client.close();
      reject(new ImapSessionError("imap-timeout"));
    }, ms);
  });
  try {
    return await Promise.race([run(), expired]);
  } catch (error) {
    throw new ImapSessionError(codeOf(error, fallback));
  } finally {
    clearTimeout(timer);
  }
}

function ascending(uids: readonly number[]): number[] {
  return [...new Set(uids)].sort((a, b) => a - b);
}

export async function realSession(feeder: ImapFeederConfig, secrets: ImapSecrets, timeouts: Readonly<ImapTimeouts> = IMAP_TIMEOUTS): Promise<ImapSession> {
  const client = new ImapFlow(imapOptions(feeder, secrets, timeouts));
  // An `error` event without a listener would end the process; the failing command reports it instead.
  client.on("error", () => undefined);
  try {
    await bounded(client, timeouts.connectMs + timeouts.greetingMs, () => client.connect(), "imap-connect-failed");
  } catch (error) {
    client.close();
    throw error;
  }

  const search = async (range: string): Promise<number[]> => {
    const found = await bounded(client, timeouts.commandMs, () => client.search({ uid: range }, { uid: true }), "imap-command-failed");
    if (found === false || found === undefined) throw new ImapSessionError("imap-command-failed");
    return ascending(found);
  };

  return {
    async open(folder) {
      const box = await bounded(client, timeouts.commandMs, () => client.mailboxOpen(folder, { readOnly: true }), "imap-folder-failed");
      return { uidValidity: box.uidValidity.toString(), uidNext: box.uidNext };
    },
    async uidsSince(uid) {
      // `n:*` always names the highest UID, even below n (RFC 9051 §6.4.8), so the list is cut here.
      return (await search(`${String(uid + 1)}:*`)).filter((found) => found > uid);
    },
    allUids: () => search("1:*"),
    async sentFolders() {
      const listed = await bounded(client, timeouts.commandMs, () => client.list(), "imap-command-failed");
      // Only the server's own flag: imapflow also guesses `specialUse` from a folder name ("Sent Items", "Gesendet"),
      // which proves nothing about the folder (security review V7a, S1). Flags are case-insensitive atoms (RFC 9051 §9).
      return listed
        .filter((box) => box.specialUse === "\\Sent" && box.specialUseSource === "extension" && [...box.flags].some((flag) => flag.toLowerCase() === "\\sent"))
        .map((box) => box.path);
    },
    async fetchRaw(uid, maxBytes) {
      const sized = await bounded(client, timeouts.commandMs, () => client.fetchOne(String(uid), { uid: true, size: true }, { uid: true }), "imap-command-failed");
      if (sized === false) return null;
      if (sized.size === undefined || sized.size > maxBytes) return "too-large";
      const message = await bounded(client, timeouts.commandMs, () => client.fetchOne(String(uid), { uid: true, source: true }, { uid: true }), "imap-command-failed");
      if (message === false || message.source === undefined) return null;
      return message.source.byteLength > maxBytes ? "too-large" : new Uint8Array(message.source);
    },
    async close() {
      try {
        await bounded(client, timeouts.commandMs, () => client.logout(), "imap-command-failed");
      } catch {
        client.close();
      }
    },
  };
}
