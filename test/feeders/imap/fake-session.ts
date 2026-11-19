import type { ImapFeederConfig, ImapSecrets } from "../../../src/config/feeders.js";
import { ImapSessionError, type ImapSession, type OpenSession } from "../../../src/feeders/imap/session.js";

/**
 * A mailbox in memory behind the `ImapSession` interface. Every call is written to `commands` in the
 * IMAP form it stands for, so a test can show that only `EXAMINE`, `UID SEARCH` and `BODY.PEEK[]` ran.
 */

interface FakeFolder {
  validity: string;
  next: number;
  messages: Map<number, Uint8Array>;
}

export class FakeImap {
  readonly commands: string[] = [];
  readonly folders = new Map<string, FakeFolder>();
  /** Thrown by the next connect, then cleared. */
  failConnect: ImapSessionError | null = null;
  /** Thrown when this UID is fetched, then cleared. */
  failFetch: { uid: number; error: ImapSessionError } | null = null;
  /** A size the server claims for a UID instead of the length of its message. */
  sizes = new Map<number, number>();
  /** The paths `LIST` marks `\Sent` (RFC 6154). */
  sentPaths = new Set<string>(["Sent"]);
  /** Thrown by the next `LIST`, then cleared. */
  failList: ImapSessionError | null = null;

  folder(path: string, validity = "7"): FakeFolder {
    const existing = this.folders.get(path);
    if (existing !== undefined) return existing;
    const created: FakeFolder = { validity, next: 1, messages: new Map() };
    this.folders.set(path, created);
    return created;
  }

  deliver(path: string, bytes: Uint8Array): number {
    const folder = this.folder(path);
    const uid = folder.next;
    folder.next += 1;
    folder.messages.set(uid, bytes);
    return uid;
  }

  /** The server lost its UID map: new UIDVALIDITY, the same messages under new UIDs from 1. */
  renumber(path: string, validity: string): void {
    const folder = this.folder(path);
    const messages = [...folder.messages.values()];
    folder.validity = validity;
    folder.messages = new Map(messages.map((bytes, i) => [i + 1, bytes]));
    folder.next = messages.length + 1;
  }

  readonly open: OpenSession = (feeder: ImapFeederConfig, secrets: ImapSecrets): Promise<ImapSession> => {
    this.commands.push(`LOGIN ${feeder.username} ${secrets.password === "" ? "-" : "***"}`);
    if (this.failConnect !== null) {
      const error = this.failConnect;
      this.failConnect = null;
      return Promise.reject(error);
    }
    let selected: FakeFolder | null = null;
    const current = (): FakeFolder => {
      if (selected === null) throw new ImapSessionError("imap-command-failed");
      return selected;
    };
    const session: ImapSession = {
      open: (path) => {
        this.commands.push(`EXAMINE ${path}`);
        const folder = this.folders.get(path);
        if (folder === undefined) return Promise.reject(new ImapSessionError("imap-folder-failed"));
        selected = folder;
        return Promise.resolve({ uidValidity: folder.validity, uidNext: folder.next });
      },
      uidsSince: (uid) => {
        this.commands.push(`UID SEARCH UID ${String(uid + 1)}:*`);
        return Promise.resolve([...current().messages.keys()].filter((u) => u > uid).sort((a, b) => a - b));
      },
      allUids: () => {
        this.commands.push("UID SEARCH UID 1:*");
        return Promise.resolve([...current().messages.keys()].sort((a, b) => a - b));
      },
      fetchRaw: (uid, maxBytes) => {
        this.commands.push(`UID FETCH ${String(uid)} RFC822.SIZE`);
        const size = this.sizes.get(uid) ?? current().messages.get(uid)?.byteLength;
        if (size !== undefined && size > maxBytes) return Promise.resolve("too-large" as const);
        this.commands.push(`UID FETCH ${String(uid)} BODY.PEEK[]`);
        if (this.failFetch?.uid === uid) {
          const { error } = this.failFetch;
          this.failFetch = null;
          return Promise.reject(error);
        }
        return Promise.resolve(current().messages.get(uid) ?? null);
      },
      sentFolders: () => {
        this.commands.push('LIST "" "*"');
        if (this.failList !== null) {
          const error = this.failList;
          this.failList = null;
          return Promise.reject(error);
        }
        return Promise.resolve([...this.sentPaths].filter((path) => this.folders.has(path)));
      },
      close: () => {
        this.commands.push("LOGOUT");
        return Promise.resolve();
      },
    };
    return Promise.resolve(session);
  };
}

/** The only command shapes the feeder may send: read-only open, list, search, peek. */
export const READ_ONLY_COMMAND = /^(?:LOGIN \S+ (?:\*\*\*|-)|LIST "" "\*"|EXAMINE .+|UID SEARCH UID \d+:\*|UID FETCH \d+ (?:RFC822\.SIZE|BODY\.PEEK\[\])|LOGOUT)$/;
