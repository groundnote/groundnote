import { afterEach, describe, expect, it } from "vitest";
import { ENTRY_KINDS } from "../../../src/config/memory/kinds.js";
import type { QuoteSupportVerdict } from "../../../src/contracts/extraction.js";
import { EntryProposalBody, type EntryKind } from "../../../src/contracts/kinds.js";
import { AutonomyMeasure } from "../../../src/contracts/output.js";
import type { EntryProposal } from "../../../src/contracts/ports.js";
import type { Db } from "../../../src/db/connection.js";
import { SourceRequest } from "../../../src/domain/source-schemas.js";
import { storeSource } from "../../../src/domain/sources.js";
import { mailRequest } from "../../domain/sources-fixtures.js";
import { validFixture } from "../../fixtures/contracts/index.js";
import { NOW, type Stores } from "../../support/db.js";
import { closeAll, kindsPort, kindsScope } from "./fixture.js";

const opened: Stores[] = [];
afterEach(() => {
  closeAll(opened);
});

const MAIL = "mail:<abc@example.org>";
const QUOTE = "Bei den schwarzen Haken bitte immer erst die Lieferzeit abfragen.";
const TRUSTED = "mx.example.org; dmarc=pass header.from=example.org";

/** An internal, authenticated mail: the case autonomy is for (docs/memory.md, addendum "Autonomy has priority"). */
function scopeWithMail(): Db {
  const db = kindsScope(opened);
  const raw = mailRequest({ text: QUOTE, attachments: [] });
  const stored = storeSource(db, SourceRequest.parse({ ...raw, source: { ...(raw.source as object), auth: { from: "einkauf@example.org", authentication_results: [TRUSTED] } } }), { feeder: "service:1", now: NOW });
  if (!stored.ok) throw new Error(stored.conflict);
  return db;
}

/** The contract's valid proposal of each kind; this mail states no reason, so the resolution says so. */
function proposal(kind: EntryKind): EntryProposal {
  const b = validFixture("proposals", kind, EntryProposalBody);
  const details = kind === "resolution" ? { ...(b.details as object), rationale_state: "not-stated", rationale: null, rationale_quote: null } : b.details;
  return {
    scope: "acme",
    body: EntryProposalBody.parse({ ...b, details }),
    source: { id: MAIL, version: 1, quote: QUOTE, timestamp_s: null, link: null },
    origin: { by: "agent", grant: "service:1", can_read: true },
    corroborates: [],
    answers: [],
    motivated_by: [],
    fulfils: [],
  };
}

/** One scope per kind, so no fixture contradicts another; mode autonomous, quote support on. */
async function measure(verdict: QuoteSupportVerdict): Promise<AutonomyMeasure> {
  let adopted = 0;
  for (const kind of ENTRY_KINDS as readonly EntryKind[]) {
    const port = kindsPort({ db: scopeWithMail(), judge: { judge: () => Promise.resolve(verdict) } });
    const waiting = await port.propose(proposal(kind));
    if (waiting.outcome !== "waiting") throw new Error(`${kind}: ${waiting.outcome}`);
    const settled = await port.settle(waiting.ref, 0);
    if (settled.outcome === "created" && settled.status === "confirmed") adopted += 1;
  }
  const proposals = ENTRY_KINDS.length;
  return AutonomyMeasure.parse({ package: "kinds", proposals, adopted_without_person: adopted, rate: adopted / proposals, precision: null, measured_at: NOW.toISOString() });
}

describe("autonomy rate of package kinds (AutonomyMeasure)", () => {
  it("adopts every kind without a person when the deterministic checks and quote support pass", async () => {
    expect(await measure({ support: "supported", confidence: 0.9 })).toMatchObject({ proposals: 8, adopted_without_person: 8, rate: 1 });
  });

  it("adopts nothing the judge only partly supports", async () => {
    expect(await measure({ support: "partial", confidence: 0.6 })).toMatchObject({ proposals: 8, adopted_without_person: 0, rate: 0 });
  });
});
