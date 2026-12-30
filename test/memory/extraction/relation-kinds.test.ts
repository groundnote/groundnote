import { afterEach, describe, expect, it } from "vitest";
import { FakeExtractionModel } from "../../../src/contracts/fakes/index.js";
import { ClaimedJob, ExtractionOutcome } from "../../../src/contracts/extraction.js";
import { ExtractionListener } from "../../../src/extraction/listener.js";
import { ModelRunner } from "../../../src/extraction/runner.js";
import { GraphConfig } from "../../../src/graph/config.js";
import { jsonLogger } from "../../../src/log.js";
import { commitment, MODEL, READING, result, seedMeeting, settingsWith, SOURCE, USAGE, world, type World } from "./setup.js";

/*
 * D501: the prompt names `graph.relation_kinds`, and a relation of another kind falls away at the delivery, alone and
 * counted. The kinds come from the parsed configuration only.
 */

const worlds: World[] = [];
afterEach(() => {
  for (const w of worlds.splice(0)) w.close();
});

function setup(kinds: string[], memory: Record<string, unknown> = {}): World {
  const w = world({ ...settingsWith(memory), graph: GraphConfig.parse({ relation_kinds: kinds }) });
  worlds.push(w);
  seedMeeting(w.db);
  new ExtractionListener(w.settings, () => w.now.at).stored(w.db, { scope: "acme", source_id: SOURCE, version: 1, extract: true });
  return w;
}

const relation = (kind: string, name = "Einkauf"): Record<string, unknown> => ({ kind, name, ref: null });
const stored = (w: World): ExtractionOutcome => ExtractionOutcome.parse(JSON.parse(w.db.prepare("SELECT outcome FROM extraction_job").pluck().get() as string));
const logged = (w: World, code: string): Record<string, unknown>[] => w.logs.map((line) => JSON.parse(line) as Record<string, unknown>).filter((line) => Object.values(line).includes(code));

async function claimOne(w: World): Promise<ClaimedJob> {
  return ClaimedJob.parse((await w.service.claim({ runner: "mini", scopes: ["acme"], limit: 1 }))[0]);
}

describe("graph.relation_kinds in the extraction (D501)", () => {
  it("names the instance's kinds in the prompt and leaves the pack and the output schema of the claim as older runners read them", async () => {
    const job = await claimOne(setup(["customer", "hersteller"]));
    expect(job.windows[0]?.prompt.user.split("\n")).toContain("RELATION KINDS customer, hersteller");
    expect(job.windows[0]?.pack).not.toHaveProperty("relation_kinds");
    expect(JSON.stringify(job.output_schema)).not.toContain("hersteller");
  });

  it("files the statement with its quote and the known relations, and counts the others in outcome and log, without their text", async () => {
    // `person` is an entity type: the two vocabularies are not one.
    const w = setup(["product"]);
    const job = await claimOne(w);
    const output = result([commitment({ relations: [relation("product"), relation("person", "Muster"), relation("Lieferant GmbH", "Lager")] })]);
    expect(await w.service.deliver(job.job, { lease: job.lease, windows: [{ index: 1, output }], usage: USAGE })).toMatchObject({ ok: true, response: { retry: null } });
    expect(stored(w)).toEqual({ state: "done", entries: 1, relations_dropped: 2 });
    expect(w.proposals.proposals.map((p) => p.body.relations)).toEqual([[relation("product")]]);
    expect(w.proposals.proposals[0]?.body.statement).toBe(commitment().statement);
    // The intake holds the statement for a person by this number (S17).
    expect(w.proposals.proposals[0]?.relations_dropped).toBe(2);
    const lines = logged(w, "extraction-relations-dropped");
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ scope: "acme", job: job.job, relations: 2 });
    expect(w.logs.join("\n")).not.toMatch(/person|Lieferant|Muster|Lager/u);
  });

  it("names nothing in outcome and log when every relation has a known kind", async () => {
    const w = setup(["customer"]);
    const job = await claimOne(w);
    await w.service.deliver(job.job, { lease: job.lease, windows: [{ index: 1, output: result([commitment({ relations: [relation("customer")] })]) }], usage: USAGE });
    expect(stored(w)).toEqual({ state: "done", entries: 1 });
    expect(w.proposals.proposals[0]).not.toHaveProperty("relations_dropped");
    expect(logged(w, "extraction-relations-dropped")).toEqual([]);
  });

  it("counts only relations of statements it filed, not those of one the intake refused", async () => {
    const w = setup(["customer"]);
    const propose = w.proposals.propose.bind(w.proposals);
    w.proposals.propose = (proposal) => (proposal.body.kind === "rule" ? Promise.resolve({ outcome: "refused", code: "invalid-details", remedy: "x" }) : propose(proposal));
    const job = await claimOne(w);
    const rule = commitment({ kind: "rule", details: null, reading: { ...READING, applies_when: "Bei jeder Preisliste." }, relations: [relation("hersteller"), relation("lager")] });
    await w.service.deliver(job.job, { lease: job.lease, windows: [{ index: 1, output: result([commitment({ relations: [relation("hersteller")] }), rule]) }], usage: USAGE });
    expect(stored(w)).toEqual({ state: "done", entries: 1, relations_dropped: 1 });
  });

  it("holds for the server's own runner, with one call and no retry", async () => {
    const w = setup(["customer"]);
    const calls: string[] = [];
    const fake = new FakeExtractionModel([result([commitment({ relations: [relation("hersteller")] })])]);
    const runner = new ModelRunner({
      jobs: w.service,
      model: { complete: (prompt) => (calls.push(prompt.user), fake.complete(prompt)) },
      scopes: ["acme"],
      name: "internal",
      log: jsonLogger(() => undefined, () => w.now.at),
    });
    expect(await runner.tick(1)).toBe(1);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain("RELATION KINDS customer\n");
    expect(stored(w)).toEqual({ state: "done", entries: 1, relations_dropped: 1 });
  });

  it("counts a very long list in the job's need: it runs in full, or waits as job-limit without a call, never with a cut list", async () => {
    const kinds = Array.from({ length: 5000 }, (_, i) => `kind_${String(i)}`);
    const few = await claimOne(setup(["customer"]));
    const many = await claimOne(setup(kinds));
    expect(many.windows[0]?.prompt.user).toContain(kinds.join(", "));
    expect(many.max_tokens - few.max_tokens).toBeGreaterThan(kinds.join(", ").length / 3);
    const tight = { extraction: { enabled: true, model: MODEL, max_tokens_per_job: 100_000 } };
    await claimOne(setup(["customer"], tight));
    const w = setup(kinds, tight);
    expect(await w.service.claim({ runner: "mini", scopes: ["acme"], limit: 1 })).toEqual([]);
    expect(stored(w)).toMatchObject({ state: "budget", reason: "job-limit" });
  });
});
