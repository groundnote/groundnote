import { RELATION_JUDGED_LINKS, type RelationJudgedLink } from "../../contracts/kinds.js";
import type { EntryProposal } from "../../contracts/ports.js";
import type { Db } from "../../db/connection.js";

/**
 * The links an `EntryProposal` names, filed from its rule in the transaction of the proposal (D416). The structure
 * intake lies outside the cut of kinds (AT2e), so, like `ReleaseLinks`, the type stands here and the memory runtime
 * binds `intakeProposalLink`.
 */

/** Why a named link fell away; the proposal stands without it. */
export type ProposalLinkCause = "end-kind" | "end-unknown" | "scope" | "end-redacted" | "reason-short";

export type FiledLink = { filed: true } | { filed: false; cause: ProposalLinkCause };

export interface ProposalLink {
  scope: string;
  from_ref: string;
  to_ref: string;
  type: RelationJudgedLink;
  reason: string;
  evidence: string;
  grantId: string;
  now: Date;
}

/** Answers a refusal of the graph as a cause; every other error is thrown on and rolls the proposal back. */
export type FileProposalLink = (db: Db, link: ProposalLink) => FiledLink;

/** What `ProposeLinkInput` takes for reason and evidence, and the least a reason must hold after trim. */
export const LINK_TEXT_MAX = 1000;
export const LINK_REASON_MIN = 10;

/**
 * The quote as reason and evidence: whole up to `LINK_TEXT_MAX` UTF-16 units, else cut at the last space before
 * `LINK_TEXT_MAX - 1`, never inside a grapheme, with a visible "…". The full quote stays at the rule.
 */
export function excerptOf(quote: string): { text: string; cut: boolean } {
  if (quote.length <= LINK_TEXT_MAX) return { text: quote, cut: false };
  const room = LINK_TEXT_MAX - 1;
  let end = 0;
  let space = 0;
  for (const { segment, index } of new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(quote)) {
    if (index + segment.length > room) break;
    end = index + segment.length;
    if (/^\s+$/u.test(segment)) space = index;
  }
  return { text: `${quote.slice(0, space > 0 ? space : end).trimEnd()}…`, cut: true };
}

export interface LinkTally {
  filed: number;
  dropped: number;
  cut: number;
  causes: Partial<Record<ProposalLinkCause, number>>;
}

/** Files every named link once, per type in the order of the contract; runs inside the proposal's transaction. */
export function fileProposalLinks(db: Db, file: FileProposalLink, proposal: EntryProposal, ruleId: string, grantId: string, now: Date): LinkTally {
  const tally: LinkTally = { filed: 0, dropped: 0, cut: 0, causes: {} };
  const excerpt = excerptOf(proposal.source.quote);
  const from = `rule/${ruleId}`;
  for (const type of RELATION_JUDGED_LINKS) {
    for (const to of new Set(proposal[type].map((ref) => ref.replace(/@\d+$/, "")))) {
      const answer: FiledLink =
        excerpt.text.trim().length < LINK_REASON_MIN
          ? { filed: false, cause: "reason-short" }
          : file(db, { scope: proposal.scope, from_ref: from, to_ref: to, type, reason: excerpt.text, evidence: excerpt.text, grantId, now });
      if (answer.filed) {
        tally.filed += 1;
        if (excerpt.cut) tally.cut += 1;
        continue;
      }
      tally.dropped += 1;
      tally.causes[answer.cause] = (tally.causes[answer.cause] ?? 0) + 1;
    }
  }
  return tally;
}

/** "end-kind:1, scope:1": numbers per cause for the log line, never a quote or a target. */
export function causesOf(tally: LinkTally): string {
  return Object.entries(tally.causes)
    .map(([cause, n]) => `${cause}:${String(n)}`)
    .join(", ");
}
