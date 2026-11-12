import { afterEach, describe, expect, it, vi } from "vitest";
import { BODY, closeOpened, hold, JAMIE, jobs, postDelivery, served, signed, statusOf, app } from "./event-reads-fixtures.js";

/** The read's time on a real socket, timed against a fixed limit: runs in `timed` (vitest.config.ts). */

afterEach(closeOpened);

describe("places come back, and a real delivery goes through afterwards", () => {
  const LIMITS = { event_reads_per_feeder: 1, event_read_timeout_ms: 9000 };

  it("after the read's time: the connection ends well before Jamie's 30 s", async () => {
    const f = await app({ ...LIMITS, event_read_timeout_ms: 150 });
    const port = await served(f);
    const started = Date.now();
    const stalled = hold(port, JAMIE, signed(BODY), BODY.length);
    const answer = await stalled.closed;
    expect(statusOf(answer)).toBe(408);
    expect(answer).toContain('{"error":"read-timeout"}');
    expect(Date.now() - started).toBeLessThan(5000);
    // Its own read has the same short time, which a loaded machine can miss, and a sender would try again as well.
    await vi.waitFor(async () => {
      expect((await postDelivery(port)).status).toBe(202);
    });
    expect(jobs(f)).toBe(1);
  });
});
