/**
 * What can be connected to a scope; `not_connected` names what is not. Here and not in `src/contracts/output.ts`, so
 * that the scope key `connected_externally` can name them: the contracts load `src/config/file.ts` back.
 */
export const CHANNELS = ["jamie", "outlook", "teams", "gmail", "proton", "notion", "clickup"] as const;
