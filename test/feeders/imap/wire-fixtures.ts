import { createServer, type AddressInfo, type Server, type Socket } from "node:net";
import type { ImapFeederConfig, ImapSecrets } from "../../../src/config/feeders.js";

/**
 * A few lines of IMAP on 127.0.0.1 in front of real imapflow: it records every command line the client
 * sends, so the test reads off the wire that the feeder opens with EXAMINE and fetches with BODY.PEEK[].
 */

export interface Wire {
  server: Server;
  port: number;
  lines: string[];
}

export type Answer = (tag: string, line: string, socket: Socket) => boolean;

export function startServer(messages: readonly Uint8Array[], options: { greet?: boolean; answer?: Answer } = {}): Promise<Wire> {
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

export const SECRETS: ImapSecrets = { kind: "imap", password: "bridgepass" };

export function feederOn(port: number): ImapFeederConfig {
  return { id: "proton", kind: "imap", mailbox: "anna@example.org", host: "127.0.0.1", port, tls: "none", username: "anna@example.org", folders: [{ path: "INBOX", scope: "acme", role: "received" }], poll_minutes: 5 };
}
