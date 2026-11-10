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

describe("one Notion token per connector at start (D401)", () => {
  const ONE = "GROUNDNOTE_CONNECTOR_NOTION_ONE";
  const TWO = "GROUNDNOTE_CONNECTOR_NOTION_TWO";
  const notion = parseConfig({
    ...validConfig(),
    connectors: [
      { id: "notion-one", kind: "ingest", system: "notion", scope: "acme", roots: ["page:0123456789abcdef"], token_env: ONE },
      { id: "notion-two", kind: "ingest", system: "notion", scope: "acme", roots: ["page:fedcba9876543210"], token_env: TWO },
    ],
  });

  it("refuses the same token value under two variables, naming both variables and never the value", () => {
    const token = "ntn_same-token-value";
    let message = "";
    try {
      checkConnectorSecrets(notion, { [ONE]: token, [TWO]: token });
    } catch (error) {
      expect(error).toMatchObject({ reason: "connector-token-shared" });
      message = (error as Error).message;
    }
    expect(message).toContain(ONE);
    expect(message).toContain(TWO);
    expect(message).not.toContain(token);
  });

  it("starts with two different tokens", () => {
    expect(() => { checkConnectorSecrets(notion, { [ONE]: "ntn_one", [TWO]: "ntn_two" }); }).not.toThrow();
  });

  it("finds the shared value past a connector in between, naming the first and the third variable", () => {
    const THREE = "GROUNDNOTE_CONNECTOR_NOTION_THREE";
    const three = parseConfig({
      ...validConfig(),
      connectors: [
        { id: "notion-one", kind: "ingest", system: "notion", scope: "acme", roots: ["page:0123456789abcdef"], token_env: ONE },
        { id: "notion-two", kind: "ingest", system: "notion", scope: "acme", roots: ["page:fedcba9876543210"], token_env: TWO },
        { id: "notion-three", kind: "ingest", system: "notion", scope: "beta", roots: ["page:00112233445566778899"], token_env: THREE },
      ],
    });
    let message = "";
    try {
      checkConnectorSecrets(three, { [ONE]: "ntn_same", [TWO]: "ntn_other", [THREE]: "ntn_same" });
    } catch (error) {
      expect(error).toMatchObject({ reason: "connector-token-shared" });
      message = (error as Error).message;
    }
    expect(message).toContain(ONE);
    expect(message).toContain(THREE);
    expect(message).not.toContain(TWO);
  });

  it("leaves ClickUp handoff tokens out: the same value as a Notion token or as each other starts", () => {
    const CLICKUP_ACME = "GROUNDNOTE_CONNECTOR_CLICKUP_ACME";
    const CLICKUP_BETA = "GROUNDNOTE_CONNECTOR_CLICKUP_BETA";
    const handoff = (id: string, scope: string, list: string, token: string) => ({ id, kind: "handoff", system: "clickup", scope, list, space: "77", list_name: "Tasks", key_field: "cf-key", token_env: token, status_feedback: false });
    const notionOne = { id: "notion-one", kind: "ingest", system: "notion", scope: "acme", roots: ["page:0123456789abcdef"], token_env: ONE };
    const before = parseConfig({ ...validConfig(), connectors: [handoff("handoff-acme", "acme", "901", CLICKUP_ACME), notionOne] });
    const after = parseConfig({ ...validConfig(), connectors: [notionOne, handoff("handoff-acme", "acme", "901", CLICKUP_ACME), handoff("handoff-beta", "beta", "902", CLICKUP_BETA)] });
    const token = "same-token-value";
    expect(() => { checkConnectorSecrets(before, { [CLICKUP_ACME]: token, [ONE]: token }); }).not.toThrow();
    expect(() => { checkConnectorSecrets(after, { [ONE]: token, [CLICKUP_ACME]: token, [CLICKUP_BETA]: token }); }).not.toThrow();
  });
});

describe("the key of the internal extraction runner at start (review M2)", () => {
  const KEY = "GROUNDNOTE_EXTRACTION_KEY";
  const internal = parseConfig({ ...validConfig(), memory: { extraction: { enabled: true, runner: "internal", model: "claude-test", api_key_env: KEY, price: { input_usd_per_mtok: 3, output_usd_per_mtok: 15 } } } });

  it("refuses a missing or empty key, naming the variable only", () => {
    expect(() => { checkExtractionSecret(internal, {}); }).toThrow(expect.objectContaining({ reason: "extraction-secret-missing" }));
    expect(() => { checkExtractionSecret(internal, { [KEY]: "" }); }).toThrow(/GROUNDNOTE_EXTRACTION_KEY/);
  });

  it("refuses a missing key while a scope has batch on beside the subscription runner (D415)", () => {
    const batch = parseConfig({
      ...validConfig(),
      memory: { extraction: { enabled: true, model: "claude-test", api_key_env: KEY, price: { input_usd_per_mtok: 3, output_usd_per_mtok: 15 } }, scopes: { acme: { extraction_batch: true } } },
    });
    expect(() => { checkExtractionSecret(batch, {}); }).toThrow(/GROUNDNOTE_EXTRACTION_KEY is required by memory.extraction with extraction_batch/);
    expect(() => { checkExtractionSecret(batch, { [KEY]: "k".repeat(40) }); }).not.toThrow();
  });

  it("starts with the key set, and asks nothing of the subscription runner", () => {
    expect(() => { checkExtractionSecret(internal, { [KEY]: "k".repeat(40) }); }).not.toThrow();
    const external = parseConfig({ ...validConfig(), memory: { extraction: { enabled: true, runner: "external", model: "claude-test", price: { input_usd_per_mtok: 3, output_usd_per_mtok: 15 } } } });
    expect(() => { checkExtractionSecret(external, {}); }).not.toThrow();
  });
});
