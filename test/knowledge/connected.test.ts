import { describe, expect, it } from "vitest";
import { ConnectorsConfig } from "../../src/config/memory/index.js";
import type { Config } from "../../src/config/file.js";
import { FeedersConfig } from "../../src/config/feeders.js";
import { notConnected } from "../../src/knowledge/connected.js";

const feeders: Config["feeders"] = [
  { id: "jamie-one", kind: "jamie", key_scope: "me", routes: [{ tag: "acme", scope: "acme" }] },
  { id: "graph-one", kind: "graph", tenant_id: "00000000-0000-4000-8000-000000000001", client_id: "00000000-0000-4000-8000-000000000002", mailboxes: [{ address: "post@example.org", scope: "acme", folders: ["inbox"], chats: true }] },
];
const connectors = ConnectorsConfig.parse([
  { id: "acme-hubspot", kind: "link", system: "hubspot", scope: "acme", portal: "1" },
  { id: "acme-tasks", kind: "handoff", system: "clickup", scope: "acme", list: "1", space: "2", list_name: "Tasks", key_field: "f", token_env: "GROUNDNOTE_CONNECTOR_CLICKUP_ACME", status_feedback: false },
  { id: "beta-notion", kind: "ingest", system: "notion", scope: "beta", roots: ["workspace"], token_env: "GROUNDNOTE_CONNECTOR_NOTION_BETA" },
]);

describe("not_connected (docs/memory.md §9)", () => {
  it("names every channel a scope does not read; link and handoff connectors read nothing", () => {
    expect(notConnected({ feeders, connectors }, ["acme"])).toEqual(["gmail", "proton", "notion", "clickup"]);
    expect(notConnected({ feeders, connectors }, ["beta"])).toEqual(["jamie", "outlook", "teams", "gmail", "proton", "clickup"]);
  });

  it("counts a Gmail feeder and a Proton folder as read in their scope (package sources)", () => {
    const mail = FeedersConfig.parse([
      { id: "gmail-one", kind: "gmail", mailbox: "me@example.org", scope: "acme", client_id: "1234567890-abc.apps.googleusercontent.com" },
      { id: "proton-one", kind: "imap", mailbox: "me@example.org", username: "me@example.org", folders: [{ path: "INBOX", scope: "beta" }] },
    ]);
    expect(notConnected({ feeders: mail, connectors: [] }, ["acme"])).toEqual(["jamie", "outlook", "teams", "proton", "notion", "clickup"]);
    expect(notConnected({ feeders: mail, connectors: [] }, ["beta"])).toEqual(["jamie", "outlook", "teams", "gmail", "notion", "clickup"]);
  });

  it("over several scopes names what any of them misses", () => {
    expect(notConnected({ feeders, connectors }, ["acme", "beta"])).toEqual(["jamie", "outlook", "teams", "gmail", "proton", "notion", "clickup"]);
  });
});
