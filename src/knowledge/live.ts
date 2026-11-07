import type { LinkConnector } from "../contracts/connector.js";
import type { EntityRef } from "../contracts/kinds.js";
import type { LiveEntry } from "../contracts/output.js";
import type { IdentityPort } from "../contracts/ports.js";

/** The sentence every live hint carries (docs/memory.md §9). */
export const LIVE_NOTE = "This shows what was said. Fetch the current state from the system itself, with your own rights.";

/** The link connectors of one scope by system; a scope has at most one per system (§7). */
export type LinkConnectors = (scope: string) => ReadonlyMap<string, LinkConnector>;

export interface LiveDeps {
  identity: IdentityPort;
  links: LinkConnectors;
}

/**
 * `live[]` for the entities an answer touches: only a proven identifier of kind `external` in a system
 * with a link connector. Groundnote calls nothing here; the agent fetches the state over that system's MCP.
 * An id the connector cannot read gives no hint, because a value of a foreign system is not ours to fix.
 */
export async function liveFor(deps: LiveDeps, scope: string, entities: readonly EntityRef[]): Promise<LiveEntry[]> {
  const connectors = deps.links(scope);
  if (connectors.size === 0) return [];
  const answers = await Promise.all(
    [...new Set(entities)].map(async (entity): Promise<LiveEntry[]> => {
      const identifiers = await deps.identity.identifiersOf(scope, entity);
      return identifiers.flatMap((identifier): LiveEntry[] => {
        if (identifier.kind !== "external" || identifier.system === null || identifier.origin === "proposed") return [];
        const connector = connectors.get(identifier.system);
        const ref = connector?.parseRef(identifier.value) ?? null;
        if (connector === undefined || ref === null) return [];
        return [{ entity, system: identifier.system, hint: connector.liveHint(ref), note: LIVE_NOTE }];
      });
    }),
  );
  return answers.flat();
}
