import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { DocumentChange, ForeignDocument, HandoffItem, HandoffReport, HandoffStatusEvent, LiveHint, OutboundEntry, handoffKey } from "../../../src/contracts/connector.js";
import { schemaContract } from "../../fixtures/contracts/conformance.js";
import { validFixture } from "../../fixtures/contracts/index.js";

schemaContract("connector/foreign-document", ForeignDocument);
schemaContract("connector/document-change", DocumentChange);
schemaContract("connector/live-hint", LiveHint);
schemaContract("connector/handoff-item", HandoffItem);
schemaContract("connector/outbound-entry", OutboundEntry);
schemaContract("connector/handoff-report", HandoffReport);
schemaContract("connector/handoff-status-event", HandoffStatusEvent);

describe("ForeignDocument", () => {
  it("the example's hash is the hash of its segments", () => {
    const document = validFixture("connector/foreign-document", "page", ForeignDocument);
    const fulltext = document.segments.map((s) => s.text).join("\n");
    expect(document.fulltext_sha256).toBe(createHash("sha256").update(fulltext).digest("hex"));
  });
});

describe("handoffKey", () => {
  it("names the commitment and not a version, and fits `outbound_log.key`", () => {
    const key = handoffKey("acme", "rule/acme-0001@1");
    expect(key).toBe("groundnote:acme:rule/acme-0001");
    expect(handoffKey("acme", "rule/acme-0001@12")).toBe(key);
    expect(handoffKey("acme", "rule/acme-0001")).toBe(key);
    expect(handoffKey("acme", "rule/acme-0002@1")).not.toBe(key);
    expect(handoffKey("beta", "rule/acme-0001@1")).not.toBe(key);
    const example = validFixture("connector/outbound-entry", "pending", OutboundEntry);
    expect(OutboundEntry.safeParse({ ...example, key }).success).toBe(true);
  });
});
