import type { LinkConnectorConfig } from "../../config/memory/index.js";
import type { LinkConnector, LiveHint } from "../../contracts/connector.js";

/** HubSpot's object type ids of the standard objects a record link carries. */
const TYPE_IDS = { contact: "0-1", company: "0-2", deal: "0-3", ticket: "0-5" } as const;
type ObjectType = keyof typeof TYPE_IDS;
const BY_TYPE_ID = new Map(Object.entries(TYPE_IDS).map(([type, id]) => [id, type as ObjectType]));
const REF = /^(contact|company|deal|ticket):(\d{1,20})$/;
const RECORD_URL = /^https:\/\/app(?:-[a-z0-9]{2,6})?\.hubspot\.com\/contacts\/(\d{1,20})\/record\/(0-[1235])\/(\d{1,20})\/?$/;

/**
 * A HubSpot record as a foreign identifier, `deal:123`: by its form or its record link of the configured
 * portal. A link of another portal is not this connector's. Groundnote never calls HubSpot (§7).
 */
export function hubspotLink(config: Extract<LinkConnectorConfig, { system: "hubspot" }>): LinkConnector {
  return {
    kind: "link",
    parseRef(input) {
      const value = input.trim();
      if (REF.test(value)) return value;
      const match = RECORD_URL.exec(value);
      if (match?.[1] !== config.portal) return null;
      const type = BY_TYPE_ID.get((match[2] ?? "") as (typeof TYPE_IDS)[ObjectType]);
      return type === undefined ? null : `${type}:${match[3] ?? ""}`;
    },
    liveHint(ref): LiveHint {
      const [type, id] = ref.split(":") as [ObjectType, string];
      return {
        url: `https://app.hubspot.com/contacts/${encodeURIComponent(config.portal)}/record/${TYPE_IDS[type]}/${id}`,
        mcp: config.mcp === null ? null : { server: config.mcp.server, tool: config.mcp.tool, args: { [config.mcp.ref_arg]: ref } },
      };
    },
  };
}
