import { describe, expect, it } from "vitest";
import { requiredMissing } from "../../src/redaction/redact.js";
import { dependentsOf } from "../../src/redaction/targets.js";
import { insert } from "../support/db.js";
import { addEntity, MAIL, redactionScope } from "../support/redaction.js";

const AT = "2026-11-09T00:00:00Z";

/** Rule acme-0002 with the link the redaction seed gives it and one that followed its proposal (D416). */
function scope(before = 0): ReturnType<typeof redactionScope> {
  const db = redactionScope();
  for (let i = 0; i < before; i += 1) {
    const entity = addEntity(db, 100 + i, null);
    insert(db, "link", {
      follows_proposal: 0, seq: 5 + i, id: `acme-l${String(5 + i).padStart(4, "0")}`, from_ref: "rule/acme-0002", to_ref: `entity/${entity}`, type: "concerns", origin: "proposed",
      confidence: 0.9, reason: "nennt die Abteilung", evidence: null, valid_from: AT, valid_to: null, created_at: AT, created_by: "agent:1",
    });
  }
  const seq = 5 + before;
  insert(db, "link", {
    follows_proposal: 1, seq, id: `acme-l${String(seq).padStart(4, "0")}`, from_ref: "rule/acme-0002", to_ref: "rule/acme-0001", type: "corroborates", origin: "proposed", confidence: null,
    reason: "Bitte die Lieferzeit erst abfragen.", evidence: "Bitte die Lieferzeit erst abfragen.", valid_from: AT, valid_to: null, created_at: AT, created_by: "service:extraction",
  });
  return db;
}

describe("a redaction of a rule takes the links that copy its quote (D416)", () => {
  it("offers a link that followed the proposal as required, every other link as before", () => {
    const db = scope();
    const links = dependentsOf(db, { kind: "rule", id: "acme-0002" }).dependents.filter((d) => d.kind === "link");
    expect(links).toEqual([
      { ref: "link/acme-l0005", kind: "link", preselected: true, required: true },
      { ref: "link/acme-l0004", kind: "link", preselected: true, required: false },
    ]);
    expect(dependentsOf(db, { kind: "rule", id: "acme-0001" }).dependents.find((d) => d.ref === "link/acme-l0005")?.required).toBe(false);
  });

  it("names a required link the targets left out, and nothing once they hold it", () => {
    const db = scope();
    expect(requiredMissing(db, "rule/acme-0002", ["rule/acme-0002", "link/acme-l0004"])).toEqual(["link/acme-l0005"]);
    expect(requiredMissing(db, "rule/acme-0002", ["rule/acme-0002", "link/acme-l0005"])).toEqual([]);
  });

  it("a redaction of the source the rule quotes takes the link too: the rule loses its quote there (S-A)", () => {
    const db = scope();
    const link = dependentsOf(db, { kind: "source", id: MAIL }).dependents.find((d) => d.ref === "link/acme-l0005");
    expect(link).toEqual({ ref: "link/acme-l0005", kind: "link", preselected: true, required: true });
    expect(requiredMissing(db, `source/${MAIL}`, [`source/${MAIL}`])).toEqual(["link/acme-l0005"]);
  });

  it("offers and checks a required link even behind more dependents than the list shows (S-B)", () => {
    const db = scope(60);
    const { dependents, truncated } = dependentsOf(db, { kind: "rule", id: "acme-0002" });
    expect(truncated).toBeGreaterThan(0);
    expect(dependents.filter((d) => d.required).map((d) => d.ref)).toEqual(["link/acme-l0065"]);
    expect(requiredMissing(db, "rule/acme-0002", ["rule/acme-0002"])).toEqual(["link/acme-l0065"]);
  });
});
