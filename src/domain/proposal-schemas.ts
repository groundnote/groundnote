import { z } from "zod";
import { ChatId, Day, Instant, JamieId, Keywords, Link, MailId, Relation, RuleIdInput, ScopeName } from "./schemas.js";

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
  z.object({ kind: z.literal("manual"), quote: z.string().min(1).max(2000), link: Link.nullable() }).strict(),
]);

export const ProposalRequest = z
  .object({
    scope: ScopeName,
    kind: z.enum(["rule", "note"]),
    statement: z.string().min(10).max(500),
    source: ProposalSource,
    said_at: Instant.optional().describe("Leave it out for jamie and mail: it is taken from the source and timestamp_s. Required for manual."),
    speaker: z.string().min(1).max(200).nullable(),
    relations: z.array(Relation).max(20),
    keywords: Keywords,
    valid_from: Day,
    expires_on: Day.nullable().default(null).describe("Last day a promise or rule holds, if it has one. It leaves today's results after that day."),
    supersedes: RuleIdInput.nullable().describe("The rule this one replaces: a confirmed rule, or an open proposal of your own. rule/<id> or the bare id."),
  })
  .strict();

/** The request as received: `said_at` and `source.link` may still be missing. */
export type ProposalInput = Omit<z.infer<typeof ProposalRequest>, "expires_on"> & { expires_on?: string | null };

type WithLink<S> = S extends { link?: unknown } ? Omit<S, "link"> & { link: string | null } : never;

/** The request with the fields derived from the stored source filled in (D134). */
export type ProposalRequest = Omit<ProposalInput, "source" | "said_at" | "expires_on"> & {
  source: WithLink<ProposalInput["source"]>;
  said_at: string;
  expires_on?: string | null;
};
