import { MANDATORY_EXCEPTIONS, type MandatoryException } from "../config/approval.js";
import type { Db } from "../db/connection.js";
import { ruleRef, scopeOfRuleId } from "../domain/ids.js";
import { keyedReader, OPPOSABLE, type KeyedReader } from "../domain/keyed-opposites.js";
import { proposalTexts } from "../domain/kinds/proposal-texts.js";
import { requestOf, type StoredRow } from "../domain/kinds/stored-request.js";
import { hasLookalikeWord } from "../text/skeleton.js";
import { CONFLICT_SCAN, type Trust, type TrustBasis } from "./schemas.js";

/**
 * The mandatory exceptions (docs/approval-modes.md §5.4) that keep a proposal out of the default view (§17.2, D445, E-008
 * item 1): text that tries to steer the reader (`injection`) and credentials (`secret`) must not reach a model at all.
 * Listed, not derived: every other exception (payment data, external-sensitive text, doubt, a contradiction, volume, …)
 * is shown, marked `unconfirmed` (or `conflict`, V2) with its exceptions named in `trust.exceptions`, because holding them
 * left a search with nothing to find (17 of 25 mail proposals of the live check carried one). `injection` that rests only
 * on `encoded-payload` in the source's body is shown too (D489, {@link heldInjection}); it stays a mandatory exception.
 */
export const HELD_EXCEPTIONS: readonly MandatoryException[] = ["injection", "secret"];
const HELD: ReadonlySet<string> = new Set(HELD_EXCEPTIONS);

/**
 * The doubts (§5.1) that keep a proposal out of the default view as well, though their exception (`uncertain`) is shown.
 * `mixed-script`: a word with letters of two scripts is obfuscation the injection detector may not see through, since its
 * skeleton folds only the letters of `CONFUSABLES` (an Armenian `օ` stays); no classification of the r3 database copies of
 * 2026-11-18 carried it, with up to 437 proposals with `uncertain` per copy (E-008 item 1, security round 1, S1).
 * `classifier-error`: a classification that failed has looked for no `injection` or `secret`, so it holds like none at
 * all (fail closed, security round 2, S6). `combining-mark` and `non-ascii-digits`: marks the skeleton drops and digits
 * the shapes do not read hide words and numbers the same way; neither occurred in the r3 copies (round 2, automatic check).
 */
export const HELD_DOUBTS: readonly string[] = ["mixed-script", "classifier-error", "combining-mark", "non-ascii-digits"];

/**
 * The texts of S that are the body of the source (`excerpt` of a mail, the `window` of a chat day, a page or a meeting, an
 * `attachment:<n>`), as the detector stores its field: an `encoded-payload` there alone keeps a proposal in the default
 * view (D489, decision of the coordinator on E-055), since the body never reaches a reader through the proposal. In the
 * proposal itself, in the title or the sender it holds as before, and every other signal holds wherever it stands.
 */
const BODY_FIELD = /^(?:excerpt|window|attachment:\d+)$/u;

/**
 * Whether the stored `injection` keeps the proposal out of the default view: unless every detector hit is an
 * `encoded-payload` in a body field. Without a hit (an exception kept from an earlier classification, D455) it holds,
 * fail closed.
 */
function heldInjection(detector: readonly string[]): boolean {
  return detector.length === 0 || detector.some((hit) => {
    const at = hit.lastIndexOf("@");
    return hit.slice(0, at) !== "encoded-payload" || !BODY_FIELD.test(hit.slice(at + 1));
  });
}

/** The default view's reading of the stored exceptions: `secret` always, `injection` by {@link heldInjection}. */
function heldException(exceptions: readonly string[], detector: readonly string[]): boolean {
  return exceptions.some((e) => HELD.has(e) && (e !== "injection" || heldInjection(detector)));
}

interface HoldRow {
  /** The exceptions, patterns and detector hits of the newest classification up to the version as stored; null when there is none. */
  exceptions: string | null;
  patterns: string | null;
  detector: string | null;
  replaced: number;
  checked: number;
}

/**
 * A text of the version holds a word that imitates Latin with letters no table folds (`hasLookalikeWord`). The texts are
 * those the classification scans (`proposalTexts`: statement, quote, link, keywords, relations, speaker, the text and
 * reading fields of the details), read here, not in the classification, so it holds for every sender and for proposals
 * classified before it (security round 2, S4). None of the proposals of the r3 database copies of 2026-11-18 had such a
 * word.
 */
function blended(db: Db, ruleId: string, version: number): boolean {
  const row = db.prepare("SELECT * FROM rule_version WHERE rule_id = ? AND version = ?").get(ruleId, version) as StoredRow | undefined;
  if (row === undefined) return false;
  return proposalTexts(requestOf(scopeOfRuleId(ruleId) ?? "", row)).some((scanned) => hasLookalikeWord(scanned.text));
}

/**
 * What decides whether a proposal waits for a person before it may be read or attested: the newest classification up to
 * the version, whether it was replaced (`proposal_replaced`, it left the queues for its successor), and whether the newest
 * source check up to it lost the quote or held a suspect speaker label back. Both checks are read, not a classification:
 * on a proposal never confirmed the source refresh writes no version, and `classification` is unique per version (D126).
 */
function holdOf(db: Db, ruleId: string, version: number): { exceptions: readonly string[] | null; detector: readonly string[]; doubted: boolean; replaced: boolean; checked: boolean } {
  const row = db
    .prepare(
      `WITH newest AS (SELECT exceptions, patterns, detector FROM classification WHERE rule_id = @id AND version <= @version ORDER BY id DESC LIMIT 1)
       SELECT (SELECT exceptions FROM newest) AS exceptions, (SELECT patterns FROM newest) AS patterns, (SELECT detector FROM newest) AS detector,
              EXISTS (SELECT 1 FROM proposal_replaced WHERE rule_id = @id) AS replaced,
              coalesce((SELECT outcome FROM rule_source_check WHERE rule_id = @id AND rule_version <= @version
                         ORDER BY id DESC LIMIT 1), '') IN ('quote-lost', 'speaker-suspect') AS checked`,
    )
    .get({ id: ruleId, version }) as HoldRow;
  return {
    exceptions: row.exceptions === null ? null : (JSON.parse(row.exceptions) as string[]),
    detector: row.detector === null ? [] : (JSON.parse(row.detector) as string[]),
    doubted: row.patterns !== null && (JSON.parse(row.patterns) as string[]).some((p) => HELD_DOUBTS.includes(p)),
    replaced: row.replaced === 1,
    checked: row.checked === 1,
  };
}

/**
 * Whether the default view (no `include_proposals` given) keeps a proposal out (§17.2 "Default view"): no classification
 * up to this version (it waits for the quote check, or was replaced while waiting), the newest one raised one of
 * {@link HELD_EXCEPTIONS} (`injection` not where it rests only on `encoded-payload` in the source's body, D489) or one of
 * {@link HELD_DOUBTS}, the proposal was replaced, the newest source check up to it lost
 * the quote or held a suspect speaker label back, or a text the classification scans holds a look-alike word (`blended`,
 * read last, since it scans every field). Fail closed: only the classification finds `injection` and `secret`, so what
 * was never classified stays held until it is. Read like `trust`, never stored; an explicit `include_proposals: true`
 * shows it, marked.
 */
export function heldFromDefaultView(db: Db, ruleId: string, version: number): boolean {
  const hold = holdOf(db, ruleId, version);
  return hold.exceptions === null || heldException(hold.exceptions, hold.detector) || hold.doubted || hold.replaced || hold.checked || blended(db, ruleId, version);
}

/**
 * Whether only the approval page may decide a proposal (§17.6 check 6): what the default view holds, and any mandatory
 * exception besides, since every one of them blocks adoption and needs the page with its full context.
 */
export function needsApprovalPage(db: Db, ruleId: string, version: number): boolean {
  const hold = holdOf(db, ruleId, version);
  return hold.exceptions === null || hold.exceptions.length > 0 || hold.doubted || hold.replaced || hold.checked || blended(db, ruleId, version);
}

/**
 * The mandatory exceptions a proposal's newest classification up to its version raised, in `MANDATORY_EXCEPTIONS` order,
 * for `trust.exceptions` (§17.2 "Marking"); [] for any other status, which a person or the policy decided. Reads the
 * classification alone, never the field scan of `blended` (S8).
 */
export function exceptionsOf(db: Db, row: { rule_id: string; version: number; status: string }): MandatoryException[] {
  if (row.status !== "proposed") return [];
  const stored = db
    .prepare("SELECT exceptions FROM classification WHERE rule_id = ? AND version <= ? ORDER BY id DESC LIMIT 1")
    .pluck()
    .get(row.rule_id, row.version) as string | undefined;
  const raised = new Set(stored === undefined ? [] : (JSON.parse(stored) as string[]));
  return MANDATORY_EXCEPTIONS.filter((e) => raised.has(e));
}

/** The statuses a head can have (rejected never heads a bundle, invariant 8). */
export type HeadStatus = "confirmed" | "proposed" | "superseded";

interface HeadRow {
  version: number;
  kind: string;
  details: string | null;
  supersedes: string | null;
}

/** At most this many opposing heads are named (`Trust.conflicts`). */
const MAX_CONFLICTS = 5;

/**
 * Which opposing proposals an answer may name (§17.2 "Open conflict", S3): `all` where the answer itself shows the
 * proposals the default view holds (`include_proposals: true`, view `all`, the lists of waiting proposals); `default`
 * everywhere else, where a held one is only counted, so no ref leads a reader to text held for a person.
 */
export type ConflictView = "default" | "all";

/**
 * The open conflicts of a head, from {@link CONFLICT_SCAN} opposing statements, confirmed ones first, then the newest:
 * refs of the ones the view may name in that order, the number of held ones among them, and whether there are more
 * than were read.
 */
export interface OpenConflicts {
  refs: string[];
  held: number;
  more: boolean;
}

const NO_CONFLICTS: OpenConflicts = { refs: [], held: 0, more: false };

/**
 * The open conflicts of a head (§17.2 "Open conflict"), as refs of the opposing statements' current versions, confirmed
 * ones first, then newest first, so a flood of held proposals never pushes a confirmed one out (V2 S5): (c1) an open
 * `contradicts` link of any origin no review rejected, (c2) contra-key where neither supersedes the
 * other, (c3) what the classification of the head's current version names by `contra-supersedes` or `contra-key`. Only
 * the head's own scope file is read, so a conflict never crosses a scope. A conflict is read, never stored: it lowers
 * the head it is computed for and changes no status. Every read is bounded by {@link CONFLICT_SCAN} statements that may
 * oppose, filtered and ordered confirmed ones first before the limit, so no number of opposing statements (a flood of
 * proposals on one key) makes it grow, none that cannot oppose hides one that can and no newer proposal hides a confirmed
 * one; past that `more` says so (V2 S1, R10, R12). `keyed` reads
 * the contra-key opposites: per head by default, or from one read of the scope for a list (`scopeKeyedReader`).
 */
export function conflictsOf(db: Db, ruleId: string, view: ConflictView, keyed: KeyedReader = keyedReader(db)): OpenConflicts {
  const head = db.prepare("SELECT version, kind, details, supersedes FROM current_version WHERE rule_id = ?").get(ruleId) as HeadRow | undefined;
  if (head === undefined) return NO_CONFLICTS;
  // Only links to a statement that may oppose are counted against the limit, so newer links to what cannot (a rejected
  // or redacted statement, an entity, a source) never push an older open conflict out of the read (V2 R10).
  const linked = db
    .prepare(
      `WITH other AS (
         SELECT l.seq, CASE WHEN l.from_ref = @self THEN l.to_ref ELSE l.from_ref END AS ref FROM link l
          WHERE l.type = 'contradicts' AND l.valid_to IS NULL AND (l.from_ref = @self OR l.to_ref = @self)
            AND NOT EXISTS (SELECT 1 FROM review v WHERE v.target = 'link/' || l.id AND v.verdict = 'reject')
            AND NOT EXISTS (SELECT 1 FROM redaction x WHERE x.target = 'link/' || l.id))
       SELECT c.rule_id FROM other o JOIN current_version c ON c.rule_id = substr(o.ref, length('rule/') + 1) JOIN rule r ON r.id = c.rule_id
        WHERE o.ref GLOB 'rule/*' AND c.rule_id IS NOT @id AND ${OPPOSABLE}
        GROUP BY c.rule_id ORDER BY c.status = 'confirmed' DESC, max(o.seq) DESC LIMIT ${String(CONFLICT_SCAN + 1)}`,
    )
    .pluck()
    .all({ self: `rule/${ruleId}`, id: ruleId }) as string[];
  const patterns = db
    .prepare("SELECT patterns FROM classification WHERE rule_id = ? AND version <= ? ORDER BY id DESC LIMIT 1")
    .pluck()
    .get(ruleId, head.version) as string | undefined;
  const named = new Set<string>(patterns === undefined ? [] : (JSON.parse(patterns) as string[]));
  const details: unknown = head.details === null ? null : JSON.parse(head.details);
  const opposites = keyed({ ruleId, kind: head.kind, details, supersedes: head.supersedes }, named.has("contra-key"), CONFLICT_SCAN + 1);
  const ids = new Set<string>([
    ...linked,
    ...opposites,
    ...(named.has("contra-supersedes") && head.supersedes !== null ? [head.supersedes] : []),
  ]);
  ids.delete(ruleId);
  if (ids.size === 0) return NO_CONFLICTS;
  const rows = db
    .prepare(
      `SELECT c.rule_id, c.version, c.status FROM current_version c JOIN rule r ON r.id = c.rule_id
        WHERE c.rule_id IN (SELECT value FROM json_each(?)) AND ${OPPOSABLE}
        ORDER BY c.status = 'confirmed' DESC, r.seq DESC LIMIT ${String(CONFLICT_SCAN + 1)}`,
    )
    .all(JSON.stringify([...ids])) as { rule_id: string; version: number; status: string }[];
  const more = rows.length > CONFLICT_SCAN || linked.length > CONFLICT_SCAN || opposites.length > CONFLICT_SCAN;
  const read = rows.slice(0, CONFLICT_SCAN);
  const shown = view === "all" ? read : read.filter((row) => row.status !== "proposed" || !heldFromDefaultView(db, row.rule_id, row.version));
  return { refs: shown.slice(0, MAX_CONFLICTS).map((row) => ruleRef(row.rule_id, row.version)), held: read.length - shown.length, more };
}

/**
 * `basis` of a version (§17.2), from the newest `confirm`/`review` decision up to it, as `adoptionOf` reads it: for origin
 * `auto` the ground its classification names (`operator_self`, `two_sources`, §17.5), else `policy`; for a person's decision `operator_on_use` when it closed a `trust_ask`
 * (scope 0052) or its reason starts `attest:` (§17.6), else `person`; null for a proposal, a rejected version and a
 * version no decision led to. Neither the ask's reason nor any other text is read (invariant 17.1.5).
 */
export function basisOf(db: Db, row: { rule_id: string; version: number; status: string }): TrustBasis | null {
  if (row.status === "proposed" || row.status === "rejected") return null;
  const decision = db
    .prepare(
      `SELECT d.origin, d.decided_by GLOB 'person:*' AND (d.reason GLOB 'attest:*' OR EXISTS (SELECT 1 FROM trust_ask a WHERE a.decision_id = d.id)) AS on_use,
              (SELECT c.trust FROM classification c WHERE c.id = d.classification_id) AS trust
         FROM decision d WHERE d.rule_id = ? AND d.kind IN ('confirm', 'review') AND coalesce(d.new_version, d.version) <= ?
        ORDER BY d.id DESC LIMIT 1`,
    )
    .get(row.rule_id, row.version) as { origin: "grant" | "auto"; on_use: number; trust: "operator-self" | "two-sources" | null } | undefined;
  if (decision === undefined) return null;
  if (decision.origin === "auto") return decision.trust === "operator-self" ? "operator_self" : decision.trust === "two-sources" ? "two_sources" : "policy";
  return decision.on_use === 1 ? "operator_on_use" : "person";
}

/**
 * The trust of a head (architecture.md §17.2), from its status, its `basis` (`basisOf`) and its open conflicts
 * (`conflictsOf`). A person's confirmation (`person`, `operator_on_use`) outranks a conflict: the head stays `confirmed`
 * and lists `conflicts`, so a proposal or a link from foreign text never lowers what a person decided. More opposing
 * statements than were read (`more`) count as a conflict, fail closed. A superseded head is still confirmed: a
 * search shows it only while it is in force (`isVisible`), and `read_rule` shows its `superseded_by` beside it.
 * `exceptions` (`exceptionsOf`) are named on a proposal only, absent when none.
 */
export function trustOf(status: HeadStatus, decided: TrustBasis | null, conflicts: OpenConflicts, exceptions: readonly MandatoryException[]): Trust {
  const basis = status === "proposed" ? null : decided;
  const named = status === "proposed" ? exceptions : [];
  const byPerson = basis === "person" || basis === "operator_on_use";
  // Fail closed: what was not read may disagree, so `more` alone is a conflict (V2 R10).
  const opposed = conflicts.refs.length > 0 || conflicts.held > 0 || conflicts.more;
  const level = opposed && !byPerson ? "conflict" : status === "proposed" ? "unconfirmed" : "confirmed";
  return {
    level,
    basis,
    conflicts: [...conflicts.refs],
    ...(conflicts.held > 0 ? { held_conflicts: conflicts.held } : {}),
    ...(conflicts.more ? { more_conflicts: true as const } : {}),
    ...(named.length > 0 ? { exceptions: [...named] } : {}),
  };
}
