import { z } from "zod";

export const EntityType = z.string().regex(/^[a-z][a-z0-9_]{1,29}$/);
export const DEFAULT_ENTITY_TYPES = [
  "organisation",
  "department",
  "project",
  "customer",
  "object",
  "person",
  "case",
  "topic",
  "partner",
  "authority",
  "broker",
  "supplier",
  "system",
] as const;

/** What a rule can be about (D140): writes are checked against this, stored rows stay as they are. */
export const DEFAULT_RELATION_KINDS = ["customer", "product", "supplier", "partner", "authority", "broker", "system"] as const;

/** Config key `graph` (docs/graph.md §7); tree limits and resolve thresholds are code constants. */
export const GraphConfig = z
  .object({
    entity_types: z
      .array(EntityType)
      .min(1)
      .refine((types) => new Set(types).size === types.length, { error: "entity types must be unique" })
      .default([...DEFAULT_ENTITY_TYPES])
      .meta({ description: "Types an entity may have; lower-case names, unique." }),
    relation_kinds: z
      .array(EntityType)
      .min(1)
      .refine((kinds) => new Set(kinds).size === kinds.length, { error: "relation kinds must be unique" })
      .default([...DEFAULT_RELATION_KINDS])
      .meta({ description: "What a rule can be about, each kind once; writes are checked against this list, stored rows stay as they are. The extraction names every kind in its prompt and drops a relation of another kind, never its statement. A front end (`access.delegate`) can answer an ask only while every relation of its statement has one of these kinds, so taking one off the list sends such asks to the approval page." }),
    max_depth: z.number().int().min(2).max(64).default(16).meta({ description: "Levels of the entity tree, the top level included; a deeper attach or move is refused (`depth-limit`)." }),
    proposed_min_confidence: z.number().min(0).max(1).nullable().default(null).meta({
      description: "Confidence from which a proposed link already counts in search bundles; `null`: only confirmed links count.",
    }),
  })
  .strict();
export type GraphConfig = z.infer<typeof GraphConfig>;
