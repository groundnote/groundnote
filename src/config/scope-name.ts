import { z } from "zod";

/**
 * The name of a scope and of the instance: lower-case letters, digits and hyphens. A module of its own, so that the
 * `sealed` block of the config and the signed statements of `src/sealed/` use it without importing `file.ts`.
 */
export const ScopeName = z.string().regex(/^[a-z][a-z0-9-]{1,39}$/);
