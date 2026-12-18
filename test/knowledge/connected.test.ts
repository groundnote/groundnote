import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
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

type External = Config["scopes"][number]["connected_externally"];

/** `acme` and `beta` with what each declares as read from outside; nothing by default. */
function scopes(external: { acme?: External; beta?: External } = {}): Config["scopes"] {
  return (["acme", "beta"] as const).map((name) => ({ name, providers_allowed: [], reranker: false, search_order: "reranker", accept_mcp_sources: false, connected_externally: external[name] ?? [] }));
}

describe("not_connected (docs/memory.md §9)", () => {
  it("names every channel a scope does not read; link and handoff connectors read nothing", () => {
    expect(notConnected({ feeders, connectors, scopes: scopes() }, ["acme"])).toEqual(["gmail", "proton", "notion", "clickup"]);
    expect(notConnected({ feeders, connectors, scopes: scopes() }, ["beta"])).toEqual(["jamie", "outlook", "teams", "gmail", "proton", "clickup"]);
  });

  it("counts a Gmail feeder and a Proton folder as read in their scope (package sources)", () => {
    const mail = FeedersConfig.parse([
      { id: "gmail-one", kind: "gmail", mailbox: "me@example.org", scope: "acme", client_id: "1234567890-abc.apps.googleusercontent.com" },
      { id: "proton-one", kind: "imap", mailbox: "me@example.org", username: "me@example.org", folders: [{ path: "INBOX", scope: "beta" }] },
    ]);
    expect(notConnected({ feeders: mail, connectors: [], scopes: scopes() }, ["acme"])).toEqual(["jamie", "outlook", "teams", "proton", "notion", "clickup"]);
    expect(notConnected({ feeders: mail, connectors: [], scopes: scopes() }, ["beta"])).toEqual(["jamie", "outlook", "teams", "gmail", "notion", "clickup"]);
  });

  it("over several scopes names what any of them misses", () => {
    expect(notConnected({ feeders, connectors, scopes: scopes() }, ["acme", "beta"])).toEqual(["jamie", "outlook", "teams", "gmail", "proton", "notion", "clickup"]);
  });
});

describe("connected_externally (channel interface C3)", () => {
  it("counts a declared channel as read in its scope only, beside the feeders and connectors", () => {
    const declared = scopes({ beta: ["outlook", "gmail"] });
    expect(notConnected({ feeders, connectors, scopes: declared }, ["beta"])).toEqual(["jamie", "teams", "proton", "clickup"]);
    expect(notConnected({ feeders, connectors, scopes: declared }, ["acme"])).toEqual(["gmail", "proton", "notion", "clickup"]);
    expect(notConnected({ feeders, connectors, scopes: declared }, ["acme", "beta"])).toEqual(["jamie", "teams", "gmail", "proton", "notion", "clickup"]);
  });

  it("over several scopes still names a channel one of them declares and another does not read", () => {
    expect(notConnected({ feeders: [], connectors: [], scopes: scopes({ acme: ["outlook"] }) }, ["acme", "beta"])).toContain("outlook");
    expect(notConnected({ feeders: [], connectors: [], scopes: scopes({ acme: ["outlook"], beta: ["outlook"] }) }, ["acme", "beta"])).not.toContain("outlook");
  });

  it("is read by no file of src/auth/** or src/mcp/tools/**, only by the config schema and not_connected", () => {
    const root = join(import.meta.dirname, "../../src");
    // Every form counts (`.key`, `?.key`, `["key"]`, `{ key }`, `key:`); only comments, which name it, are left out.
    const code = (file: string): string => readFileSync(join(root, file), "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
    const readers = readdirSync(root, { recursive: true, encoding: "utf8" })
      .filter((file) => file.endsWith(".ts") && /\bconnected_externally\b/.test(code(file)))
      .sort();
    expect(readers).toEqual(["config/file.ts", "knowledge/connected.ts"]);
    expect(readers.filter((file) => file.startsWith("auth/") || file.startsWith("mcp/tools/"))).toEqual([]);
  });
});
