import { describe, expect, it } from "vitest";
import { feederSecrets, type FeedersConfig } from "../../src/config/feeders.js";
import { StartupError } from "../../src/config/errors.js";
import { parseConfig } from "../../src/config/file.js";
import { validConfig } from "../support/config.js";

const JAMIE = { id: "jamie-one", kind: "jamie", key_scope: "me", default_scope: "acme" };
const GRAPH = {
  id: "graph-one",
  kind: "graph",
  tenant_id: "00000000-0000-4000-8000-000000000001",
  client_id: "00000000-0000-4000-8000-000000000002",
  mailboxes: [{ address: "post@example.org", scope: "acme", folders: ["inbox"] }],
};

function refusal(feeders: unknown[], overrides: Record<string, unknown> = {}): string {
  try {
    parseConfig({ ...validConfig(), feeders, ...overrides });
  } catch (error) {
    if (error instanceof StartupError) return error.message;
    throw error;
  }
  return "";
}

const parsed = (feeders: unknown[]): FeedersConfig => parseConfig({ ...validConfig(), feeders }).feeders;

describe("feeders config", () => {
  it("defaults to no feeder, and to 600 events a minute", () => {
    const config = parseConfig(validConfig());
    expect(config.feeders).toEqual([]);
    expect(config.limits.events_per_minute).toBe(600);
  });

  it.each([
    ["a feeder id twice", [JAMIE, JAMIE], "feeder-id-duplicate"],
    ["an unknown route scope", [{ ...JAMIE, routes: [{ tag: "a", scope: "nope" }] }], "feeder-scope-unknown"],
    ["an unknown default scope", [{ ...JAMIE, default_scope: "nope" }], "feeder-scope-unknown"],
    ["an unknown mailbox scope", [{ ...GRAPH, mailboxes: [{ address: "post@example.org", scope: "nope", folders: ["inbox"] }] }], "feeder-scope-unknown"],
    ["a tag twice with the same scope", [{ ...JAMIE, routes: [{ tag: "a", scope: "acme" }, { tag: "a", scope: "acme" }] }], "feeder-tag-duplicate"],
    ["a tag twice after NFC", [{ ...JAMIE, routes: [{ tag: "ä", scope: "acme" }, { tag: "ä", scope: "beta" }] }], "feeder-tag-duplicate"],
    ["a mailbox twice across feeders", [GRAPH, { ...GRAPH, id: "graph-two" }], "feeder-mailbox-duplicate"],
    ["a jamie feeder that can store nothing", [{ id: "jamie-one", kind: "jamie", key_scope: "me" }], "feeder-no-route"],
    ["a template without {id}", [{ ...JAMIE, link_template: "https://jamie.example.org/m" }], "feeder-link-template-invalid"],
    ["a template over http", [{ ...JAMIE, link_template: "http://jamie.example.org/{id}" }], "feeder-link-template-invalid"],
    ["a template with {id} in the host", [{ ...JAMIE, link_template: "https://{id}.example.org/" }], "feeder-link-template-invalid"],
  ])("refuses %s", (_name, feeders, code) => {
    expect(refusal(feeders)).toContain(code);
  });

  it("names the config path of a refusal", () => {
    expect(refusal([JAMIE, JAMIE])).toContain("feeders.1.id");
  });

  it("refuses a graph feeder while public_url is not https, and allows a jamie feeder then", () => {
    expect(refusal([GRAPH], { public_url: "http://groundnote.example.org" })).toContain("feeder-public-url-not-https");
    expect(refusal([JAMIE], { public_url: "http://groundnote.example.org" })).toBe("");
  });

  it("refuses an id with an underscore, so the variable name stays unique", () => {
    expect(refusal([{ ...JAMIE, id: "jamie_one" }])).toContain("feeders.0.id");
  });

  it("refuses a duplicate internal participant", () => {
    const approval = { mode: "manual", scopes: { acme: { mode: "manual", internal_participants: ["a@example.org", "a@example.org"] } } };
    expect(refusal([], { approval })).toContain("approval-participant-duplicate");
  });

  it("accepts a template with {id} in the path", () => {
    expect(parsed([{ ...JAMIE, link_template: "https://jamie.example.org/m/{id}" }])[0]).toMatchObject({ link_template: "https://jamie.example.org/m/{id}" });
  });
});

const API = "GROUNDNOTE_FEEDER_JAMIE_ONE_API_KEY";
const HOOK = "GROUNDNOTE_FEEDER_JAMIE_ONE_WEBHOOK_SECRET";
const SECRET = "GROUNDNOTE_FEEDER_GRAPH_ONE_CLIENT_SECRET";
const STATE = "GROUNDNOTE_FEEDER_GRAPH_ONE_CLIENT_STATE";
const VALUES = {
  api: "value-of-the-api-key",
  hook: "value-of-the-webhook-secret",
  secret: "value-of-the-client-secret",
  state: "value-of-the-client-state-0123456789",
};
const FULL = { [API]: VALUES.api, [HOOK]: VALUES.hook, [SECRET]: VALUES.secret, [STATE]: VALUES.state };

function secretRefusal(env: Record<string, string | undefined>): StartupError {
  try {
    feederSecrets({ feeders: parsed([JAMIE, GRAPH]) }, env);
  } catch (error) {
    if (error instanceof StartupError) return error;
    throw error;
  }
  throw new Error("expected a refusal");
}

describe("feederSecrets", () => {
  it("reads every secret by the upper-cased id", () => {
    const secrets = feederSecrets({ feeders: parsed([JAMIE, GRAPH]) }, FULL);
    expect(secrets.get("jamie-one")).toEqual({ kind: "jamie", apiKey: VALUES.api, webhookSecret: VALUES.hook });
    expect(secrets.get("graph-one")).toEqual({ kind: "graph", credential: { kind: "secret", secret: VALUES.secret }, clientState: VALUES.state });
  });

  it("needs nothing without a feeder", () => {
    expect(feederSecrets({ feeders: [] }, {}).size).toBe(0);
  });

  it.each([API, HOOK, SECRET, STATE])("refuses a missing or empty %s and names it", (name) => {
    for (const value of [undefined, ""]) {
      const error = secretRefusal({ ...FULL, [name]: value });
      expect(error.reason).toBe("feeder-secret-missing");
      expect(error.message).toContain(name);
    }
  });

  it.each([
    ["a short webhook secret", HOOK, "x".repeat(15)],
    ["a short client state", STATE, "x".repeat(31)],
    ["a long client state", STATE, "x".repeat(129)],
  ])("refuses %s without its value", (_name, name, value) => {
    const error = secretRefusal({ ...FULL, [name]: value });
    expect(error.reason).toBe("feeder-secret-too-short");
    expect(error.message).toContain(name);
    expect(error.message).not.toContain(value);
  });

  it("takes the shortest allowed values", () => {
    expect(feederSecrets({ feeders: parsed([JAMIE, GRAPH]) }, { ...FULL, [HOOK]: "h".repeat(16), [STATE]: "s".repeat(32) }).size).toBe(2);
  });

  it("refuses a secret equal to another feeder secret or a service secret, without the value", () => {
    const shared = "the-same-value-in-two-variables-012345";
    for (const env of [{ ...FULL, [API]: shared, [STATE]: shared }, { ...FULL, [API]: shared, GROUNDNOTE_OPS_TOKEN: shared }]) {
      const error = secretRefusal(env);
      expect(error.reason).toBe("feeder-secret-reused");
      expect(error.message).toContain(API);
      expect(error.message).not.toContain(shared);
    }
  });

  it("no refusal ever carries a value", () => {
    for (const name of [API, HOOK, SECRET, STATE]) {
      const { message } = secretRefusal({ ...FULL, [name]: "" });
      for (const value of Object.values(VALUES)) expect(message).not.toContain(value);
    }
  });
});
