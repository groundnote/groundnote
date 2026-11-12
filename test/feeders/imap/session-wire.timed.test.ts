import { afterEach, describe, expect, it } from "vitest";
import { realSession } from "../../../src/feeders/imap/session.js";
import { feederOn, SECRETS, startServer, type Wire } from "./wire-fixtures.js";

/** A server that never greets, timed against a fixed limit: runs in `timed` (vitest.config.ts). */

let wire: Wire | null = null;

afterEach(async () => {
  const open = wire;
  wire = null;
  if (open !== null) await new Promise((resolve) => open.server.close(resolve));
});

describe("realSession against imapflow on the wire", () => {
  it("gives up on a server that never greets within the greeting timeout", async () => {
    wire = await startServer([], { greet: false });
    const started = Date.now();
    await expect(realSession(feederOn(wire.port), SECRETS, { connectMs: 300, greetingMs: 300, commandMs: 300 })).rejects.toMatchObject({ code: "imap-timeout" });
    expect(Date.now() - started).toBeLessThan(5_000);
  });
});
