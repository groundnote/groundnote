import type { Db } from "../db/connection.js";

/**
 * After an adoption without a person (intake, source refresh, quote support settle): the links that
 * waited only for this rule get their turn (D309), as after a person's confirm. The structure policy
 * lies outside the cut of src/decision/policy (docs/approval-modes.md §14), so the memory runtime binds
 * `releaseLinksAt` of src/structure/policy/adopt.ts and hands it down.
 */
export type ReleaseLinks = (db: Db, ruleRef: string, now: Date) => void;
