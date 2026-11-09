import { parseRuleRef, ruleRef } from "../domain/ids.js";
import type { FeedbackItem, FeedbackRequest } from "./schemas.js";
import type { ScopeOpener } from "./search.js";

export type FeedbackResult = { kind: "stored"; stored: number } | { kind: "not-found" };

interface Item {
  ref: string;
  verdict: "relevant" | "irrelevant" | "missing";
}

/** The scopes named by the refs of a feedback request, for the scope check (section 5.2 step 2). */
export function feedbackScopes(request: FeedbackRequest): string[] {
  return [...new Set([...request.bundles.map(scopeOfItem), ...request.missing.map(scopeOfRef)])];
}

/** A rule ref names its scope; a passage verdict names it beside the ref (D404). */
function scopeOfItem(item: FeedbackItem): string {
  return "scope" in item ? item.scope : scopeOfRef(item.ref);
}

function scopeOfRef(ref: string): string {
  const parsed = parseRuleRef(ref);
  if (parsed === null) throw new RangeError(`not a rule ref: ${ref}`);
  return parsed.scope;
}

/**
 * Section 6.5: every scope of the refs needs a `search_log` row with this id,
 * `operation = 'search'` and the caller's grant, else nothing is stored (`not-found`; a search of
 * another grant looks exactly like an unknown id). One `feedback` row per item, in the
 * item's scope; a verdict keeps `rule/<id>@<n>` or the passage ref, a missing rule is stored as `rule/<id>`.
 */
export function storeFeedback(
  deps: { scopes: ScopeOpener; now: () => Date },
  grantId: string,
  searchId: string,
  request: FeedbackRequest,
): FeedbackResult {
  const byScope = new Map<string, Item[]>();
  const add = (ref: string, verdict: Item["verdict"], scope: string): void => {
    const items = byScope.get(scope) ?? [];
    items.push({ ref, verdict });
    byScope.set(scope, items);
  };
  for (const b of request.bundles) add(b.ref, b.verdict, scopeOfItem(b));
  for (const ref of request.missing) {
    const parsed = parseRuleRef(ref);
    if (parsed === null) throw new RangeError(`not a rule ref: ${ref}`);
    add(ruleRef(parsed.id), "missing", parsed.scope);
  }

  const targets = [...byScope].map(([scope, items]) => ({ db: deps.scopes.open(scope), items }));
  for (const { db } of targets) {
    const logged = db
      .prepare("SELECT 1 FROM search_log WHERE id = ? AND operation = 'search' AND grant_id = ?")
      .get(searchId, grantId);
    if (logged === undefined) return { kind: "not-found" };
  }

  const givenAt = deps.now().toISOString();
  let stored = 0;
  for (const { db, items } of targets) {
    const insert = db.prepare(
      "INSERT INTO feedback (search_id, ref, verdict, given_by, given_at) VALUES (?, ?, ?, ?, ?)",
    );
    db.transaction(() => {
      for (const item of items) insert.run(searchId, item.ref, item.verdict, grantId, givenAt);
    })();
    stored += items.length;
  }
  return { kind: "stored", stored };
}
