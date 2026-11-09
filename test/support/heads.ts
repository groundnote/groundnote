import type { AnyHead, CompactBundle, CompactHead, Head } from "../../src/search/schemas.js";

/** The head of a bundle that must be an entry; a passage head (D404) fails the test. */
export function ruleHead(bundle: { head: AnyHead } | undefined): Head {
  if (bundle === undefined) throw new Error("no bundle");
  if (bundle.head.kind === "passage") throw new Error(`expected an entry head, got ${bundle.head.ref}`);
  return bundle.head;
}

/** The compact head of a bundle that must be an entry. */
export function compactRuleHead(bundle: CompactBundle | undefined): CompactHead {
  if (bundle === undefined) throw new Error("no bundle");
  if (bundle.head.kind === "passage") throw new Error(`expected an entry head, got ${bundle.head.ref}`);
  return bundle.head;
}
