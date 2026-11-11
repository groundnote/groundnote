import { z } from "zod";
import { EntityType } from "../graph/config.js";
import { ScopeName } from "./scope-name.js";

/**
 * The `sealed` block of `groundnote.json` (architecture.md §16.3, D421), with the keys PR 2b needs: the tier of each
 * scope, the form, floor and `valid_until` of each kind, and the entity types a subject may have (PR 3b). The host's `ssh-keygen` is the image path and has no key (D420, D421).
 * Without the block nothing is sealed, no scope has a tier and every `sealed` route answers `sealed-off`. Detection stays
 * `off` until PR 9 brings a detector.
 */

/** The kind of a sealed entry: a key of `sealed.kinds`, named in envelopes and in the strict chain's `kind_floors`. */
export const SealedKind = z.string().regex(/^[a-z][a-z0-9-]{1,39}$/);

const SealedScope = z
  .object({
    tier: z.enum(["standard", "strict"]).meta({
      description: "Which recipient chains the scope has: `strict` only the strict chain, `standard` also the standard chain with one always-on holder.",
    }),
    detection: z.literal("off").default("off").meta({ description: "Detection of sealed values at intake; only `off` until detectors are built." }),
  })
  .strict();

const SealedKindConfig = z
  .object({
    form: z.enum(["value", "document"]).meta({ description: "`value` for a short value such as a tax ID, `document` for a file such as an ID card scan." }),
    min_tier: z.literal("strict").optional().meta({
      description: "`strict` keeps the kind off the standard chain in every scope; drafts of the strict chain carry it as `kind_floors`.",
    }),
    valid_until: z.boolean().optional().meta({ description: "`true` lets an entry of the kind carry a `valid_until` day, such as the expiry of an ID card." }),
  })
  .strict();

export const SealedConfig = z
  .object({
    scopes: z.record(ScopeName, SealedScope).meta({ description: "Scopes with sealed entries and their tier; a scope not listed has none." }),
    kinds: z.record(SealedKind, SealedKindConfig).meta({ description: "Kinds of sealed entries by name, such as `tax-id`, with their form and floor." }),
    subject_types: z
      .array(EntityType)
      .min(1)
      .default(["person", "organisation"])
      .meta({ description: "Entity types a sealed entry may name as its subject; `person` and `organisation` unless set." }),
  })
  .strict();
export type SealedConfig = z.infer<typeof SealedConfig>;

/** Every scope under `sealed.scopes` must be one of `scopes`. */
export function checkSealed(config: { scopes: readonly { name: string }[]; sealed?: SealedConfig | undefined }, ctx: z.core.$RefinementCtx): void {
  for (const scope of Object.keys(config.sealed?.scopes ?? {})) {
    if (config.scopes.some((s) => s.name === scope)) continue;
    ctx.addIssue({ code: "custom", path: ["sealed", "scopes", scope], message: "names no scope of `scopes`" });
  }
}

/** The scope is under `sealed.scopes`; without the block no scope is. */
export function isSealedScope(sealed: SealedConfig | undefined, scope: string): boolean {
  return sealed !== undefined && Object.hasOwn(sealed.scopes, scope);
}
