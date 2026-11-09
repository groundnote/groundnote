import type { EntryKindName } from "../config/memory/kinds.js";
import { dayInZone } from "../domain/time.js";
import type { Freshness } from "./schemas.js";

/** What the one-line summary of a bundle says (section 8). */
export interface LineFacts {
  kind: EntryKindName;
  status: "confirmed" | "proposed" | "superseded";
  /** The newest confirm/review decision is the policy's (docs/approval-modes.md §9). */
  autoAdopted: boolean;
  saidAt: string;
  statement: string;
  ageDays: number;
  recheck: boolean;
  source: "meeting" | "mail" | "chat" | "notion" | null;
  thread: number;
  attachments: number;
  unread: number;
  entities: number;
  replaces: string | null;
  supersededBy: string | null;
  contradicting: number;
  related: number;
  /** Proposed, not yet confirmed entries among the shown ones (docs/graph.md §11). */
  proposed: number;
}

function count(n: number, singular: string, plural = `${singular}s`): string {
  return `${String(n)} ${n === 1 ? singular : plural}`;
}

const LABEL: Record<EntryKindName, string> = {
  rule: "Rule",
  note: "Note",
  fact: "Fact",
  resolution: "Resolution",
  commitment: "Commitment",
  question: "Question",
  trait: "Trait",
  event: "Event",
};

const PREFIX: Record<LineFacts["status"], string> = {
  confirmed: "",
  proposed: "Unconfirmed ",
  superseded: "Superseded ",
};

/** `[Auto-adopted |Unconfirmed |Superseded ]<Label> from <YYYY-MM-DD>: <statement>[ — with <parts>]; <review>`, dates in `zone`. */
export function buildLine(facts: LineFacts, zone: string): string {
  const prefix = facts.status === "confirmed" && facts.autoAdopted ? "Auto-adopted " : PREFIX[facts.status];
  const label = `${prefix}${LABEL[facts.kind]}`;
  const parts: string[] = [];
  if (facts.source !== null) parts.push(`1 ${facts.source === "notion" ? "Notion page" : facts.source}`);
  if (facts.thread > 0) parts.push(`${count(facts.thread, "mail")} in thread`);
  if (facts.attachments > 0) {
    const unread = facts.unread > 0 ? ` (${String(facts.unread)} unread)` : "";
    parts.push(`${count(facts.attachments, "attachment")}${unread}`);
  }
  if (facts.entities > 0) parts.push(count(facts.entities, "entity", "entities"));
  if (facts.replaces !== null) parts.push(`replaces ${facts.replaces}`);
  if (facts.supersededBy !== null) parts.push(`superseded by ${facts.supersededBy}`);
  if (facts.contradicting > 0) parts.push(count(facts.contradicting, "contradicting rule"));
  if (facts.related > 0) parts.push(count(facts.related, "related rule"));

  const days = count(facts.ageDays, "day");
  const recheck = facts.recheck ? ", still valid?" : "";
  const review =
    facts.status === "proposed"
      ? `proposed ${days} ago, not confirmed`
      : facts.autoAdopted
        ? `auto-adopted ${days} ago, not reviewed by a person${recheck}`
        : `last reviewed ${days} ago${recheck}`;
  const proposed = facts.proposed > 0 ? ` (of which ${String(facts.proposed)} proposed)` : "";
  const with_ = parts.length > 0 ? ` — with ${parts.join(", ")}${proposed}` : "";
  return `${label} from ${dayInZone(new Date(facts.saidAt), zone)}: ${facts.statement}${with_}; ${review}`;
}

/** Characters of the quote in a `why` line; the line is read once per bundle, in every answer. */
export const WHY_QUOTE_CHARS = 60;

/** Terms a `why` line names; the rest it counts. */
export const WHY_TERMS = 3;

/** `found_via` values that are stages, not terms of the query. */
const STAGE_MARKS: ReadonlySet<string> = new Set(["semantic"]);

/** The shortest piece of `quote` that holds every term it holds at all; null when it holds none. */
function shortestPiece(quote: string, terms: readonly string[]): string | null {
  const lower = quote.toLowerCase();
  const spots = terms.flatMap((term) => {
    const needle = term.toLowerCase();
    const found: { term: string; at: number; end: number }[] = [];
    for (let at = lower.indexOf(needle); at !== -1; at = lower.indexOf(needle, at + 1)) found.push({ term: needle, at, end: at + needle.length });
    return found;
  });
  if (spots.length === 0) return null;
  const wanted = new Set(spots.map((spot) => spot.term)).size;
  const sorted = [...spots].sort((x, y) => x.at - y.at);
  let best: { from: number; to: number } | null = null;
  for (let first = 0; first < sorted.length; first += 1) {
    const seen = new Set<string>();
    let to = 0;
    const from = sorted[first]?.at ?? 0;
    for (const spot of sorted.slice(first)) {
      seen.add(spot.term);
      to = Math.max(to, spot.end);
      if (seen.size === wanted) break;
    }
    if (seen.size === wanted && (best === null || to - from < best.to - best.from)) best = { from, to };
  }
  return best === null ? null : quote.slice(best.from, best.to);
}

/**
 * Why a head was found, deterministic: the terms it matched and the shortest piece of its quote that
 * holds them, or the stage where no term did. Without a quote (the compact form, which shows the quote
 * itself) only the terms. Quoted text stays foreign text of the bundle.
 */
export function buildWhy(foundVia: readonly string[], quote: string | null): string | null {
  const terms = foundVia.filter((via) => !STAGE_MARKS.has(via));
  if (terms.length === 0) return foundVia.length === 0 ? null : "found by meaning, not by a word of the query";
  const more = terms.length > WHY_TERMS ? ` and ${String(terms.length - WHY_TERMS)} more` : "";
  const matched = `matches ${terms.slice(0, WHY_TERMS).join(", ")}${more}`;
  const piece = quote === null ? null : shortestPiece(quote, terms);
  if (piece === null) return matched;
  const clipped = Array.from(piece);
  return `${matched}: "${clipped.length <= WHY_QUOTE_CHARS ? piece : `${clipped.slice(0, WHY_QUOTE_CHARS - 1).join("")}…`}"`;
}

/** What the line of a passage bundle says (D404); the page title is its only foreign text. */
export interface PassageLineFacts {
  editedAt: string;
  title: string;
  morePassages: number;
  entries: number;
  freshness: Freshness;
  ageDays: number;
  /** The page has a link the line can point to. */
  linked: boolean;
}

/** The end of a passage line: what the check before quoting found (D408), in server words only. */
function freshnessPart({ freshness, ageDays, linked }: PassageLineFacts): string {
  const edited = `edited ${count(ageDays, "day")} ago`;
  switch (freshness.state) {
    case "checked":
      return `checked, ${edited}`;
    case "stale":
      return linked ? "changed in Notion since, see the link" : "changed in Notion since";
    case "failed":
      return `check failed (${freshness.reason}), ${edited}`;
    case "unchecked":
      return freshness.reason === "settling" ? "edited moments ago, not yet confirmed" : `unchecked, ${edited}`;
  }
}

/**
 * `Notion passage from <YYYY-MM-DD>: <title>[ — with <parts>]; <freshness>`, the freshness one of
 * `checked, edited <n> days ago`, `changed in Notion since[, see the link]`, `check failed (<code>), edited
 * <n> days ago`, `edited moments ago, not yet confirmed` or `unchecked, edited <n> days ago`. Nothing foreign follows the title: the model text
 * renders the rest of the line as server text.
 */
export function buildPassageLine(facts: PassageLineFacts, zone: string): string {
  const parts: string[] = [];
  if (facts.morePassages > 0) parts.push(count(facts.morePassages, "more passage"));
  if (facts.entries > 0) parts.push(count(facts.entries, "entry", "entries"));
  const with_ = parts.length > 0 ? ` — with ${parts.join(", ")}` : "";
  return `Notion passage from ${dayInZone(new Date(facts.editedAt), zone)}: ${facts.title}${with_}; ${freshnessPart(facts)}`;
}
