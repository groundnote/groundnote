import { isAbsolute } from "node:path";
import { z } from "zod";
import { ScopeName } from "./scope-name.js";

/**
 * The `sealed` block of `groundnote.json` (architecture.md §16.3, D421), with the keys PR 2b needs: the tier of each
 * scope, the form and floor of each kind and the path of `ssh-keygen`. Without the block nothing is sealed, no scope has a
 * tier and every `sealed` route answers `sealed-off`. Detection stays `off` until PR 9 brings a detector.
 */

/** The kind of a sealed entry: a key of `sealed.kinds`, named in envelopes and in the strict chain's `kind_floors`. */
export const SealedKind = z.string().regex(/^[a-z][a-z0-9-]{1,39}$/);

/** Where Alpine's `openssh-keygen` puts it in the image, and where macOS and Debian keep it. */
export const IMAGE_SSH_KEYGEN = "/usr/bin/ssh-keygen";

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
  })
  .strict();

export const SealedConfig = z
  .object({
    scopes: z.record(ScopeName, SealedScope).meta({ description: "Scopes with sealed entries and their tier; a scope not listed has none." }),
    kinds: z.record(SealedKind, SealedKindConfig).meta({ description: "Kinds of sealed entries by name, such as `tax-id`, with their form and floor." }),
    ssh_keygen: z
      .string()
      .refine(isAbsolute, { message: "must be an absolute path" })
      .default(IMAGE_SSH_KEYGEN)
      .meta({ description: "Absolute path of the `ssh-keygen` that checks signatures; never looked up on `PATH`. The image has it at the default." }),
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
