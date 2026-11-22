import { afterEach, describe } from "vitest";
import type { EntryKind } from "../../../src/contracts/kinds.js";
import { FakeQualityGate } from "../../../src/contracts/fakes/index.js";
import type { EntryProposal, ProposalResult, QuoteSupportPort } from "../../../src/contracts/ports.js";
import type { Db } from "../../../src/db/connection.js";
import { segmentsOrQuote } from "../../../src/domain/kinds/support-window.js";
import { ENTRY_KINDS } from "../../../src/config/memory/kinds.js";
import { proposalPortContract, type ProposalSubject } from "../../fixtures/contracts/conformance.js";
import type { Stores } from "../../support/db.js";
import { closeAll, kindsPort, kindsScope } from "./fixture.js";

const opened: Stores[] = [];
afterEach(() => {
  closeAll(opened);
});

/**
 * The real port against the suite of package 0. Only what the suite sets up beside the port stands in:
 * the stored window of a source (the suite names a manual source with segments, which the tables
 * cannot hold), a refusal it orders, and a gate that turns red. Windows from real sources are in
 * `support-window.test.ts`.
 */
function subject(judge: QuoteSupportPort): ProposalSubject {
  const db: Db = kindsScope(opened);
  const segments = new Map<string, string>();
  const attachments = new Set<string>();
  const gate = new FakeQualityGate();
  let refusal: { code: string; remedy: string } | null = null;
  let exception: string | null = null;
  const sourceOf = new Map<string, string>();
  const port = kindsPort({
    db,
    judge,
    gate,
    window: (_db, query) => {
      const id = sourceOf.get(query.quote) ?? query.sourceId;
      // Segments, the quote alone and an attachment are never a window of a mail's own text.
      const ownText = false;
      if (attachments.has(id)) return { window: { from: "attachment" }, ownText };
      const window = segments.get(id);
      if (window === undefined || !query.canRead) return { window: { from: "quote", window: query.quote }, ownText };
      return { window: segmentsOrQuote(window, query.quote, "segments"), ownText };
    },
  });
  return {
    get exception() {
      return exception;
    },
    set exception(value: string | null) {
      exception = value;
      if (value === "quality-gate") for (const kind of ENTRY_KINDS as readonly EntryKind[]) gate.block("acme", kind, "capture_precision");
    },
    storeSegments: (id, window) => segments.set(id, window),
    storeAttachment: (id) => attachments.add(id),
    refuseWith: (code, remedy) => {
      refusal = { code, remedy };
    },
    propose: (proposal: EntryProposal): Promise<ProposalResult> => {
      if (refusal !== null) return Promise.resolve({ outcome: "refused", ...refusal });
      sourceOf.set(proposal.source.quote, proposal.source.id);
      return port.propose(proposal);
    },
    settle: (ref, hours) => port.settle(ref, hours),
    isWaiting: (ref) => port.isWaiting(ref),
    retireOutdated: (scope, source, version, job) => port.retireOutdated(scope, source, version, job),
  };
}

describe("KindsProposalPort", () => {
  proposalPortContract(subject);
});
