import { z } from "zod";
import { Reading } from "../contracts/kinds.js";
import { parseProposedDetails } from "./kinds/details.js";
import { ChatId, Day, EntryKind, Instant, JamieId, Keywords, Link, MailId, Relation, RuleIdInput, ScopeName } from "./schemas.js";
import { NotionId } from "./source-schemas.js";

/** Far longer than any recording, and small enough that a date plus this offset stays a date. */
const MAX_TIMESTAMP_S = 10_000_000;
const STORED_LINK = "Leave it out: the link stored with the source is used.";

/**
 * Request schema of `POST /v1/proposals` (architecture 6.3, 15.4a). Schema-only: the CLI validates
 * with it (architecture §2, AT6), the writer lives in `proposals.ts`.
 */
export const ProposalSource = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("jamie"),
      id: JamieId,
      quote: z.string().min(20).max(2000).describe("Word for word from the transcript, one continuous passage."),
      timestamp_s: z.number().int().nonnegative().max(MAX_TIMESTAMP_S).describe("Second in the recording where the passage is said; the quote must lie within two minutes of it."),
      link: Link.nullable().optional().describe(STORED_LINK),
    })
    .strict(),
  z
    .object({
      kind: z.literal("mail"),
      id: MailId,
      quote: z.string().min(20).max(2000).describe("Word for word from the stored mail text, one continuous passage."),
      link: Link.nullable().optional().describe(STORED_LINK),
    })
    .strict(),
  z
    .object({
      kind: z.literal("chat"),
      id: ChatId,
      quote: z.string().min(20).max(2000).describe("Word for word from the stored chat day, one continuous passage."),
      link: Link.nullable().optional().describe(STORED_LINK),
    })
    .strict(),
  z
    .object({
      kind: z.literal("notion"),
      id: NotionId,
      quote: z.string().min(20).max(2000).describe("Word for word from the stored Notion page, one continuous passage."),
      link: Link.nullable().optional().describe(STORED_LINK),
    })
    .strict(),
  z.object({ kind: z.literal("manual"), quote: z.string().min(1).max(2000), link: Link.nullable() }).strict(),
]);

/** The fields without the check of `details`, so a surface can extend them (the MCP tool narrows `relations`). */
export const ProposalFields = z
  .object({
    scope: ScopeName,
    kind: EntryKind.describe("rule or note as before; fact, resolution, commitment, question, trait or event with their details (docs/memory.md §3)."),
    statement: z.string().min(10).max(500),
    source: ProposalSource,
    said_at: Instant.optional().describe("Leave it out for jamie and mail: it is taken from the source and timestamp_s. Required for manual."),
    speaker: z.string().min(1).max(200).nullable(),
    relations: z.array(Relation).max(20),
    keywords: Keywords,
    valid_from: Day,
    expires_on: Day.nullable().default(null).describe("Last day a promise or rule holds, if it has one. It leaves today's results after that day."),
    supersedes: RuleIdInput.nullable().describe("The rule this one replaces: a confirmed rule, or an open proposal of your own. rule/<id> or the bare id."),
    details: z
      .unknown()
      .default(null)
      .describe("The fields of the kind (docs/memory.md §3); null for rule and note. Entities as entity/<id>."),
    reading: Reading.nullable()
      .default(null)
      .describe("Optional: one context sentence, how someone will ask (German and English) and when it applies."),
  })
  .strict();

/** `details` in the proposed shape of its kind (docs/memory.md §3). */
export function checkDetails(request: { kind: z.infer<typeof EntryKind>; details: unknown }, ctx: z.RefinementCtx): void {
  const checked = parseProposedDetails(request.kind, request.details);
  if (!checked.ok) ctx.addIssue({ code: "custom", path: ["details"], message: checked.message });
}

export const ProposalRequest = ProposalFields.superRefine(checkDetails);

/** The request as received: `said_at` and `source.link` may still be missing. */
export type ProposalInput = Omit<z.infer<typeof ProposalRequest>, "expires_on" | "details" | "reading"> & {
  expires_on?: string | null;
  details?: unknown;
  reading?: Reading | null;
};

type WithLink<S> = S extends { link?: unknown } ? Omit<S, "link"> & { link: string | null } : never;

/** The request with the fields derived from the stored source filled in (D134). */
export type ProposalRequest = Omit<ProposalInput, "source" | "said_at" | "expires_on"> & {
  source: WithLink<ProposalInput["source"]>;
  said_at: string;
  expires_on?: string | null;
};
