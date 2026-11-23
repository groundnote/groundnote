import { afterEach, describe, expect, it } from "vitest";
import { parseConfig } from "../../src/config/file.js";
import { reportDuplicates } from "../../src/domain/duplicates.js";
import { ProposalRequest } from "../../src/domain/proposal-schemas.js";
import { searchSettings } from "../../src/domain/rules.js";
import { jsonLogger } from "../../src/log.js";
import { redact } from "../../src/redaction/redact.js";
import { resolveOptions } from "../../src/search/lexical/options.js";
import { validConfig } from "../support/config.js";
import { closeStores, NOW, type Stores } from "../support/db.js";
import { addRule, searchScopes, supersede } from "../search/support.js";

const QUOTE = "bei den schwarzen Haken müssen wir immer erst die Lieferzeit abfragen";
const CONFIG = parseConfig(validConfig());

describe("possible_duplicates over the same source once the head was erased (D473, R9)", () => {
  const opened: Stores[] = [];
  afterEach(() => {
    for (const s of opened.splice(0)) closeStores(s);
  });

  it("drops the erased successor B that a same-source rule A resolves to, and does not fall back to A", async () => {
    const { stores, acme: db } = searchScopes();
    opened.push(stores);
    const a = addRule(db, { status: "confirmed", statement: "Schwarze Haken immer erst nach Rückfrage der Lieferzeit bestellen.", quote: QUOTE, sourceId: "jamie:m1", validFrom: "2026-01-05" });
    const b = addRule(db, { status: "confirmed", statement: "Schwarze Haken nur nach Rückfrage der Lieferzeit bestellen.", quote: QUOTE, sourceId: "jamie:m1", validFrom: "2026-03-02", supersedes: a });
    supersede(db, a, b, "2026-03-01");
    // Words stage a does not find in A or B, so only the same source brings them in; they are the placeholder the erasure
    // leaves in B's statement, so B's row would still clear the floor of §15.4a (`score` with the same source).
    const request = ProposalRequest.parse({
      scope: "acme", kind: "rule", statement: "Redacted, see tombstone.", source: { kind: "jamie", id: "jamie:m1", quote: QUOTE, timestamp_s: 120 },
      said_at: "2026-03-12T09:00:00Z", speaker: null, relations: [], keywords: [], valid_from: "2026-03-12", supersedes: null,
    }) as ProposalRequest;
    const context = { grantId: "service:1", now: NOW, search: searchSettings(CONFIG) };
    const refs = (): string[] => reportDuplicates(db, request, "acme-0099", "jamie:m1", context).map((r) => r.ref);
    expect(refs()).toEqual([`rule/${b}@2`]);
    await redact(
      { ops: stores.ops, scopes: stores.scopes, lexical: resolveOptions({}), backup: CONFIG.backup, log: jsonLogger(() => undefined), now: () => NOW },
      { scope: "acme", targets: [`rule/${b}`], category: "erasure-request", rotateKey: false, decidedBy: "person:1", decidedByIdentity: "anna@example.org", channel: "approval", audit: () => undefined },
    );
    expect(refs()).toEqual([]);
  });
});
