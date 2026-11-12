import fc from "fast-check";
import type { Stores } from "../support/db.js";
import { addRule, searchScopes } from "../search/support.js";

export const FTS_SYNTAX = ['"', "*", "NEAR(", ")", "(", ":", "^", "-", "+", "{", "}", "AND", "OR", "NOT", "keywords:", "statement:", "{keywords statement}:", "rule_fts:", "NEAR(a b, 2)", "''", "\\", "\u0000"];

export const words = fc.constantFrom("zebra", "haken", "lieferzeit", "stall", "noon", "keywords", "statement", "and", "or", "not", "near");
export const mixed = fc.array(fc.oneof(words, fc.constantFrom(...FTS_SYNTAX), fc.string({ unit: "binary", maxLength: 8 })), { minLength: 1, maxLength: 12 }).map((p) => p.join(" ")).filter((t) => t.length >= 1);

/** The world of F5: one rule names the zebra in its keywords, one in its statement, and beta has its own. */
export function ftsWorld(): { stores: Stores; inKeywords: string; inStatement: string } {
  const scopes = searchScopes();
  const inKeywords = addRule(scopes.acme, { status: "confirmed", keywords: ["zebra", "streifen"], statement: "Only the keyword column names the animal here." });
  const inStatement = addRule(scopes.acme, { status: "confirmed", keywords: ["pferd", "stall"], statement: "The zebra must be fed before noon every day." });
  addRule(scopes.acme, { status: "confirmed" });
  addRule(scopes.beta, { status: "confirmed", scope: "beta", keywords: ["zebra"], statement: "Beta scope also mentions the zebra rule." });
  return { stores: scopes.stores, inKeywords, inStatement };
}
