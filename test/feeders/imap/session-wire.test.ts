import { createServer, type AddressInfo, type Server, type Socket } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ImapFeederConfig, ImapSecrets } from "../../../src/config/feeders.js";
import { parseConfig } from "../../../src/config/file.js";
import { itemsWithPrefix } from "../../../src/connectors/runtime/state.js";
import { FakeSourceVersionListener } from "../../../src/contracts/fakes/index.js";
import type { Db } from "../../../src/db/connection.js";
import { imapRunner } from "../../../src/feeders/imap/runner.js";
import { realSession } from "../../../src/feeders/imap/session.js";
import { jsonLogger } from "../../../src/log.js";
import { rawMail } from "../../fixtures/feeders/imap/mails.js";
import { opsDbWith } from "../../helpers/migrate-with.js";
import { validConfig } from "../../support/config.js";
import { closeStores, openStores, tempDir, type Stores } from "../../support/db.js";

/**
 * A few lines of IMAP on 127.0.0.1 in front of real imapflow: it records every command line the client
 * sends, so the test reads off the wire that the feeder opens with EXAMINE and fetches with BODY.PEEK[].
 */

interface Wire {
  server: Server;
  port: number;
  lines: string[];
}

type Answer = (tag: string, line: string, socket: Socket) => boolean;

function startServer(messages: readonly Uint8Array[], options: { greet?: boolean; answer?: Answer } = {}): Promise<Wire> {
  const lines: string[] = [];
  const server = createServer((socket) => {
    let buffer = "";
    if (options.greet !== false) socket.write("* OK IMAP4rev1 test server ready\r\n");
    socket.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("latin1");
      for (let at = buffer.indexOf("\r\n"); at >= 0; at = buffer.indexOf("\r\n")) {
        const line = buffer.slice(0, at);
        buffer = buffer.slice(at + 2);
        lines.push(line);
        answer(socket, line);
      }
    });
    socket.on("error", () => undefined);
  });

  function answer(socket: Socket, line: string): void {
    const [tag = "", command = "", ...rest] = line.split(" ");
    if (options.answer?.(tag, line, socket) === true) return;
    const verb = command.toUpperCase() === "UID" ? `UID ${(rest[0] ?? "").toUpperCase()}` : command.toUpperCase();
    switch (verb) {
      case "CAPABILITY":
        socket.write(`* CAPABILITY IMAP4rev1\r\n${tag} OK done\r\n`);
        return;
      case "LOGIN":
        socket.write(`${tag} OK [CAPABILITY IMAP4rev1] logged in\r\n`);
        return;
      case "EXAMINE":
        socket.write(`* ${String(messages.length)} EXISTS\r\n* 0 RECENT\r\n* FLAGS (\\Seen)\r\n* OK [UIDVALIDITY 7] ok\r\n* OK [UIDNEXT ${String(messages.length + 1)}] ok\r\n${tag} OK [READ-ONLY] EXAMINE completed\r\n`);
        return;
      case "UID SEARCH":
        socket.write(`* SEARCH ${messages.map((_, i) => String(i + 1)).join(" ")}\r\n${tag} OK done\r\n`);
        return;
      case "UID FETCH": {
        const uid = Number(rest[1]);
        const bytes = messages[uid - 1];
        if (bytes !== undefined && line.toUpperCase().includes("RFC822.SIZE")) {
          socket.write(`* ${String(uid)} FETCH (UID ${String(uid)} RFC822.SIZE ${String(bytes.length)})\r\n`);
        } else if (bytes !== undefined) {
          socket.write(`* ${String(uid)} FETCH (UID ${String(uid)} BODY[] {${String(bytes.length)}}\r\n`);
          socket.write(bytes);
          socket.write(")\r\n");
        }
        socket.write(`${tag} OK done\r\n`);
        return;
      }
      case "LOGOUT":
        socket.end(`* BYE bye\r\n${tag} OK done\r\n`);
        return;
      default:
        socket.write(`${tag} OK done\r\n`);
    }
  }

  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve({ server, port: (server.address() as AddressInfo).port, lines });
    });
  });
}

const SECRETS: ImapSecrets = { kind: "imap", password: "bridgepass" };

function feederOn(port: number): ImapFeederConfig {
  return { id: "proton", kind: "imap", mailbox: "anna@example.org", host: "127.0.0.1", port, tls: "none", username: "anna@example.org", folders: [{ path: "INBOX", scope: "acme" }], poll_minutes: 5 };
}

let wire: Wire | null = null;
let stores: Stores;
let ops: Db;

beforeEach(() => {
  stores = openStores(tempDir());
  stores.scopes.create("acme");
  ops = opsDbWith([]);
});

afterEach(async () => {
  ops.close();
  closeStores(stores);
  const open = wire;
  wire = null;
  if (open !== null) await new Promise((resolve) => open.server.close(resolve));
});

describe("realSession against imapflow on the wire", () => {
  it("opens with EXAMINE, asks RFC822.SIZE and fetches with BODY.PEEK[], never SELECT, STORE, EXPUNGE, COPY, MOVE or APPEND", async () => {
    wire = await startServer([rawMail({ id: "w1@example.org" }), rawMail({ id: "w2@example.org" })]);
    const logs: string[] = [];
    const runner = imapRunner(feederOn(wire.port), SECRETS, {
      ops,
      scopes: stores.scopes,
      config: parseConfig(validConfig()),
      fetch: () => Promise.reject(new Error("no network in tests")),
      now: () => new Date("2026-11-05T12:00:00.000Z"),
      release: undefined, log: jsonLogger((line) => logs.push(line)),
      listener: new FakeSourceVersionListener(),
    });
    await runner.tick();

    expect(runner.status().failing).toBeNull();
    expect(itemsWithPrefix(ops, "feeder:proton", "imap:INBOX:").map((i) => i.source_id)).toEqual(["mail:<w1@example.org>", "mail:<w2@example.org>"]);
    const commands = wire.lines.map((line) => line.split(" ").slice(1).join(" ").toUpperCase());
    expect(commands).toContain("EXAMINE INBOX");
    const fetched = commands.filter((c) => c.startsWith("UID FETCH"));
    expect(fetched.map((c) => (c.includes("BODY.PEEK[]") ? "body" : c.includes("RFC822.SIZE") ? "size" : c))).toEqual(["size", "body", "size", "body"]);
    expect(commands.some((c) => /^(?:UID )?(?:SELECT|STORE|EXPUNGE|COPY|MOVE|APPEND)\b/.test(c))).toBe(false);
    expect(commands.some((c) => /\bBODY\[/.test(c))).toBe(false);
    expect(logs.join("")).not.toContain(SECRETS.password);
  });

  it("reports a refused login as imap-auth-failed", async () => {
    wire = await startServer([], {
      answer: (tag, line, socket) => {
        if (!/^\S+ LOGIN /i.test(line)) return false;
        socket.write(`${tag} NO [AUTHENTICATIONFAILED] invalid credentials\r\n`);
        return true;
      },
    });
    await expect(realSession(feederOn(wire.port), SECRETS)).rejects.toMatchObject({ code: "imap-auth-failed" });
  });

  it("gives up on a server that never greets within the greeting timeout", async () => {
    wire = await startServer([], { greet: false });
    const started = Date.now();
    await expect(realSession(feederOn(wire.port), SECRETS, { connectMs: 300, greetingMs: 300, commandMs: 300 })).rejects.toMatchObject({ code: "imap-timeout" });
    expect(Date.now() - started).toBeLessThan(5_000);
  });
});
