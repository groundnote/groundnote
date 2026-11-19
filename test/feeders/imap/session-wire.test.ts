import { afterEach, beforeEach, describe, expect, it } from "vitest";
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
import { feederOn, SECRETS, startServer, type Wire } from "./wire-fixtures.js";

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

  // Security review V7a, S1: imapflow guesses `specialUse` from names; only the server's flag proves a Sent folder.
  function listingServer(capabilities: string, entries: readonly string[]): Promise<Wire> {
    return startServer([], {
      answer: (tag, line, socket) => {
        if (/^\S+ CAPABILITY$/i.test(line)) {
          socket.write(`* CAPABILITY ${capabilities}\r\n${tag} OK done\r\n`);
          return true;
        }
        if (/^\S+ LOGIN /i.test(line)) {
          socket.write(`${tag} OK [CAPABILITY ${capabilities}] logged in\r\n`);
          return true;
        }
        if (!/^\S+ LIST /i.test(line)) return false;
        // The delimiter probe `LIST "" ""` names only the root.
        if (/ LIST "" ""$/i.test(line)) {
          socket.write(`* LIST (\\Noselect) "/" ""\r\n${tag} OK done\r\n`);
          return true;
        }
        socket.write(`${entries.map((entry) => `* LIST ${entry}\r\n`).join("")}${tag} OK done\r\n`);
        return true;
      },
    });
  }

  it("sentFolders: only a folder the server flags \\Sent under SPECIAL-USE, never one named like Sent", async () => {
    wire = await listingServer("IMAP4rev1 SPECIAL-USE", ['(\\HasNoChildren) "/" "INBOX"', '(\\HasNoChildren \\sent) "/" "Outbox Archive"', '(\\HasNoChildren) "/" "Sent Items"', '(\\HasNoChildren) "/" "Gesendet"']);
    const session = await realSession(feederOn(wire.port), SECRETS);
    expect(await session.sentFolders()).toEqual(["Outbox Archive"]);
    await session.close();
  });

  it("sentFolders: a server without SPECIAL-USE proves no folder, whatever its name", async () => {
    wire = await listingServer("IMAP4rev1", ['(\\HasNoChildren) "/" "INBOX"', '(\\HasNoChildren) "/" "Sent"', '(\\HasNoChildren) "/" "Sent Items"']);
    const session = await realSession(feederOn(wire.port), SECRETS);
    expect(await session.sentFolders()).toEqual([]);
    await session.close();
  });
});
