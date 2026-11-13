import { describe, expect, it } from "vitest";
import { HEARTBEAT_INTERVAL_MS, startHeartbeat } from "../../src/holder/heartbeat.js";
import type { HttpsTransport } from "../../src/holder/https.js";
import { verifyOffDue } from "../../src/holder/run.js";
import { jsonLogger } from "../../src/log.js";

// A holder without a usable `age` stays visible until fixed (architecture.md §16.14 4e-2, decided by the coordinator on
// 2026-11-13): the alarm every heartbeat period and the heartbeat to the fail endpoint or withheld. Invented URLs only.

function counted(): { transport: HttpsTransport; urls: string[] } {
  const urls: string[] = [];
  return {
    urls,
    transport: (request) => {
      urls.push(request.url);
      return Promise.resolve({ ok: true, status: 200 });
    },
  };
}

async function oneBeat(input: { failUrl?: string; degraded: boolean }): Promise<{ urls: string[]; lines: string[] }> {
  const pings = counted();
  const lines: string[] = [];
  const beat = startHeartbeat({ url: "https://deadman.invalid/ping/invented", ...input, transport: pings.transport, log: jsonLogger((line) => lines.push(line)), alive: () => true, degraded: () => input.degraded, intervalMs: 60_000 });
  await Promise.resolve();
  beat.stop();
  return { urls: pings.urls, lines };
}

describe("verification off (4e-2)", () => {
  it("the heartbeat goes to fail_url while verification is off, is withheld without one, and to deadman_url otherwise", async () => {
    expect((await oneBeat({ degraded: false, failUrl: "https://deadman.invalid/ping/invented/fail" })).urls).toEqual(["https://deadman.invalid/ping/invented"]);
    expect((await oneBeat({ degraded: true, failUrl: "https://deadman.invalid/ping/invented/fail" })).urls).toEqual(["https://deadman.invalid/ping/invented/fail"]);
    const withheld = await oneBeat({ degraded: true });
    expect(withheld.urls).toEqual([]);
    expect(withheld.lines.join("\n")).toContain('"reason":"verify-off"');
  });

  it("the alarm sealed-holder-verify-off is due at the start and again once per heartbeat period", () => {
    expect(verifyOffDue(null, 0)).toBe(true);
    expect(verifyOffDue(1_000, 1_000 + HEARTBEAT_INTERVAL_MS - 1)).toBe(false);
    expect(verifyOffDue(1_000, 1_000 + HEARTBEAT_INTERVAL_MS)).toBe(true);
  });
});
