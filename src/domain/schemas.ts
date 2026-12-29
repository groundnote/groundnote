import { z } from "zod";
import { ScopeName } from "../config/file.js";
import { ENTRY_KINDS } from "../config/memory/kinds.js";
import { ENDPOINT, LINK_REF } from "../graph/ids.js";
import { RULE_ID, RULE_REF } from "./ids.js";
import { isCalendarDay } from "./time.js";

export { ScopeName };

/** What `Day` answers for a well-formed string that names no day, such as `2026-02-30`. */
export const DAY_MESSAGE = "must be a calendar day";
/** Calendar day `YYYY-MM-DD` (validity dates). */
export const Day = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .refine(isCalendarDay, { error: DAY_MESSAGE });
/** UTC instant ending in `Z`, no offset. */
export const Instant = z.iso.datetime();
export const RuleId = z.string().regex(RULE_ID);
export const RuleRef = z.string().regex(RULE_REF);
/** The eight kinds of an entry (docs/memory.md §3); the list stays a config leaf, see D277. */
export const EntryKind = z.enum(ENTRY_KINDS);
export type EntryKind = z.infer<typeof EntryKind>;

/** A rule, source, attachment, entity or link ref without a version. */
export const Ref = z.string().refine((value) => ENDPOINT.test(value) || LINK_REF.test(value), { error: "must be a ref" });
export const RedactionCategory = z.enum(["erasure-request", "confidential", "capture-error", "other"]);
/** What every read path outside approval answers for a redacted rule, source or entity (docs/redaction.md 5.6). */
export const Redacted = z
  .object({
    ref: Ref,
    redacted: z.object({ at: Instant, category: RedactionCategory }).strict(),
  })
  .strict();
export type Redacted = z.infer<typeof Redacted>;
/** The `redacted` part alone, on a read shape that keeps its frame (a link, the source block of a rule). */
export type RedactedMark = Redacted["redacted"];
/** `Redacted` next to a live shape in a union: the keys it lacks read as absent, so both are read alike. */
export type RedactedAs<K extends string> = Redacted & Partial<Record<K, undefined>>;
/** The approval form's value for "confirm without replacing": a form cannot send null. */
export const NO_SUPERSEDES = "none";

const RULE_ID_INPUT = /^(?:rule\/)?([a-z][a-z0-9-]{1,39}-\d{4,})(?:@[1-9]\d*)?$/;
const RULE_REF_INPUT = /^(?:rule\/)?([a-z][a-z0-9-]{1,39}-\d{4,}(?:@[1-9]\d*)?)$/;

/** A rule named by any form an agent reads (D138): `rule/<id>`, `<id>`, each with or without `@<n>`; gives the id. */
export const RuleIdInput = z
  .string()
  .regex(RULE_ID_INPUT)
  .transform((value) => RULE_ID_INPUT.exec(value)?.[1] ?? value);
/** The same forms; gives `rule/<id>` with the version if one was named. */
export const RuleRefInput = z
  .string()
  .regex(RULE_REF_INPUT)
  .transform((value) => `rule/${RULE_REF_INPUT.exec(value)?.[1] ?? value}`);
/** Any well-formed kind: writes are checked against `graph.relation_kinds`, reads stay open (D140). */
export const RelationKind = z.string().regex(/^[a-z][a-z0-9_]{1,29}$/);
export const Relation = z
  .object({
    kind: RelationKind,
    name: z.string().min(1).max(200),
    ref: z.string().min(1).max(200).nullable(),
  })
  .strict();
export type Relation = z.infer<typeof Relation>;
export const Keywords = z.array(z.string().min(2).max(100)).max(30);

/** The issues an error answer lists: a body with many invalid fields would otherwise make an answer far larger than itself. */
export const MAX_ISSUES = 20;

/**
 * The fields of an error answer with at most `MAX_ISSUES` issues, and their count and `truncated` when there were more
 * (architecture.md 6.6, D429). One rule for every answer of the public and the ops listener.
 */
export function capIssues<T extends object>(extra: T): T {
  const issues: unknown = "issues" in extra ? extra.issues : undefined;
  if (!Array.isArray(issues) || issues.length <= MAX_ISSUES) return extra;
  const first: readonly unknown[] = issues.slice(0, MAX_ISSUES);
  return { ...extra, issues: first, issues_total: issues.length, truncated: true };
}

export const ErrorBody = z.object({
  error: z.string(),
  message: z.string().optional(),
  current: RuleRef.optional(),
  /** At most `MAX_ISSUES`; with more, `issues_total` counts them and `truncated` is true (architecture.md 6.6, D429). */
  issues: z.array(z.unknown()).max(MAX_ISSUES).optional(),
  issues_total: z.number().int().positive().optional(),
  truncated: z.literal(true).optional(),
  /** The next step; every 401 carries the same one (src/http/errors.ts). */
  remedy: z.string().optional(),
  /** How the ask was closed (`ask-closed`), and the page that decides instead (`approval-page-only`; architecture.md §17.6a). */
  outcome: z.enum(["confirmed", "rejected", "dismissed", "adopted"]).optional(),
  approval_url: z.string().optional(),
  /** Seconds until the next try, on a 429 (D131). */
  retry_after_s: z.number().int().positive().optional(),
  /** Why a quote was not found: enums and numbers, never source text (D133). */
  diagnosis: z.unknown().optional(),
});

/** `jamie:<id>` (section 4.3). */
export const JamieId = z.string().regex(/^jamie:[A-Za-z0-9._-]{1,200}$/);
/** `chat:<provider chat id>:<id of the first message of the day>` (docs/feeders.md §7). */
export const ChatId = z.string().max(420).regex(/^chat:[A-Za-z0-9._:@-]{1,300}:[A-Za-z0-9._-]{1,100}$/);
/** RFC 5322 line limit; a `msg-id` including its angle brackets never exceeds it. */
export const MSG_ID_MAX = 998;
/**
 * `mail:<message-id>` including the angle brackets (section 4.3). The message id is an RFC 5322
 * `msg-id`: printable ASCII without `<` and `>`, so no controls, spaces, bidi or zero-width
 * characters reach places outside an untrusted block (threat model R2). Also used for thread ids.
 */
export const MailId = z
  .string()
  .max("mail:".length + MSG_ID_MAX)
  .regex(/^mail:<[\x21-\x3B\x3D\x3F-\x7E]+>$/);

const LINK_PROTOCOLS: ReadonlySet<string> = new Set(["http:", "https:"]);

/** A link that may be rendered as `href`: http or https only, so `javascript:` and friends never get stored. */
export const Link = z.url().max(2048).refine((value) => LINK_PROTOCOLS.has(new URL(value).protocol), {
  error: "must be an http or https URL",
});
