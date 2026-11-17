import { readings } from "../../domain/quote-check.js";
import type { ExpectedStatement } from "./cases.js";

/** The source and quote of an entry head as the hit rule reads them. */
export interface HeadSource {
  id: string;
  quote: string;
}

/**
 * eval/nutzen/SCHNITT.md §2.1: a head hits an expected statement when it comes from the same source and its stored
 * quote holds the cited sentence, or is held by it and at least half as long. Unlike `sameText` of the quality set,
 * there is no upper bound: a stored quote that holds the cited sentence is what the agent reads, however long.
 * Kind is not compared: re-extraction may turn a note into a fact. Both quotes are read as `readings` reads a source
 * (normalised, mail markers dropped, a hyphen at a line end both ways), so a quote copied from a mail matches.
 */
export function hits(head: HeadSource, expected: ExpectedStatement): boolean {
  if (head.id !== expected.source.id) return false;
  const cited = readings(expected.quote);
  return readings(head.quote).some((stored) => cited.some((e) => holds(stored, e)));
}

function holds(stored: string, cited: string): boolean {
  if (stored === "" || cited === "") return false;
  return stored.includes(cited) || (cited.includes(stored) && stored.length * 2 >= cited.length);
}

/** Whether the head hits any of the expected statements. */
export function hitsAny(head: HeadSource, expected: readonly ExpectedStatement[]): boolean {
  return expected.some((statement) => hits(head, statement));
}
