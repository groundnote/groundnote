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
      .refine((types) => new Set(types).size === types.length, { message: "entity types must be unique" })
      .default([...DEFAULT_ENTITY_TYPES]),
    relation_kinds: z
      .array(EntityType)
      .min(1)
      .refine((kinds) => new Set(kinds).size === kinds.length, { message: "relation kinds must be unique" })
      .default([...DEFAULT_RELATION_KINDS]),
    max_depth: z.number().int().min(2).max(64).default(16),
    proposed_min_confidence: z.number().min(0).max(1).nullable().default(null),
  })
  .strict();
export type GraphConfig = z.infer<typeof GraphConfig>;
