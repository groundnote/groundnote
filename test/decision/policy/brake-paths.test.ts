import { afterEach, describe, expect, it } from "vitest";
import { ApprovalConfig } from "../../../src/config/approval.js";
import { EntryProposalBody } from "../../../src/contracts/kinds.js";
import type { EntryProposal } from "../../../src/contracts/ports.js";
import type { Db } from "../../../src/db/connection.js";
import { SourceRequest } from "../../../src/domain/source-schemas.js";
import { storeSource } from "../../../src/domain/sources.js";
import { mailRequest } from "../../domain/sources-fixtures.js";
import { validFixture } from "../../fixtures/contracts/index.js";
import { closeAll, kindsPort, kindsScope } from "../../memory/kinds/fixture.js";
import { NOW, type Stores } from "../../support/db.js";
import { engageBrake } from "./brake-fixture.js";
import { ANNA, BOB, approval, closeRefreshers, jamieSource, meeting, PRICING, refresher, type Refresher } from "./refresh-fixture.js";

// Row 4b on the paths beside intake and the rerun (#409 R4): the settle after the quote judge (ProposalPort) and step 3b of
// the source refresh, with and without its pre-check. Mail, meeting and statements are invented.

const opened: Stores[] = [];
afterEach(() => {
  closeAll(opened);
  closeRefreshers();
});

const CORRECTED = jamieSource(meeting(ANNA.name));
const lastBasis = (r: Refresher, id: string): string | undefined => r.classifications(id).at(-1)?.basis;

function actions(r: Refresher): string[] {
  const stored = r.store(CORRECTED);
  if (!stored.ok) throw new Error(stored.conflict);
  return (stored.refresh?.rules ?? []).map((rule) => rule.action);
}

describe("source refresh step 3b under an engaged brake", () => {
  it("a speaker version is classified with the brake: held with basis sample-brake, not adopted", () => {
    const control = refresher(approval("autonomous"));
    const open = control.propose({ statement: PRICING });
    expect(actions(control)).toEqual(["speaker-updated", "adopted"]);
    expect(control.status(open)).toBe("confirmed");

    const r = refresher(approval("autonomous"));
    const id = r.propose({ statement: PRICING });
    engageBrake(r.db);
    expect(actions(r)).toEqual(["speaker-updated"]);
    expect(r.status(id)).toBe("proposed");
    expect(lastBasis(r, id)).toBe("sample-brake");
  });

  it("the pre-check without a speaker to write asks the brake too and writes nothing", () => {
    const participants = [{ name: ANNA.name, address: null }, BOB];
    const control = refresher(approval("autonomous"), jamieSource(meeting(ANNA.name), participants));
    control.propose({ statement: PRICING, speaker: ANNA.name });
    expect(actions(control)).toEqual(["reclassified", "adopted"]);

    const r = refresher(approval("autonomous"), jamieSource(meeting(ANNA.name), participants));
    const id = r.propose({ statement: PRICING, speaker: ANNA.name });
    engageBrake(r.db);
    const before = r.versions(id).length;
    expect(actions(r).filter((action) => action !== "none")).toEqual([]);
    expect(r.versions(id)).toHaveLength(before);
    expect(r.status(id)).toBe("proposed");
  });
});

describe("the settle after the quote judge under an engaged brake", () => {
  const MAIL = "mail:<abc@example.org>";
  const QUOTE = "Bei den schwarzen Haken bitte immer erst die Lieferzeit abfragen.";

  function scopeWithMail(): Db {
    const db = kindsScope(opened);
    const raw = mailRequest({ text: QUOTE, attachments: [] });
    const auth = { from: "einkauf@example.org", authentication_results: ["mx.example.org; dmarc=pass header.from=example.org"] };
    const stored = storeSource(db, SourceRequest.parse({ ...raw, source: { ...(raw.source as object), auth } }), { feeder: "service:1", now: NOW });
    if (!stored.ok) throw new Error(stored.conflict);
    return db;
  }

  const entry = (): EntryProposal => ({
    scope: "acme",
    body: EntryProposalBody.parse(validFixture("proposals", "fact", EntryProposalBody)),
    source: { id: MAIL, version: 1, quote: QUOTE, timestamp_s: null, link: null },
    origin: { by: "agent", grant: "service:1", can_read: true },
    corroborates: [],
    answers: [],
    motivated_by: [],
    fulfils: [],
  });

  async function settled(db: Db): Promise<unknown> {
    const config = ApprovalConfig.parse({ mode: "autonomous", internal_senders: ["example.org"], authserv_ids: ["mx.example.org"] });
    const port = kindsPort({ db, judge: { judge: () => Promise.resolve({ support: "supported", confidence: 0.9 }) }, approval: config });
    const waiting = await port.propose(entry());
    if (waiting.outcome !== "waiting") throw new Error(waiting.outcome);
    return port.settle(waiting.ref, 0);
  }

  it("a supported proposal is adopted without the brake and held with basis sample-brake under it", async () => {
    expect(await settled(scopeWithMail())).toMatchObject({ outcome: "created", status: "confirmed" });
    const db = scopeWithMail();
    engageBrake(db);
    expect(await settled(db)).toMatchObject({ outcome: "created", status: "proposed" });
    expect(db.prepare("SELECT basis FROM classification ORDER BY id DESC LIMIT 1").pluck().get()).toBe("sample-brake");
  });
});
