import { afterEach, describe, expect, it } from "vitest";
import { reservationsUsd } from "../../../src/config/memory/index.js";
import { SourceRequest } from "../../../src/domain/source-schemas.js";
import { storeSource } from "../../../src/domain/sources.js";
import { finish, openReservationsUsd, recordJobUsage } from "../../../src/extraction/jobs.js";
import { inputFactorOf, claimNeed, neededWithRetry } from "../../../src/extraction/estimate.js";
import { ExtractionListener } from "../../../src/extraction/listener.js";
import { segmentsOf } from "../../../src/extraction/segments.js";
import { readSourceVersion } from "../../../src/domain/source-read.js";
import { mailRequest } from "../../domain/sources-fixtures.js";
import { NOW } from "../../support/db.js";
import { seedMeeting, settingsWith, world, type World } from "./setup.js";

/** S1 of the review of D436: one large mail under its job limit must not hold the claims of every other job. */

const worlds: World[] = [];
afterEach(() => {
  for (const w of worlds.splice(0)) w.close();
});

const PAGE = (n: number): string => `Rechnung ${String(n)} der Beispiel Energie GmbH, Abschlag Strom ${"Position Arbeitspreis netto 12,34 EUR ".repeat(1600)}`.slice(0, 60_000).trim();
const file = (text: string) => ({ filename: "liste.pdf", media_type: "application/pdf", size: 10, external: null, text, text_origin: "text-layer" as const });

function storeMail(w: World, id: string, text: string, attachments: ReturnType<typeof file>[]): void {
  const raw = mailRequest({ text, attachments });
  const req = SourceRequest.parse({ ...raw, source: { ...(raw.source as object), id, thread: null } });
  const stored = storeSource(w.db, req, { feeder: "service:1", now: NOW });
  if (!stored.ok) throw new Error(stored.conflict);
  new ExtractionListener(w.settings, () => w.now.at).stored(w.db, { scope: "acme", source_id: id, version: 1, extract: true });
}

/** Production defaults (mail limit 1 000 000, cap 10 USD), 6 USD booked, then a large mail before a small mail and a meeting. */
function setup(model: string, limit?: number): World {
  const w = world(settingsWith({ extraction: { enabled: true, model, ...(limit === undefined ? {} : { max_tokens_per_job: limit }) } }));
  worlds.push(w);
  seedMeeting(w.db, "jamie:paid");
  new ExtractionListener(w.settings, () => w.now.at).stored(w.db, { scope: "acme", source_id: "jamie:paid", version: 1, extract: true });
  const paid = w.db.prepare("SELECT id FROM extraction_job WHERE source_id = 'jamie:paid'").pluck().get() as string;
  finish(w.db, paid, { state: "empty" }, w.now.at);
  recordJobUsage(w.db, paid, { input_tokens: 1, output_tokens: 1, cost_usd: 6 }, w.settings, w.now.at);
  // 600 000 characters need about 800 000 tokens at the subscription runner's input factor (D450): under the limit, over the rest.
  const pdf = Array.from({ length: 20 }, (_, i) => PAGE(i)).join("\n\n").slice(0, 600_000);
  storeMail(w, "mail:<big@example.org>", "Anbei die Unterlagen.", [file(pdf)]);
  storeMail(w, "mail:<small@example.org>", "Bernd schickt bis Freitag die Preisliste.", []);
  seedMeeting(w.db, "jamie:small");
  new ExtractionListener(w.settings, () => w.now.at).stored(w.db, { scope: "acme", source_id: "jamie:small", version: 1, extract: true });
  return w;
}

const stateOf = (w: World, source: string) => w.db.prepare("SELECT state, outcome FROM extraction_job WHERE source_id = ?").get(source);

describe("a large mail that does not fit the rest of the month (D436, S1)", () => {
  for (const model of ["claude-sonnet-5-5", "claude-opus-5-5"]) {
    it(`${model}: waits in budget on its own while the small mail and the meeting behind it are claimed`, async () => {
      const w = setup(model);
      const jobs = await w.service.claim({ runner: "mini", scopes: ["acme"], limit: 10 });
      expect(jobs.map((j) => j.windows[0]?.pack.source.id)).toEqual(["mail:<small@example.org>", "jamie:small"]);
      expect(stateOf(w, "mail:<big@example.org>")).toEqual({ state: "budget", outcome: '{"state":"budget"}' });
    });
  }

  it("waits as job-limit from its measuring when its need is over the job limit, instead of reserving the whole limit", async () => {
    const w = setup("claude-opus-5-5", 300_000);
    const jobs = await w.service.claim({ runner: "mini", scopes: ["acme"], limit: 10 });
    expect(jobs.map((j) => j.windows[0]?.pack.source.id)).toEqual(["mail:<small@example.org>", "jamie:small"]);
    const big = w.db.prepare("SELECT state, need_tokens AS need, json_extract(outcome, '$.reason') AS reason, json_extract(outcome, '$.need') AS held FROM extraction_job WHERE source_id = ?").get("mail:<big@example.org>") as { need: number; held: number };
    expect(big).toMatchObject({ state: "budget", reason: "job-limit" });
    expect(big.held).toBe(big.need);
  });

  it("holds a job whose estimate was too low at its claim with the need of the claim, fixed prompt share included (R4)", async () => {
    const w = setup("claude-opus-5-5", 300_000);
    w.db.prepare("UPDATE extraction_job SET need_tokens = 1000, windows = 1 WHERE source_id = ?").run("mail:<big@example.org>");
    // measureOpen measures only unmeasured jobs, so the low estimate reaches prepare, whose early check sizes the job.
    await w.service.claim({ runner: "mini", scopes: ["acme"], limit: 10 });
    const version = readSourceVersion(w.db, "mail:<big@example.org>", 1);
    if (version === undefined) throw new Error("version expected");
    const held = w.db.prepare("SELECT need_tokens AS need, json_extract(outcome, '$.need') AS held FROM extraction_job WHERE source_id = ?").get("mail:<big@example.org>");
    const need = neededWithRetry(claimNeed(segmentsOf(version), inputFactorOf(w.settings.memory.extraction.runner, "live")));
    expect(held).toEqual({ need, held: need });
  });

  it("shows doctor a mail whose reservation alone is above the cap (extraction-cap)", async () => {
    const w = setup("claude-opus-5-5");
    await w.service.claim({ runner: "mini", scopes: ["acme"], limit: 10 });
    const reserveUsd = reservationsUsd(w.settings.memory.extraction);
    if (reserveUsd === undefined) throw new Error("a model with a price expected");
    const open = openReservationsUsd(w.db, { reserveUsd, limits: w.settings.memory.extraction.max_tokens_per_job });
    expect(open.mail).toBeGreaterThan(w.settings.memory.budgets.extraction_usd_month);
  });
});
