import { z } from "zod";

/** Highest page a list answers (`entity_tree`, `link_list`); beyond it the call is `validation-failed`. */
export const MAX_PAGE = 10_000;

/** `page` of the MCP tools: an integer 1…MAX_PAGE. */
export const Page = z.number().int().min(1).max(MAX_PAGE).default(1);

/** `page` of the HTTP query string: the same bound after coercion. */
export const PageQuery = z.coerce.number().int().min(1).max(MAX_PAGE).default(1);
