import { describe, expect, it } from "vitest";
import { ConnectorConfig, type HandoffConnectorConfig } from "../../../src/config/memory/index.js";
import { handoffKey } from "../../../src/contracts/connector.js";
import { clickupHandoff, clickupTaskState } from "../../../src/connectors/clickup/handoff.js";
import { handoffConnectorContract } from "../../fixtures/contracts/conformance.js";
import { FakeClickup, TOKEN } from "../../memory/output/fake-clickup.js";

const CONFIG = ConnectorConfig.parse({
  id: "acme-tasks", kind: "handoff", system: "clickup", scope: "acme", list: "901", space: "77", list_name: "Tasks", key_field: "cf-key",
  token_env: "GROUNDNOTE_CONNECTOR_CLICKUP_ACME", fields: { debtor: "cf-debtor", ref: "cf-ref" }, assignees: { "entity/acme-e0002": "4711" }, status_feedback: false,
}) as HandoffConnectorConfig;

function make(api = new FakeClickup()) {
  const connector = clickupHandoff(CONFIG, { fetch: api.fetch, now: () => new Date(0), token: TOKEN }, "Europe/Berlin");
  return Object.assign(connector, { loseNextAnswer: () => { api.loseNextAnswer(); } });
}

handoffConnectorContract(() => make());

const ITEM = { statement: "Bernd schickt die Preisliste an den Einkauf.", due: "2026-03-13", debtor: { entity: "entity/acme-e0002", name: "Bernd Braun" }, ref: "rule/acme-0001@1" };

describe("ClickUp handoff connector", () => {
  it("creates a task with name, due day, assignee and the mapped fields, the token as Authorization", async () => {
    const api = new FakeClickup();
    const ref = await make(api).create(ITEM, handoffKey("acme", ITEM.ref));
    expect(api.tasks).toEqual([{ id: ref, name: ITEM.statement, list: "901", status: "to do", due_date: String(Date.parse("2026-03-13T22:59:59.000Z")), fields: { "cf-key": "groundnote:acme:rule/acme-0001", "cf-debtor": "Bernd Braun", "cf-ref": ITEM.ref }, assignees: [4711] }]);
    expect(new Set(api.calls.map((c) => c.auth))).toEqual(new Set([TOKEN]));
    expect(api.calls.map((c) => new URL(c.url).host)).toEqual(["api.clickup.com", "api.clickup.com"]);
  });

  it.each([
    ["a renamed list", { name: "Other" }],
    ["a list in another space", { space: { id: "78" } }],
  ])("refuses to write into %s and creates nothing", async (_case, change) => {
    const api = new FakeClickup();
    api.list = { ...api.list, ...change };
    await expect(make(api).create(ITEM, "groundnote:acme:rule/acme-0001")).rejects.toMatchObject({ reason: "list-lock" });
    expect(api.tasks).toEqual([]);
  });

  it("reads a task fresh, lower-cases its status, and knows nothing of a task in another list", async () => {
    const api = new FakeClickup();
    const ref = await make(api).create(ITEM, "groundnote:acme:rule/acme-0001");
    const runtime = { fetch: api.fetch, now: () => new Date(0), token: TOKEN };
    if (api.tasks[0] !== undefined) api.tasks[0].status = "Complete";
    expect(await clickupTaskState(CONFIG, runtime, ref)).toEqual({ status: "complete", due: "2026-03-13" });
    if (api.tasks[0] !== undefined) api.tasks[0].list = "902";
    expect(await clickupTaskState(CONFIG, runtime, ref)).toBeNull();
  });

  it("fails without a token and never names it in an error", async () => {
    const connector = clickupHandoff(CONFIG, { fetch: new FakeClickup().fetch, now: () => new Date(0) }, "Europe/Berlin");
    await expect(connector.findByKey("k")).rejects.toThrow("clickup http 401");
    const leaky = clickupHandoff(CONFIG, { fetch: () => Promise.resolve(new Response(`bad ${TOKEN}`, { status: 500 })), now: () => new Date(0), token: TOKEN }, "Europe/Berlin");
    await expect(leaky.findByKey("k")).rejects.toThrow(/^clickup http 500$/);
  });
});

describe("findByKey against a filter ClickUp ignored", () => {
  it("takes only a task whose key field holds exactly the key", async () => {
    const fetch = (): Promise<Response> =>
      Promise.resolve(new Response(JSON.stringify({ tasks: [{ id: "86c00009", custom_fields: [{ id: "cf-key", value: "groundnote:acme:rule/acme-0002" }] }, { id: "86c00010", custom_fields: [] }] }), { status: 200, headers: { "content-type": "application/json" } }));
    const connector = clickupHandoff(CONFIG, { fetch, now: () => new Date(0), token: TOKEN }, "Europe/Berlin");
    expect(await connector.findByKey(handoffKey("acme", "rule/acme-0001@1"))).toBeNull();
    expect(await connector.findByKey("groundnote:acme:rule/acme-0002")).toBe("86c00009");
  });
});
