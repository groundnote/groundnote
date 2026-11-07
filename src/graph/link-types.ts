/** Link types of the graph (docs/graph.md); schema-only, so the CLI can import them (architecture §2, AT6). */
export const PROPOSABLE_TYPES = ["concerns", "belongs_to", "contradicts", "mentions", "same_as", "refines", "related"] as const;
export const COMPUTED_TYPES = ["replies_to", "attachment_of", "sourced_from", "supersedes"] as const;
export const LINK_TYPES = [...PROPOSABLE_TYPES, ...COMPUTED_TYPES] as const;
export type ProposableType = (typeof PROPOSABLE_TYPES)[number];
export type LinkType = (typeof LINK_TYPES)[number];
