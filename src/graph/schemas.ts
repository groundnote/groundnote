import { z } from "zod";
import { ScopeName } from "../config/file.js";
import { INVISIBLE_FORMAT } from "../text/skeleton.js";
import { EntityType } from "./config.js";
import { ENDPOINT, ENTITY_REF, LINK_ID } from "./ids.js";
import { LINK_TYPES, PROPOSABLE_TYPES } from "./link-types.js";
import { normalize } from "./normalize.js";
import { Page } from "./page.js";

/** Input schemas of the graph operations (docs/graph.md §9.2); MCP and HTTP narrow `type` to config. */
const SCOPE_PART = "[a-z][a-z0-9-]{1,39}";
const ENTITY_ID_INPUT = new RegExp(`^(?:entity\\/)?(${SCOPE_PART}-e\\d{4,})(?:@[1-9]\\d*)?$`);
const RULE_END = new RegExp(`^(?:rule\\/)?(${SCOPE_PART}-\\d{4,})(?:@[1-9]\\d*)?$`);

/** An entity named by any form an agent reads (D138): `entity/<id>` or the bare id, with or without `@<n>`; gives the id. */
export const EntityId = z
  .string()
  .regex(ENTITY_ID_INPUT)
  .transform((value) => ENTITY_ID_INPUT.exec(value)?.[1] ?? value);
export const EntityRef = z.string().regex(ENTITY_REF);
export const LinkId = z.string().regex(LINK_ID);
/** The canonical ref of an end: a bare or versioned rule or entity becomes `rule/<id>` or `entity/<id>`. */
function canonicalEnd(value: string): string {
  const entity = ENTITY_ID_INPUT.exec(value)?.[1];
  if (entity !== undefined) return `entity/${entity}`;
  const rule = RULE_END.exec(value)?.[1];
  return rule === undefined ? value : `rule/${rule}`;
}

export const Endpoint = z
  .string()
  .refine((value) => ENDPOINT.test(canonicalEnd(value)), { message: "must be a rule, source, attachment or entity ref" })
  .transform(canonicalEnd);
export const ProposableType = z.enum(PROPOSABLE_TYPES);
export const LinkType = z.enum(LINK_TYPES);
const MAX_NAME_CHARS = 200;
/**
 * Names, aliases and `q` are stored and compared normalized (§5.3), and NFKC can expand one
 * character into up to 18, so the bound applies to the normalized form as well as to the input.
 */
const normalizedWithin = (s: string): boolean => Array.from(normalize(s)).length <= MAX_NAME_CHARS;
const NORMALIZED_TOO_LONG = `the normalized form (NFKC) is longer than ${String(MAX_NAME_CHARS)} characters`;
const UNSEEN_IN_NAME = "must not contain control or invisible characters";
const UNSEEN = (s: string): boolean => /[\p{Cc}\p{Zl}\p{Zp}]/u.test(s) || INVISIBLE_FORMAT.test(s);
const bounded = (name: z.ZodString): z.ZodString => name.trim().min(1, { abort: true }).max(MAX_NAME_CHARS, { abort: true });
const RawName = bounded(z.string());
// Checked before the trim: `trim()` drops U+FEFF at either end, so a name would pass with it silently removed.
const Name = bounded(z.string().refine((s) => !UNSEEN(s), UNSEEN_IN_NAME))
  .refine(normalizedWithin, NORMALIZED_TOO_LONG)
  .refine((s) => normalize(s) !== "", "has no letters or digits");
const Reason = z.string().trim().min(1).max(1000);

export const ResolveInput = z
  .object({
    scope: ScopeName,
    q: z.string().min(1).max(MAX_NAME_CHARS, { abort: true }).refine(normalizedWithin, NORMALIZED_TOO_LONG),
    type: EntityType.optional(),
  })
  .strict();

export const CreateInput = z
  .object({
    scope: ScopeName,
    type: EntityType,
    name: Name,
    aliases: z.array(Name).max(20).default([]),
    parent_id: EntityId.nullable(),
    evidence: z.string().min(1).max(1000).optional(),
    force: z.boolean().default(false),
    reason: Reason.optional(),
  })
  .strict();

export const MoveInput = z.object({ id: EntityId, parent_id: EntityId.nullable(), reason: Reason }).strict();

export const UpdateInput = z
  .object({
    id: EntityId,
    name: Name.optional(),
    aliases_add: z.array(Name).max(20).optional(),
    // Only matched against stored aliases, never stored or scored: any stored alias stays removable.
    aliases_remove: z.array(RawName).max(20).optional(),
    reason: Reason,
    force: z.boolean().default(false),
  })
  .strict();

/** `depth` above 3 passes the schema so the answer can be `depth-limit` with a remedy (§8). */
export const TreeInput = z
  .object({
    id: EntityId.optional().describe("The entity to expand. Give exactly one of id and scope."),
    scope: ScopeName.optional().describe("The scope whose top level to show. Give exactly one of id and scope."),
    depth: z.number().int().min(1).default(1),
    page: Page,
  })
  .strict()
  .refine((t) => (t.id === undefined) !== (t.scope === undefined), { message: "give exactly one of id and scope" });

export const PathInput = z.object({ id: EntityId }).strict();

export const ProposeLinkInput = z
  .object({
    scope: ScopeName,
    from_ref: Endpoint,
    to_ref: Endpoint,
    type: ProposableType,
    confidence: z.number().min(0).max(1),
    reason: z.string().trim().min(10).max(1000),
    evidence: z.string().min(1).max(1000).optional(),
  })
  .strict();

export const ListLinksInput = z
  .object({
    scope: ScopeName,
    ref: Endpoint,
    type: LinkType.optional(),
    grouped: z.boolean().default(false),
    page: Page,
  })
  .strict();
