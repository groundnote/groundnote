import type { MandatoryException } from "../config/approval.js";
import type { Db } from "../db/connection.js";
import { relationsDropped } from "../domain/kinds/dropped-relations.js";
import { keyedReader, type KeyedReader } from "../domain/keyed-opposites.js";
import { confirmsReader, type Confirms, type ConfirmsReader, type ConfirmsRules } from "./confirms.js";
import { conflictsOf, heldFromDefaultView, storedExceptions } from "./level.js";

/**
 * Whether a front end (`access.delegate`) shows everything that counts for deciding a statement with this mandatory
 * exception (architecture.md §17.6a). `false`: the person needs the approval page, which shows the statement beside what it
 * contradicts, the source beside the quote or the subtree it moves. Every exception is listed, so a new one does not compile
 * until someone has decided it. Code, not configuration (invariant 12).
 */
const ANSWERED_THERE: Readonly<Record<MandatoryException, boolean>> = {
  payment: true,
  secret: false,
  contradiction: false,
  "external-sensitive": true,
  injection: false,
  "unchecked-quote": false,
  uncertain: true,
  access: false,
  "large-subtree": false,
  volume: true,
  "quality-gate": true,
  "quote-support": true,
  "one-off": true,
};
const ANSWERED: ReadonlySet<string> = new Set(Object.entries(ANSWERED_THERE).flatMap(([exception, there]) => (there ? [exception] : [])));

export interface Answerability {
  /** The default view holds the statement (`heldFromDefaultView`), so none of its text goes to the front end. */
  held: boolean;
  /** What a yes confirms besides the statement; `null` while it is held, or where a front end cannot show all of it. */
  confirms: Confirms | null;
  /** The judge did not find the statement borne out by its quote (`quote-support`), so the person compares the two. */
  quoteDoubted: boolean;
  /** A yes or no from the front end may decide it; `false`: only the approval page. */
  answerable: boolean;
}

/** What the rule reads beside one statement. A list asks through one, so nothing of the scope is read once per head. */
export interface AnswerReading {
  keyed: KeyedReader;
  confirms: ConfirmsReader;
}

export function answerReading(db: Db, rules: ConfirmsRules, keyed: KeyedReader = keyedReader(db)): AnswerReading {
  return { keyed, confirms: confirmsReader(db, rules) };
}

/**
 * The one rule for reading and answering asks from a front end, for a statement a decision can still change
 * (`undecidableOf`). Only the approval page decides what the default view holds, which includes every statement without a
 * classification, what a front end cannot show in full ({@link Confirms}), one with an exception it needs its context for,
 * one with an open conflict, and one that replaces another: a yes would end that second statement unseen.
 */
export function answerabilityOf(db: Db, ruleId: string, version: number, reading: AnswerReading): Answerability {
  if (heldFromDefaultView(db, ruleId, version)) return { held: true, confirms: null, quoteDoubted: false, answerable: false };
  const exceptions = storedExceptions(db, ruleId, version) ?? [];
  // A yes would confirm the statement without the relation it lost, and only the approval page says that it did (D502).
  const confirms = relationsDropped(db, ruleId) > 0 ? null : reading.confirms(ruleId, version);
  const shown = { held: false, confirms, quoteDoubted: exceptions.includes("quote-support" satisfies MandatoryException) };
  if (confirms === null || !exceptions.every((exception) => ANSWERED.has(exception))) return { ...shown, answerable: false };
  const supersedes = db.prepare("SELECT supersedes FROM rule_version WHERE rule_id = ? AND version = ?").pluck().get(ruleId, version) as string | null;
  if (supersedes !== null) return { ...shown, answerable: false };
  const conflicts = conflictsOf(db, ruleId, "all", reading.keyed);
  return { ...shown, answerable: conflicts.refs.length === 0 && !conflicts.more };
}
