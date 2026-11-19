import { afterEach, describe, expect, it } from "vitest";
import { ResultRequest, TOKEN_ESTIMATE_EXHAUSTED, TOKEN_LIMIT } from "../../../src/contracts/extraction.js";
import { estimateMark, inputFactorOf } from "../../../src/extraction/estimate.js";
import { recordJobUsage } from "../../../src/extraction/jobs.js";
import { ExtractionListener } from "../../../src/extraction/listener.js";
import { MODEL, seedMeeting, settingsWith, SOURCE, USAGE, world, type World } from "./setup.js";

/** Review R3 of D436: a window not called for the limit says so; an empty output is an invalid output. */

const worlds: World[] = [];
afterEach(() => {
  for (const w of worlds.splice(0)) w.close();
});

async function claimed(): Promise<{ w: World; job: string; lease: string }> {
  const w = world(settingsWith({ extraction: { enabled: true, model: MODEL } }));
  worlds.push(w);
  seedMeeting(w.db, SOURCE);
  new ExtractionListener(w.settings, () => w.now.at).stored(w.db, { scope: "acme", source_id: SOURCE, version: 1, extract: true });
  const [job] = await w.service.claim({ runner: "mini", scopes: ["acme"], limit: 1 });
  if (job === undefined) throw new Error("a claimed job expected");
  return { w, job: job.job, lease: job.lease };
}

describe("a window without a model answer (D436, R3)", () => {
  it("takes an empty output as invalid output with a retry, not as the token limit", async () => {
    const { w, job, lease } = await claimed();
    const answer = await w.service.deliver(job, ResultRequest.parse({ lease, windows: [{ index: 1, output: "" }], usage: USAGE }));
    expect(answer.ok && answer.response.retry !== null).toBe(true);
    expect(w.db.prepare("SELECT state FROM extraction_job").pluck().get()).toBe("claimed");
  });

  it("ends the job as failed(token-estimate-exhausted) when the runner reports a window not called below the limit (D451)", async () => {
    const { w, job, lease } = await claimed();
    await w.service.deliver(job, ResultRequest.parse({ lease, windows: [{ index: 1, not_called: TOKEN_LIMIT }], usage: USAGE }));
    // The grant that ran out is the estimate, not the limit: the code names the mark of the estimate in force.
    const mark = estimateMark(inputFactorOf(w.settings.memory.extraction.runner, "live"));
    expect(w.db.prepare("SELECT outcome FROM extraction_job").pluck().get()).toBe(JSON.stringify({ state: "failed", error: `${TOKEN_ESTIMATE_EXHAUSTED}:${String(mark)}` }));
  });

  it("ends the job as failed(token-limit) when the rest of the limit cut its grant below its need with retry (D451, review R2)", async () => {
    const w = world(settingsWith({ extraction: { enabled: true, model: MODEL, max_tokens_per_job: { jamie: 100_000 } } }));
    worlds.push(w);
    seedMeeting(w.db, SOURCE);
    new ExtractionListener(w.settings, () => w.now.at).stored(w.db, { scope: "acme", source_id: SOURCE, version: 1, extract: true });
    // An earlier claim of this pass booked 60 000 tokens: the rest of the limit, 40 000, is below the need with retry.
    const id = w.db.prepare("SELECT id FROM extraction_job").pluck().get() as string;
    recordJobUsage(w.db, id, { input_tokens: 60_000, output_tokens: 0, cost_usd: null }, w.settings, w.now.at);
    const [job] = await w.service.claim({ runner: "mini", scopes: ["acme"], limit: 1 });
    if (job === undefined) throw new Error("a claimed job expected");
    expect(job.max_tokens).toBe(40_000);
    expect(w.db.prepare("SELECT need_tokens FROM extraction_job").pluck().get()).toBeGreaterThan(40_000);
    await w.service.deliver(job.job, ResultRequest.parse({ lease: job.lease, windows: [{ index: 1, not_called: TOKEN_LIMIT }], usage: USAGE }));
    expect(w.db.prepare("SELECT outcome FROM extraction_job").pluck().get()).toBe(JSON.stringify({ state: "failed", error: `${TOKEN_LIMIT}:100000` }));
  });
});
