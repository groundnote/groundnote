import type { z } from "zod";
import type { EntryKind } from "../../contracts/kinds.js";

/**
 * What a refusal of `details` tells a proposer (practice test 3, Q18: 199 MCP refusals, most of them one
 * missing field): the field, the kind of value it takes and a valid example of the kind, so an agent can
 * correct its call without a person.
 */

type DetailedKind = Exclude<EntryKind, "rule" | "note">;

const ENTITY = "an entity ref like entity/acme-e0001";

/** The fields of each kind's proposed details and the value each takes. */
export const DETAILS_FIELDS: Readonly<Record<DetailedKind, Readonly<Record<string, string>>>> = {
  fact: {
    subject: ENTITY,
    key: "a trait key like headcount, or null (set together with value)",
    value: "text, or null (set together with key)",
  },
  resolution: {
    subjects: "a list of 1 to 10 entity refs",
    decided_by: "a list of 1 to 10 entity refs",
    rationale_state: '"stated" or "not-stated"',
    rationale: "text of 10 to 1000 characters when rationale_state is stated, else null",
    rationale_quote: "the reason word for word, 20 to 2000 characters, when rationale_state is stated, else null",
    alternatives: "a list of up to 5 texts, [] when none",
  },
  commitment: {
    debtor: ENTITY,
    creditor: `${ENTITY}, or null`,
    due: '"YYYY-MM-DD" or "none"',
    due_basis: '"stated" or "derived" ("stated" when due is "none")',
  },
  question: {
    asked_by: `${ENTITY}, or null`,
    asked_of: `${ENTITY}, or null`,
  },
  trait: {
    person: "an entity ref of a person like entity/acme-e0001",
    key: "a trait key like contact.preferred_channel, or null (set together with value)",
    value: "text, or null (set together with key)",
    self_stated: "true or false",
  },
  event: {
    occurred: "a date of its precision: 2026-11-08T10:00:00Z, 2026-11-08 or 2026-11",
    precision: '"instant", "day" or "month"',
    participants: "a list of up to 20 entity refs, [] when none",
  },
};

/** One valid `details` per kind, checked against `PROPOSED_DETAILS` by a test. */
export const DETAILS_EXAMPLES: Readonly<Record<EntryKind, unknown>> = {
  rule: null,
  note: null,
  fact: { subject: "entity/acme-e0001", key: "headcount", value: "42" },
  resolution: {
    subjects: ["entity/acme-e0001"],
    decided_by: ["entity/acme-e0002"],
    rationale_state: "not-stated",
    rationale: null,
    rationale_quote: null,
    alternatives: [],
  },
  commitment: { debtor: "entity/acme-e0001", creditor: null, due: "2026-12-01", due_basis: "stated" },
  question: { asked_by: "entity/acme-e0001", asked_of: null },
  trait: { person: "entity/acme-e0001", key: "contact.preferred_channel", value: "phone", self_stated: true },
  event: { occurred: "2026-11-08", precision: "day", participants: ["entity/acme-e0001"] },
};

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The refusal of `value` as details of `kind`, from the first issue of its parse. */
export function detailsRefusal(kind: EntryKind, value: unknown, issue: z.core.$ZodIssue | undefined): string {
  if (kind === "rule" || kind === "note") return `details of a ${kind} must be null`;
  const fields = DETAILS_FIELDS[kind];
  const head = `details of a ${kind}:`;
  const example = `Example: ${JSON.stringify(DETAILS_EXAMPLES[kind])}`;
  const names = Object.keys(fields).join(", ");
  if (typeof value === "string") return `${head} details is text: send the object itself, not its JSON text. ${example}`;
  if (!isObject(value)) return `${head} details is an object with the fields ${names}. ${example}`;
  const missing = Object.keys(fields).find((field) => !(field in value));
  if (missing !== undefined) return `${head} ${missing} is missing; ${missing} is ${fields[missing] ?? ""}. ${example}`;
  if (issue === undefined) return `${head} invalid. ${example}`;
  if (issue.code === "unrecognized_keys") return `${head} unknown field ${issue.keys.join(", ")}; fields: ${names}. ${example}`;
  const field = String(issue.path[0] ?? "");
  const takes = fields[field];
  const problem = `${issue.path.join(".") || "details"} ${issue.message}`;
  return takes === undefined ? `${head} ${problem}. ${example}` : `${head} ${problem}; ${field} is ${takes}. ${example}`;
}
