import { z } from "zod";
import { Day, RedactionCategory, ScopeName } from "../domain/schemas.js";
import { ENTITY_TARGET, LINK_REF, RULE_TARGET, SOURCE_TARGET } from "../graph/ids.js";

/** Request and result shapes of docs/redaction.md 5.4. A target carries no version and is never `source/manual:…`. */
export const RedactionTarget = z.union([z.string().regex(RULE_TARGET), z.string().regex(SOURCE_TARGET), z.string().regex(ENTITY_TARGET), z.string().regex(LINK_REF)]);

/** Keys: source, source_segment, source_attachment, source_auth, rule_version, decision, entity_version, link, review, index_rows, log_rows, exports. */
export const RedactionCounts = z.record(z.string(), z.number().int().nonnegative());

export const OldBackups = z
  .object({ oldest_state: Day, readable_until: Day, key_id: z.string().nullable() })
  .strict();
export type OldBackups = z.infer<typeof OldBackups>;

export const RedactionPreview = z
  .object({
    preview: z.string(),
    scope: ScopeName,
    target: RedactionTarget,
    affected: RedactionCounts,
    dependents: z.array(z.object({ ref: RedactionTarget, kind: z.enum(["entity", "link", "rule"]), preselected: z.boolean(), required: z.boolean() }).strict()),
    dependents_truncated: z.number().int().nonnegative(),
    old_backups: OldBackups,
  })
  .strict();
export type RedactionPreview = z.infer<typeof RedactionPreview>;

export const RedactionRequest = z
  .object({
    preview: z.string().min(1).max(32_768),
    targets: z.array(RedactionTarget).min(1).max(50),
    category: RedactionCategory,
    confirm: RedactionTarget,
    rotate_key: z.boolean().default(false),
  })
  .strict();
export type RedactionRequest = z.infer<typeof RedactionRequest>;

export const FollowUpBackup = z.enum(["started", "litestream"]);
export type FollowUpBackup = z.infer<typeof FollowUpBackup>;

export const RedactionResult = z
  .object({
    tombstones: z.array(z.object({ id: z.string(), target: RedactionTarget }).strict()),
    removed: RedactionCounts,
    purge: z.enum(["purged", "pending", "litestream"]),
    old_backups: OldBackups,
    rotation: z.enum(["requested", "not-requested"]),
    backup: FollowUpBackup,
  })
  .strict();
export type RedactionResult = z.infer<typeof RedactionResult>;
