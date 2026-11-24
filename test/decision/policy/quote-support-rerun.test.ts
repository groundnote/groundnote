import { afterEach, describe, expect, it } from "vitest";
import { ApprovalConfig } from "../../../src/config/approval.js";
import type { QuoteSupportVerdict } from "../../../src/contracts/extraction.js";
import { EntryProposalBody } from "../../../src/contracts/kinds.js";
import type { EntryProposal, QuoteSupportPort } from "../../../src/contracts/ports.js";
import type { Db } from "../../../src/db/connection.js";
import { rerunApproval } from "../../../src/decision/policy/approval-rerun.js";
import { storeAndRefresh } from "../../../src/decision/policy/source-refresh.js";
import { rerunTrust } from "../../../src/decision/policy/trust-refresh.js";
import { absorbCorroborating } from "../../../src/domain/kinds/proposal-port.js";
import { SourceRequest } from "../../../src/domain/source-schemas.js";
import { storeSource } from "../../../src/domain/sources.js";
import { jsonLogger } from "../../../src/log.js";
import { mailRequest } from "../../domain/sources-fixtures.js";
import { validFixture } from "../../fixtures/contracts/index.js";
import { NOW, type Stores } from "../../support/db.js";
import { closeAll, kindsPort, kindsScope, SETTINGS } from "../../memory/kinds/fixture.js";

// Security review of #404 PR 2 (S1): `quote-support` is raised once, when the quote judge's verdict is settled, and no later
// classification computes it again. Every re-classification keeps it (`withKeptExceptions`): the approval rerun, the trust
// follow-up and step 3b of the source refresh. Mail and statement are invented.

const opened: Stores[] = [];
afterEach(() => {
  closeAll(opened);
});

const MAIL = "mail:<abc@example.org>";
const QUOTE = "Bei den schwarzen Haken bitte immer erst die Lieferzeit abfragen.";
const TRUSTED = "mx.example.org; dmarc=pass header.from=example.org";

function scopeWithMail(): Db {
  const db = kindsScope(opened);
  const raw = mailRequest({ text: QUOTE, attachments: [] });
  const stored = storeSource(db, SourceRequest.parse({ ...raw, source: { ...(raw.source as object), auth: { from: "einkauf@example.org", authentication_results: [TRUSTED] } } }), { feeder: "service:1", now: NOW });
  if (!stored.ok) throw new Error(stored.conflict);
  return db;
}

const judgeOf = (verdict: QuoteSupportVerdict): QuoteSupportPort => ({ judge: () => Promise.resolve(verdict) });

function entryProposal(): EntryProposal {
  return {
    scope: "acme",
    body: EntryProposalBody.parse(validFixture("proposals", "fact", EntryProposalBody)),
    source: { id: MAIL, version: 1, quote: QUOTE, timestamp_s: null, link: null },
    origin: { by: "agent", grant: "service:1", can_read: true },
    corroborates: [],
    answers: [],
    motivated_by: [],
    fulfils: [],
  };
}

const approval = (mode: string, extra: Record<string, unknown> = {}): ApprovalConfig =>
  ApprovalConfig.parse({ mode, internal_senders: ["example.org"], authserv_ids: ["mx.example.org"], ...extra });

function context(config: ApprovalConfig) {
  return { now: NOW, search: SETTINGS, approval: config, feeders: [], release: undefined, agentEmails: new Set<string>(), log: jsonLogger(() => undefined, () => NOW), absorb: absorbCorroborating };
}

async function heldForQuoteSupport(db: Db, config: ApprovalConfig, verdict: QuoteSupportVerdict): Promise<void> {
  const port = kindsPort({ db, judge: judgeOf(verdict), approval: config });
  const waiting = await port.propose(entryProposal());
  if (waiting.outcome !== "waiting") throw new Error(waiting.outcome);
  expect(await port.settle(waiting.ref, 0)).toMatchObject({ outcome: "created", status: "proposed", exception: "quote-support" });
  expect(db.prepare("SELECT count(*) FROM proposal_wait").pluck().get()).toBe(0);
  expect(db.prepare("SELECT exceptions, basis FROM classification").all()).toEqual([{ exceptions: '["quote-support"]', basis: "exception:quote-support" }]);
}

const VERDICTS = [
  { support: "unsupported", confidence: 0.9 },
  { support: "not-judged", reason: "attachment" },
] as QuoteSupportVerdict[];

describe("a proposal the quote judge held stays with a person (security review S1)", () => {
  for (const mode of ["classified", "autonomous"]) {
    for (const verdict of VERDICTS) {
      it(`the approval rerun holds it in mode ${mode}, verdict ${verdict.support}`, async () => {
        const db = scopeWithMail();
        const config = approval(mode);
        await heldForQuoteSupport(db, config, verdict);
        const answer = rerunApproval(db, "acme", context(config), { after: 0, dryRun: false, startedBy: "ops" });
        expect(answer).toMatchObject({ examined: 1, adopted: [], held: { "exception:quote-support": 1 } });
        // D464: the kept exception counts among the current reasons, though no later classification computes it.
        expect(answer.held_exceptions["quote-support"]).toBe(1);
        expect(answer.held_without_exception).toBe(0);
        expect(db.prepare("SELECT count(*) FROM decision").pluck().get()).toBe(0);
      });

      it(`step 3b of the source refresh holds it in mode ${mode}, verdict ${verdict.support}`, async () => {
        const db = scopeWithMail();
        const config = approval(mode);
        await heldForQuoteSupport(db, config, verdict);
        const raw = mailRequest({ text: `${QUOTE}\nNachtrag: gilt auch für die Ösen.`, attachments: [] });
        const request = SourceRequest.parse({ ...raw, source: { ...(raw.source as object), auth: { from: "einkauf@example.org", authentication_results: [TRUSTED] } } });
        const stored = storeAndRefresh(db, request, { feeder: "service:1", now: NOW, search: SETTINGS, approval: config, release: undefined, agentEmails: new Set<string>(), log: jsonLogger(() => undefined, () => NOW) });
        if (!stored.ok) throw new Error(stored.conflict);
        expect(db.prepare("SELECT status FROM current_version").pluck().all()).toEqual(["proposed"]);
        expect(db.prepare("SELECT count(*) FROM decision").pluck().get()).toBe(0);
      });
    }
  }

  it("the trust follow-up with both grounds on adopts nothing", async () => {
    const db = scopeWithMail();
    const config = approval("manual", { scopes: { acme: { mode: "manual", trust: ["operator-self", "two-sources"] } } });
    await heldForQuoteSupport(db, config, { support: "unsupported", confidence: 0.9 });
    expect(rerunTrust(db, "acme", context(config)).adopted).toHaveLength(0);
  });
});
