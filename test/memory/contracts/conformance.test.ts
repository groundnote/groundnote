import { findSecrets } from "../../../src/decision/policy/secrets.js";
import { ContextPack, ExtractionResult } from "../../../src/contracts/extraction.js";
import {
  FakeEntryReadPort,
  FakeEntryStatePort,
  FakeExtractionProbe,
  FakeHandoffConnector,
  FakeHandoffPort,
  FakeIdentityPort,
  FakeIngestConnector,
  FakeKnowledgeReadPort,
  FakeLinkConnector,
  FakeProposalPort,
  FakeQualityGate,
  FakeLinkSettlePort,
  FakeQuoteSupportPort,
  FakeRedactionTargets,
  FakeRelationJudge,
  FakeSourceVersionListener,
} from "../../../src/contracts/fakes/index.js";
import type { DerivedTarget, WriteConnection } from "../../../src/contracts/ports.js";
import { REDACTION_COLUMNS } from "../../../src/db/redaction-columns.js";
import {
  entryReadPortContract,
  entryStatePortContract,
  extractionProbeContract,
  handoffConnectorContract,
  handoffPortContract,
  identityPortContract,
  ingestConnectorContract,
  knowledgeReadPortContract,
  linkConnectorContract,
  linkSettlePortContract,
  proposalPortContract,
  qualityGatePortContract,
  quoteSupportPortContract,
  redactionTargetsContract,
  relationJudgeContract,
  sourceVersionListenerContract,
} from "../../fixtures/contracts/conformance.js";
import { validFixture } from "../../fixtures/contracts/index.js";

const NO_WRITES: WriteConnection = {
  prepare: () => {
    throw new Error("the fake writes nothing");
  },
};

const list = validFixture("extraction/extraction-result", "list-with-new-handle", ExtractionResult);
if (list.nothing_found) throw new Error("the fixture holds a list");

proposalPortContract((judge) => new FakeProposalPort(judge, (texts) => findSecrets(texts).length > 0, () => true));
identityPortContract(() => new FakeIdentityPort());
handoffConnectorContract(() => new FakeHandoffConnector());
handoffPortContract((target) => new FakeHandoffPort(target), () => new FakeHandoffConnector());
sourceVersionListenerContract(() => {
  const listener = new FakeSourceVersionListener();
  return { listener, tx: NO_WRITES, jobs: () => listener.jobs };
});
entryStatePortContract(() => new FakeEntryStatePort());
entryReadPortContract(() => new FakeEntryReadPort());
knowledgeReadPortContract((items, history) => new FakeKnowledgeReadPort(items, history));
extractionProbeContract((entries) => new FakeExtractionProbe(entries), validFixture("extraction/context-pack", "first-version", ContextPack), list.entries);
linkSettlePortContract(() => {
  const port = new FakeLinkSettlePort();
  return {
    port,
    held: (scope, linkId) => { port.hold(scope, linkId); },
    lost: (scope, linkId) => { port.loseEligibility(scope, linkId); },
    endWaits: (scope, linkId) => { port.endWaits(scope, linkId); },
    endSettled: (scope, linkId) => { port.endSettled(scope, linkId); },
    gate: () => { port.exception = "quality-gate"; },
  };
});
quoteSupportPortContract(() => new FakeQuoteSupportPort());
relationJudgeContract((verdict) => new FakeRelationJudge(verdict));
qualityGatePortContract(() => new FakeQualityGate());

const DERIVED: readonly DerivedTarget[] = [{ table: "knowledge_page", keys: { entity: "entity" } }];
redactionTargetsContract(() => new FakeRedactionTargets(REDACTION_COLUMNS, DERIVED));

ingestConnectorContract(
  () => new FakeIngestConnector("notion"),
  (refs) => ({
    headers: new Headers({ "x-fake-signature": "valid" }),
    body: new TextEncoder().encode(JSON.stringify({ refs, text: "Inhalt eines Ereignisses" })),
  }),
);
linkConnectorContract(() => new FakeLinkConnector(), { input: "fake-12", ref: "fake-12" }, ["", "fake", "fake-", "fake-12 und mehr", "https://example.org/fake-12"]);
