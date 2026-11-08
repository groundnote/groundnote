import { describe, expect, it } from "vitest";
import { ENTRY_KINDS, PROPOSED_DETAILS } from "../../../src/contracts/kinds.js";
import { DETAILS_EXAMPLES, DETAILS_FIELDS, parseProposedDetails } from "../../../src/domain/kinds/details.js";

/** Finding Q18 of practice test 3 (docs/practice-findings.md): a refusal of `details` names the field and shows an example. */

const message = (kind: (typeof ENTRY_KINDS)[number], details: unknown): string => {
  const checked = parseProposedDetails(kind, details);
  if (checked.ok) throw new Error("details passed");
  return checked.message;
};

describe("Q18: a refusal of details lets the agent correct itself", () => {
  it.each(ENTRY_KINDS)("the example of a %s is valid", (kind) => {
    expect(PROPOSED_DETAILS[kind].safeParse(DETAILS_EXAMPLES[kind]).success).toBe(true);
  });

  it.each(Object.keys(DETAILS_FIELDS) as (keyof typeof DETAILS_FIELDS)[])("the help of a %s names exactly the fields of its schema", (kind) => {
    expect(Object.keys(DETAILS_FIELDS[kind]).sort()).toEqual(Object.keys(PROPOSED_DETAILS[kind].shape).sort());
  });

  it.each([
    ["commitment", { debtor: "entity/acme-e0001", creditor: null, due_basis: "stated" }, "due", '"YYYY-MM-DD" or "none"'],
    ["fact", { subject: "entity/acme-e0001", value: "42" }, "key", "trait key"],
    ["commitment", { creditor: null, due: "none", due_basis: "stated" }, "debtor", "entity/"],
    ["resolution", { subjects: ["entity/acme-e0001"], rationale_state: "not-stated", rationale: null, rationale_quote: null, alternatives: [] }, "decided_by", "list of 1 to 10 entity refs"],
  ] as const)("a %s without %s names it as missing, with its kind of value", (kind, details, field, hint) => {
    const text = message(kind, details);
    expect(text).toContain(`${field} is missing`);
    expect(text).toContain(hint);
    expect(text).toContain(`Example: ${JSON.stringify(DETAILS_EXAMPLES[kind])}`);
  });

  it("names details sent as JSON text instead of an object", () => {
    const text = message("commitment", JSON.stringify(DETAILS_EXAMPLES.commitment));
    expect(text).toContain("details is text: send the object itself, not its JSON text");
    expect(text).toContain(`Example: ${JSON.stringify(DETAILS_EXAMPLES.commitment)}`);
  });

  it("names a wrong value with the value the field takes", () => {
    const text = message("commitment", { ...(DETAILS_EXAMPLES.commitment as Record<string, unknown>), due: "Freitag" });
    expect(text).toContain("due");
    expect(text).toContain('"YYYY-MM-DD" or "none"');
  });

  it("names an unknown field and the fields the kind has", () => {
    const text = message("question", { asked_by: null, asked_of: null, subject: "entity/acme-e0001" });
    expect(text).toContain("subject");
    expect(text).toContain("fields: asked_by, asked_of");
  });

  it("tells that a rule and a note take null", () => {
    expect(message("rule", {})).toContain("details of a rule must be null");
  });
});
