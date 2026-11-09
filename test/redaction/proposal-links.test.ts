import { describe, expect, it } from "vitest";
import { requiredMissing } from "../../src/redaction/redact.js";
import { dependentsOf } from "../../src/redaction/targets.js";
import { insert } from "../support/db.js";
import { redactionScope } from "../support/redaction.js";

const AT = "2026-11-09T00:00:00Z";

/** Rule acme-0002 with the link the redaction seed gives it and one that followed its proposal (D416). */
function scope(): ReturnType<typeof redactionScope> {
  const db = redactionScope();
  insert(db, "link", {
    follows_proposal: 1, seq: 5, id: "acme-l0005", from_ref: "rule/acme-0002", to_ref: "rule/acme-0001", type: "corroborates", origin: "proposed", confidence: null,
    reason: "Bitte die Lieferzeit erst abfragen.", evidence: "Bitte die Lieferzeit erst abfragen.", valid_from: AT, valid_to: null, created_at: AT, created_by: "service:extraction",
  });
  return db;
}

describe("a redaction of a rule takes the links that copy its quote (D416)", () => {
  it("offers a link that followed the proposal as required, every other link as before", () => {
    const db = scope();
    const links = dependentsOf(db, { kind: "rule", id: "acme-0002" }).dependents.filter((d) => d.kind === "link");
    expect(links).toEqual([
      { ref: "link/acme-l0004", kind: "link", preselected: true, required: false },
      { ref: "link/acme-l0005", kind: "link", preselected: true, required: true },
    ]);
    expect(dependentsOf(db, { kind: "rule", id: "acme-0001" }).dependents.find((d) => d.ref === "link/acme-l0005")?.required).toBe(false);
  });

  it("names a required link the targets left out, and nothing once they hold it", () => {
    const db = scope();
    expect(requiredMissing(db, "rule/acme-0002", ["rule/acme-0002", "link/acme-l0004"])).toEqual(["link/acme-l0005"]);
    expect(requiredMissing(db, "rule/acme-0002", ["rule/acme-0002", "link/acme-l0005"])).toEqual([]);
  });
});
