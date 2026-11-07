import { ENTRY_KINDS, type EntryKind } from "../../contracts/kinds.js";
import type { KindRenderer, KindRenderers, RenderableEntry } from "../../contracts/ports.js";

/**
 * One line per entry for pages and bundles (docs/memory.md §5, §9). Plain text: the statement and the
 * free text of `details` stay foreign, and `src/security/model-output.ts` frames them where a model
 * reads the line. Only what code knows is added: due dates, states, keys. "Overdue" is computed by
 * the reader at answer time and never here, so a line does not age while cached.
 */

const LABEL: Readonly<Record<EntryKind, string>> = {
  rule: "Rule",
  note: "Note",
  fact: "Fact",
  resolution: "Decision",
  commitment: "Commitment",
  question: "Open question",
  trait: "Trait",
  event: "Event",
};

type Details = Record<string, unknown>;

function field(details: unknown, name: string): unknown {
  return details !== null && typeof details === "object" ? (details as Details)[name] : undefined;
}

const text = (value: unknown): string | null => (typeof value === "string" ? value : null);

function suffix(kind: EntryKind, details: unknown): string[] {
  // A source tombstone leaves the `Redacted` shape in place of the fields: no state is known then.
  if (field(details, "redacted") !== undefined) return ["details redacted"];
  switch (kind) {
    case "fact":
    case "trait": {
      const key = text(field(details, "key"));
      const value = text(field(details, "value"));
      return key === null || value === null ? [] : [`${key}: ${value}`];
    }
    case "resolution":
      return field(details, "rationale_state") === "not-stated" ? ["rationale not stated"] : [];
    case "commitment": {
      const due = text(field(details, "due"));
      const basis = field(details, "due_basis") === "derived" ? " (derived)" : "";
      const state = text(field(details, "state"));
      return [due === null || due === "none" ? "no due date" : `due ${due}${basis}`, ...(state === null ? [] : [state])];
    }
    case "question":
      return [text(field(details, "state")) ?? "open"];
    case "event": {
      const occurred = text(field(details, "occurred"));
      return occurred === null ? [] : [`on ${occurred}`];
    }
    case "rule":
    case "note":
      return [];
  }
}

export function kindRenderer(kind: EntryKind): KindRenderer {
  return {
    kind,
    label: () => LABEL[kind],
    line: (entry: RenderableEntry) => {
      const extra = suffix(kind, entry.details);
      return `${LABEL[kind]}: ${entry.line.statement}${extra.length === 0 ? "" : ` [${extra.join("; ")}]`}`;
    },
  };
}

export function kindRenderers(): KindRenderers {
  return Object.fromEntries(ENTRY_KINDS.map((kind) => [kind, kindRenderer(kind)])) as Record<EntryKind, KindRenderer>;
}
