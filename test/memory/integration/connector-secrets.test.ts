import { describe, expect, it } from "vitest";
import { parseConfig } from "../../../src/config/file.js";
import { checkConnectorSecrets, checkExtractionSecret } from "../../../src/config/startup.js";
import { validConfig } from "../../support/config.js";

const TOKEN = "GROUNDNOTE_CONNECTOR_CLICKUP_ACME";
const HOOK = "GROUNDNOTE_CONNECTOR_CLICKUP_ACME_HOOK";
const config = parseConfig({
  ...validConfig(),
  connectors: [{ id: "acme-tasks", kind: "handoff", system: "clickup", scope: "acme", list: "901", space: "77", list_name: "Tasks", key_field: "cf-key", token_env: TOKEN, status_map: { complete: "done" }, webhook_secret_env: HOOK }],
});

describe("connector secrets at start (instead of a silent 404 at the event route)", () => {
  it("refuses a missing token, a missing and a short webhook secret, naming the variable only", () => {
    expect(() => { checkConnectorSecrets(config, { [HOOK]: "s".repeat(32) }); }).toThrow(expect.objectContaining({ reason: "connector-secret-missing" }));
    expect(() => { checkConnectorSecrets(config, { [TOKEN]: "t".repeat(20) }); }).toThrow(expect.objectContaining({ reason: "connector-secret-missing" }));
    const short = "s".repeat(15);
    let message = "";
    try {
      checkConnectorSecrets(config, { [TOKEN]: "t".repeat(20), [HOOK]: short });
    } catch (error) {
      expect(error).toMatchObject({ reason: "connector-secret-too-short" });
      message = (error as Error).message;
    }
    expect(message).toContain(HOOK);
    expect(message).not.toContain(short);
  });

  it("starts with both set and the secret long enough", () => {
    expect(() => { checkConnectorSecrets(config, { [TOKEN]: "t".repeat(20), [HOOK]: "s".repeat(16) }); }).not.toThrow();
  });
});

describe("the key of the internal extraction runner at start (review M2)", () => {
  const KEY = "GROUNDNOTE_EXTRACTION_KEY";
  const internal = parseConfig({ ...validConfig(), memory: { extraction: { enabled: true, runner: "internal", model: "claude-test", api_key_env: KEY, price: { input_usd_per_mtok: 3, output_usd_per_mtok: 15 } } } });

  it("refuses a missing or empty key, naming the variable only", () => {
    expect(() => { checkExtractionSecret(internal, {}); }).toThrow(expect.objectContaining({ reason: "extraction-secret-missing" }));
    expect(() => { checkExtractionSecret(internal, { [KEY]: "" }); }).toThrow(/GROUNDNOTE_EXTRACTION_KEY/);
  });

  it("starts with the key set, and asks nothing of the subscription runner", () => {
    expect(() => { checkExtractionSecret(internal, { [KEY]: "k".repeat(40) }); }).not.toThrow();
    const external = parseConfig({ ...validConfig(), memory: { extraction: { enabled: true, runner: "external", model: "claude-test", price: { input_usd_per_mtok: 3, output_usd_per_mtok: 15 } } } });
    expect(() => { checkExtractionSecret(external, {}); }).not.toThrow();
  });
});
