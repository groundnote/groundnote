import { afterEach, describe, expect, it, vi } from "vitest";
import { RETRY_DELAYS_S } from "../../../src/contracts/extraction.js";
import { leaseHash, recordNeed } from "../../../src/extraction/jobs.js";
import { ExtractionListener } from "../../../src/extraction/listener.js";
import { MODEL, seedMeeting, settingsWith, SOURCE, world, type World } from "./setup.js";

/** Security review of D436: `prepare` writes after awaiting its packs; by then another runner may hold the job. */

const worlds: World[] = [];
afterEach(() => {
  for (const w of worlds.splice(0)) w.close();
});

const later = (w: World, seconds: number): void => {
  w.now.at = new Date(w.now.at.getTime() + seconds * 1000);
};

describe("a lease that runs out while prepare awaits its packs", () => {
  it("leaves the job to the runner that claimed it again: no second holder, its lease and lease end untouched", async () => {
    const w = world(settingsWith({ extraction: { enabled: true, model: MODEL } }));
    worlds.push(w);
    seedMeeting(w.db, SOURCE);
    new ExtractionListener(w.settings, () => w.now.at).stored(w.db, { scope: "acme", source_id: SOURCE, version: 1, extract: true });
    const claimSeconds = w.settings.memory.extraction.claim_seconds;
    const original = w.entries.candidates.bind(w.entries);
    let other: Awaited<ReturnType<typeof w.service.claim>> = [];
    vi.spyOn(w.entries, "candidates").mockImplementationOnce(async (...args) => {
      // The search is slow: the lease of the first claim runs out, the sweep counts it, and after the retry delay
      // another runner claims the job and prepares it in full.
      later(w, claimSeconds + 1);
      expect(await w.service.claim({ runner: "other", scopes: ["acme"], limit: 1 })).toEqual([]);
      later(w, RETRY_DELAYS_S[0] + 1);
      other = await w.service.claim({ runner: "other", scopes: ["acme"], limit: 1 });
      return original(...args);
    });
    const first = await w.service.claim({ runner: "mini", scopes: ["acme"], limit: 1 });
    expect(first).toEqual([]);
    expect(other).toHaveLength(1);
    const holder = other[0];
    if (holder === undefined) throw new Error("the other runner holds the job");
    const row = w.db.prepare("SELECT state, runner, lease_sha256 AS lease, lease_until AS until FROM extraction_job").get();
    expect(row).toEqual({ state: "claimed", runner: "other", lease: leaseHash(holder.lease), until: holder.lease_until });
  });

  it("records the need only under the lease it names", async () => {
    const w = world(settingsWith({ extraction: { enabled: true, model: MODEL } }));
    worlds.push(w);
    seedMeeting(w.db, SOURCE);
    new ExtractionListener(w.settings, () => w.now.at).stored(w.db, { scope: "acme", source_id: SOURCE, version: 1, extract: true });
    const [claimed] = await w.service.claim({ runner: "mini", scopes: ["acme"], limit: 1 });
    if (claimed === undefined) throw new Error("the runner holds the job");
    const need = (): unknown => w.db.prepare("SELECT need_tokens AS need, windows FROM extraction_job").get();
    const held = need();
    recordNeed(w.db, claimed.job, { tokens: 1, largest: 1, windows: 1 }, leaseHash("lost-lease"));
    expect(need()).toEqual(held);
    recordNeed(w.db, claimed.job, { tokens: 1, largest: 1, windows: 1 }, leaseHash(claimed.lease));
    expect(need()).not.toEqual(held);
  });
});
