import { dayInZone } from "../domain/time.js";

/** What the one-line summary of a bundle says (section 8). */
export interface LineFacts {
  kind: "rule" | "note";
  status: "confirmed" | "proposed" | "superseded";
  /** The newest confirm/review decision is the policy's (docs/approval-modes.md §9). */
  autoAdopted: boolean;
  saidAt: string;
  statement: string;
  ageDays: number;
  recheck: boolean;
  source: "meeting" | "mail" | "chat" | null;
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

const PREFIX: Record<LineFacts["status"], string> = {
  confirmed: "",
  proposed: "Unconfirmed ",
  superseded: "Superseded ",
};

/** `[Auto-adopted |Unconfirmed |Superseded ]<Label> from <YYYY-MM-DD>: <statement>[ — with <parts>]; <review>`, dates in `zone`. */
export function buildLine(facts: LineFacts, zone: string): string {
  const prefix = facts.status === "confirmed" && facts.autoAdopted ? "Auto-adopted " : PREFIX[facts.status];
  const label = `${prefix}${facts.kind === "note" ? "Note" : "Rule"}`;
  const parts: string[] = [];
  if (facts.source !== null) parts.push(`1 ${facts.source}`);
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
