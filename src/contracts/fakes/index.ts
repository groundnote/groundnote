/** Test doubles of the contracts; a test imports them, production code never does (docs/memory.md §12). */
export { FakeHandoffConnector, FakeIngestConnector, FakeLinkConnector, type FakePage } from "./connectors.js";
export { FakeExtractionModel, FakeExtractionProbe, FakeExtractionRunner, FakeLinkSettlePort, FakeQuoteSupportPort, FakeRelationJudge, FakeSourceVersionListener } from "./extraction.js";
export { FakeEntryReadPort, FakeEntryStatePort, type FakeEntryFacts } from "./entries.js";
export { FakeKnowledgeReadPort } from "./knowledge.js";
export { FakeHandoffPort, type FakeCommitment } from "./handoff.js";
export { FakeIdentityPort } from "./identity.js";
export { FakeProposalPort } from "./proposal.js";
export { FakeQualityGate } from "./quality.js";
export { FakeRedactionTargets } from "./redaction.js";
export { FakeSampleJudgePort } from "./sample-judge.js";
export { fakeKindRenderer, fakeKindRenderers } from "./rendering.js";
