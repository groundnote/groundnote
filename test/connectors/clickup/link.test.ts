import { describe, expect, it } from "vitest";
import { ConnectorConfig } from "../../../src/config/memory/index.js";
import { clickupLink } from "../../../src/connectors/clickup/link.js";
import { hubspotLink } from "../../../src/connectors/hubspot/link.js";
import { linkConnectorContract } from "../../fixtures/contracts/conformance.js";

const clickup = ConnectorConfig.parse({ id: "acme-clickup", kind: "link", system: "clickup", scope: "acme", workspace: "9", mcp: { server: "clickup", tool: "clickup_get_task", ref_arg: "task_id" } });
const hubspot = ConnectorConfig.parse({ id: "acme-hubspot", kind: "link", system: "hubspot", scope: "acme", portal: "123456" });
if (clickup.kind !== "link" || clickup.system !== "clickup" || hubspot.kind !== "link" || hubspot.system !== "hubspot") throw new Error("fixture");

linkConnectorContract(() => clickupLink(clickup), { input: "https://app.clickup.com/t/86c0abcde", ref: "86c0abcde" }, ["", "86c", "https://evil.example/t/86c0abcde", "https://app.clickup.com/t/86c0abcde?x=1", "86C0ABCDE"]);
linkConnectorContract(() => hubspotLink(hubspot), { input: "https://app-eu1.hubspot.com/contacts/123456/record/0-3/987", ref: "deal:987" }, ["", "deal:", "deal:abc", "https://app.hubspot.com/contacts/999/record/0-3/987", "https://app.hubspot.com.evil.example/contacts/123456/record/0-3/987", "lead:1"]);

describe("link connectors", () => {
  it("names the configured MCP tool with the ref, or none", () => {
    expect(clickupLink(clickup).liveHint("86c0abcde")).toEqual({ url: "https://app.clickup.com/t/86c0abcde", mcp: { server: "clickup", tool: "clickup_get_task", args: { task_id: "86c0abcde" } } });
    expect(hubspotLink(hubspot).liveHint("contact:5")).toEqual({ url: "https://app.hubspot.com/contacts/123456/record/0-1/5", mcp: null });
  });
});
