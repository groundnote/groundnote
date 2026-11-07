import { afterEach, describe, expect, it } from "vitest";
import { FakeQualityGate } from "../../../src/contracts/fakes/index.js";
import type { QuoteSupportVerdict } from "../../../src/contracts/extraction.js";
import { EntryProposalBody, type EntryKind } from "../../../src/contracts/kinds.js";
import type { EntryProposal } from "../../../src/contracts/ports.js";
import type { Db } from "../../../src/db/connection.js";
import { validFixture } from "../../fixtures/contracts/index.js";
import { accessApp, AUD, body, type AppFixture } from "../../http/fixture.js";
import { MAIL_QUOTE, postProposal, proposalBody, serviceBearer, storeSources } from "../../http/proposal-fixtures.js";
import { insert } from "../../support/db.js";
import { kindsPort } from "./fixture.js";

const ANNA = "anna@example.org";
const AT = "2026-03-12T09:00:00Z";
const MAIL = "mail:<abc@example.org>";
const fixtures: AppFixture[] = [];
afterEach(() => {
  for (const f of fixtures.splice(0)) f.close();
});

interface Setup {
  f: AppFixture;
  db: Db;
  token: string;
  page: (path: string) => Promise<string>;
}

/** The app of `test/approval/exceptions.test.ts`, with the two persons the contract fixtures name. */
async function setup(): Promise<Setup> {
  const f = await accessApp(["acme", "beta"], { config: { approval: { mode: "autonomous" }, limits: { requests_per_minute: 1000 } } });
  fixtures.push(f);
  storeSources(f);
  const db = f.stores.scopes.open("acme");
  for (const [seq, name] of [[1, "Anna Beispiel"], [2, "Bernd Beispiel"]] as const) {
    const id = `acme-e000${String(seq)}`;
    insert(db, "entity", { seq, id, scope: "acme", created_at: AT, created_by: "human" });
    insert(db, "entity_version", {
      id, version: 1, type: "person", name, aliases: "[]", parent_id: null, status: "unconfirmed", valid_from: "2026-03-12", valid_to: null,
      evidence: null, change: "create", channel: "api", changed_by: "person:1", changed_at: AT, reason: "set up",
    });
    insert(db, "entity_closure", { ancestor_id: id, descendant_id: id, depth: 0 });
  }
  const { token } = serviceBearer(f);
  f.person(ANNA, ["acme"], ["read", "decide"]);
  const jwt = await f.sign({ email: ANNA }, { aud: AUD.approval });
  return {
    f,
    db,
    token,
    page: async (path) => {
      const response = await f.app.request(path, { headers: { "cf-access-jwt-assertion": jwt } });
      expect(response.status).toBe(200);
      return response.text();
    },
  };
}

function judged(verdict: QuoteSupportVerdict) {
  return { judge: () => Promise.resolve(verdict) };
}

function entry(kind: EntryKind): EntryProposal {
  return {
    scope: "acme",
    body: validFixture("proposals", kind, EntryProposalBody),
    source: { id: MAIL, version: 1, quote: MAIL_QUOTE, timestamp_s: null, link: null },
    origin: { by: "agent", grant: "service:1", can_read: true },
    corroborates: [],
    answers: [],
    motivated_by: [],
    fulfils: [],
  };
}

describe("approval pages with the new kinds", () => {
  it("shows a commitment's fields, and its reading fields collapsed with who wrote them", async () => {
    const { f, token, page } = await setup();
    const commitment = validFixture("proposals", "commitment", EntryProposalBody);
    const reading = {
      context: "Absprache mit dem Einkauf zur Lieferzeit der Haken.",
      questions: [{ lang: "de", text: "Wer klärt die Lieferzeit?" }, { lang: "en", text: "Who checks the delivery time?" }],
      applies_when: null,
    };
    const response = await postProposal(f, token, proposalBody({ kind: "commitment", details: commitment.details, reading }));
    expect(response.status).toBe(201);
    const { ref } = (await body(response)) as { ref: string };
    const html = await page(`/approval/rules/${ref.replace(/^rule\/(.+)@\d+$/, "$1")}`);
    expect(html).toContain("<dt>Kind</dt><dd>Commitment</dd>");
    expect(html).toContain("<dt>Who promised</dt><dd>entity/acme-e0001</dd>");
    expect(html).toContain("<dt>Due date is</dt><dd>stated</dd>");
    expect(html).toContain('<details class="reading"><summary>Reading fields</summary>');
    expect(html).toContain('<li lang="en">Who checks the delivery time?</li>');
    expect(html).toContain("by the extractor");
    expect(html).not.toContain('name="change.kind"');
  });

  it("lists volume, quality-gate and quote-support on the exceptions page", async () => {
    const { f, db, token, page } = await setup();
    const held = kindsPort({ db, judge: judged({ support: "partial", confidence: 0.6 }) });
    const waiting = await held.propose(entry("fact"));
    if (waiting.outcome !== "waiting") throw new Error(waiting.outcome);
    expect(await held.settle(waiting.ref, 0)).toMatchObject({ exception: "quote-support" });

    const gate = new FakeQualityGate();
    gate.block("acme", "event", "capture_precision");
    const gated = kindsPort({ db, judge: judged({ support: "supported", confidence: 0.9 }), gate, supportOn: false });
    expect(await gated.propose(entry("event"))).toMatchObject({ exception: "quality-gate" });

    for (let n = 1; n <= 31; n += 1) {
      const response = await postProposal(f, token, proposalBody({ statement: `Hinweis Nummer ${String(n)}: Lieferzeit der schwarzen Haken erfragen.` }));
      expect(response.status).toBe(201);
    }
    expect(db.prepare("SELECT count(*) FROM classification WHERE exceptions LIKE '%volume%'").pluck().get()).toBeGreaterThan(0);

    const html = await page("/approval/exceptions?scope=acme");
    expect(html).toContain("The quote may not carry the statement");
    expect(html).toContain("The nightly quality run is red for this kind");
    expect(html).toContain("Unusually many entries from one source");
  });
});
