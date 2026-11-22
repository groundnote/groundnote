import { afterEach, describe, expect, it } from "vitest";
import { supportWindow } from "../../../src/domain/kinds/support-window.js";
import { SourceRequest } from "../../../src/domain/source-schemas.js";
import { storeSource } from "../../../src/domain/sources.js";
import { NOW, type Stores } from "../../support/db.js";
import { threadCpuMs } from "../../support/linear.js";
import { mailRequest } from "../../domain/sources-fixtures.js";
import { closeAll, kindsScope } from "./fixture.js";

/** The CPU time of the window over a mail the sender controls, against a fixed limit: runs in `timed` (vitest.config.ts). */

const opened: Stores[] = [];
afterEach(() => {
  closeAll(opened);
});

const MAIL = "mail:<abc@example.org>";

describe("support window over a repeating mail (D467)", () => {
  it("finds no paragraph for a quote of one other letter in a run, in time linear in the mail", () => {
    const db = kindsScope(opened);
    const stored = storeSource(db, SourceRequest.parse(mailRequest({ text: "a".repeat(1_500_000), attachments: [] })), { feeder: "service:1", now: NOW });
    if (!stored.ok) throw new Error(stored.conflict);
    const quote = `${"a".repeat(999)}b${"a".repeat(1000)}`;
    let best = Number.POSITIVE_INFINITY;
    for (let i = 0; i < 3; i++) {
      const started = threadCpuMs();
      expect(supportWindow(db, { sourceId: MAIL, quote, canRead: true, ownTextOnly: true })).toEqual({ window: { from: "quote", window: expect.any(String) as string }, ownText: false });
      best = Math.min(best, threadCpuMs() - started);
    }
    // Measured on a laptop, CPU time of this thread: 1488 ms with native `indexOf` (own text and whole mail, each
    // searched once), 33 ms with the linear search of `checkQuote`.
    expect(best).toBeLessThan(500);
  }, 300_000);
});
