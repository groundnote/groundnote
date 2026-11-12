import { afterEach, describe, expect, it } from "vitest";
import { profileHash } from "../../../src/contracts/extraction.js";
import { extractionStatus } from "../../../src/extraction/ops.js";
import { currentProfileHash, profileOf, PROMPT_VERSION, SUPERSEDED_WITHOUT_REEXTRACTION } from "../../../src/extraction/profile.js";
import { insert } from "../../support/db.js";
import { seedMeeting, SOURCE, world, type World } from "./setup.js";

const worlds: World[] = [];
afterEach(() => {
  for (const w of worlds.splice(0)) w.close();
});

const AT = "2026-03-12T10:00:00Z";

describe("p4 supersedes p3 without re-extraction (D436, option C)", () => {
  it("keeps an ended p3 job as the result of its version, carries an open one over to p4, and reports no re-extraction", async () => {
    expect([PROMPT_VERSION, ...SUPERSEDED_WITHOUT_REEXTRACTION]).toEqual(["p4", "p3"]);
    const w = world();
    worlds.push(w);
    const profile = profileOf(w.settings);
    if (profile === null) throw new Error("profile expected");
    const p3 = profileHash({ ...profile, prompt_version: "p3" });
    seedMeeting(w.db, SOURCE);
    seedMeeting(w.db, "jamie:m2");
    insert(w.db, "extraction_job", { seq: 1, id: "acme-j0001", source_id: SOURCE, source_version: 1, profile_hash: p3, state: "done", outcome: JSON.stringify({ state: "done", entries: 1 }), created_at: AT, updated_at: AT });
    insert(w.db, "extraction_job", { seq: 2, id: "acme-j0002", source_id: "jamie:m2", source_version: 1, profile_hash: p3, state: "queued", outcome: null, created_at: AT, updated_at: AT });
    const claimed = await w.service.claim({ runner: "mini", scopes: ["acme"], limit: 5 });
    expect(claimed.map((j) => (j as { job: string }).job)).toEqual(["acme-j0002"]);
    const rows = w.db.prepare("SELECT id, profile_hash, state FROM extraction_job ORDER BY seq").all();
    expect(rows).toEqual([
      { id: "acme-j0001", profile_hash: p3, state: "done" },
      { id: "acme-j0002", profile_hash: currentProfileHash(w.settings), state: "claimed" },
    ]);
    expect(extractionStatus(w.db, "acme", w.settings, w.now.at).reextraction).toEqual({ open: 0, done: 0 });
  });
  it("carries over a p3 job claimed at the switch once its lease ran out, instead of ending it as profile-replaced (R1)", async () => {
    const w = world();
    worlds.push(w);
    const profile = profileOf(w.settings);
    if (profile === null) throw new Error("profile expected");
    const p3 = profileHash({ ...profile, prompt_version: "p3" });
    seedMeeting(w.db, SOURCE);
    // Claimed by the runner of the old process when the server restarts with p4; its lease ran out.
    insert(w.db, "extraction_job", { seq: 1, id: "acme-j0001", source_id: SOURCE, source_version: 1, profile_hash: p3, state: "claimed", attempts: 0, lease_sha256: "a".repeat(64), runner: "internal", lease_until: "2000-01-01T00:00:00Z", outcome: null, created_at: AT, updated_at: AT });
    await w.service.claim({ runner: "mini", scopes: ["acme"], limit: 5 });
    const rows = w.db.prepare("SELECT id, profile_hash, state FROM extraction_job ORDER BY seq").all();
    expect(rows).toEqual([{ id: "acme-j0001", profile_hash: currentProfileHash(w.settings), state: "retry_wait" }]);
  });
});
