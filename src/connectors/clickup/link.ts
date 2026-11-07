import type { LinkConnectorConfig } from "../../config/memory/index.js";
import type { LinkConnector, LiveHint } from "../../contracts/connector.js";

const TASK_ID = /^[a-z0-9]{5,15}$/;
const TASK_URL = /^https:\/\/app\.clickup\.com\/t\/([a-z0-9]{5,15})\/?$/;

/** A ClickUp task as a foreign identifier: its id, bare or in a task link. No network. */
export function clickupLink(config: Extract<LinkConnectorConfig, { system: "clickup" }>): LinkConnector {
  return {
    kind: "link",
    parseRef(input) {
      const value = input.trim();
      if (TASK_ID.test(value)) return value;
      return TASK_URL.exec(value)?.[1] ?? null;
    },
    liveHint(ref): LiveHint {
      return {
        url: `https://app.clickup.com/t/${ref}`,
        mcp: config.mcp === null ? null : { server: config.mcp.server, tool: config.mcp.tool, args: { [config.mcp.ref_arg]: ref } },
      };
    },
  };
}
