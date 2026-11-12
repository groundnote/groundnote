import { readFileSync } from "node:fs";

/** What every judge of the pre-filter shares: the question and the labelled mails. */

/** Fixed text of the measurement; changing it is a re-measure. */
export const PREFILTER_QUESTION = {
  question: "Does this e-mail contain a statement, agreement, decision, deadline, price or fact that a company should store because it will still matter later?",
  criteria: {
    true: "The mail states something lasting: a rule, an agreement, a decision, a deadline, a price, a term or a fact about a customer, supplier or process, even if it is short.",
    false: "The mail carries nothing lasting: notification, newsletter, advertising, delivery or login notice, out-of-office reply, thanks, greeting or a bare yes without content.",
  },
} as const;

/** A labelled mail: `label` 1 = the extraction stored something (`done`), 0 = `empty`. */
export interface Item {
  id: string;
  scope: string;
  label: 0 | 1;
  text: string;
}

export function load(path: string): Item[] {
  const raw = readFileSync(path, "utf8").trim();
  const values: unknown[] = raw.startsWith("[") ? (JSON.parse(raw) as unknown[]) : raw.split("\n").filter((l) => l.trim() !== "").map((l) => JSON.parse(l) as unknown);
  return values.map((v) => {
    const o = v as Partial<Item>;
    if (typeof o.id !== "string" || typeof o.scope !== "string" || (o.label !== 0 && o.label !== 1) || typeof o.text !== "string") throw new Error("item without id, scope, label 0|1 and text");
    return { id: o.id, scope: o.scope, label: o.label, text: o.text };
  });
}
