import { afterEach, describe, expect, it, vi } from "vitest";
import { ApprovalConfig } from "../../../src/config/approval.js";
import { parseConfig } from "../../../src/config/file.js";
import { rerunApproval } from "../../../src/decision/policy/approval-rerun.js";
import type * as Sites from "../../../src/decision/policy/doubt-sites.js";
import { intake } from "../../../src/decision/policy/intake.js";
import { absorbCorroborating } from "../../../src/domain/kinds/proposal-port.js";
import { ProposalRequest } from "../../../src/domain/proposal-schemas.js";
import { searchSettings } from "../../../src/domain/rules.js";
import { SourceRequest } from "../../../src/domain/source-schemas.js";
import { storeSource } from "../../../src/domain/sources.js";
import { jsonLogger } from "../../../src/log.js";
import { ApprovalRerunAnswer } from "../../../src/trust/rerun-schemas.js";
import { mailRequest } from "../../domain/sources-fixtures.js";
import { closeStores, NOW, openStores, tempDir, type Stores } from "../../support/db.js";
import { validConfig } from "../../support/config.js";

// D466, #436 point 7: where the sites of a held proposal cannot be read, the page goes on and counts the doubt as unread;
// the classification is untouched. Every name and line here is invented.
vi.mock("../../../src/decision/policy/doubt-sites.js", async (original) => {
  const actual = await original<typeof Sites>();
  return {
    ...actual,
    doubtSites: () => {
      throw new RangeError("sites broken");
    },
  };
});

const APPROVAL = ApprovalConfig.parse({ mode: "manual", internal_senders: ["example.org"], authserv_ids: ["mx.example.org"] });
const SETTINGS = searchSettings(parseConfig(validConfig()));
const MAIL = "mail:<x@vendor.example>";
const QUOTE = "Bei den schwarzen Haken bitte immer erst die Lieferzeit abfragen.";
const TEXT = ["Hallo Herr Beispiel,", "", QUOTE, "", "Mit freundlichen Grüßen", "", "", "Einkauf: Paweł Nowak"].join("\n");

const opened: Stores[] = [];
afterEach(() => {
  for (const s of opened.splice(0)) closeStores(s);
});

function stored(): Stores {
  const stores = openStores(tempDir());
  opened.push(stores);
  stores.scopes.create("acme");
  const db = stores.scopes.open("acme");
  const base = mailRequest();
  const request = { ...base, source: { ...(base.source as object), id: MAIL, thread: MAIL, sender: "anna.muster@vendor.example" }, text: TEXT, attachments: [] };
  expect(storeSource(db, SourceRequest.parse(request), { feeder: "service:1", now: NOW }).ok).toBe(true);
  const proposal = ProposalRequest.parse({
    scope: "acme", kind: "rule", statement: "Vor Bestellungen schwarzer Haken die Lieferzeit abfragen.", source: { kind: "mail", id: MAIL, quote: QUOTE, link: null },
    said_at: "2026-11-12T09:00:00Z", speaker: null, relations: [], keywords: [], valid_from: "2026-11-12", supersedes: null,
  }) as ProposalRequest;
  const created = intake(db, proposal, {
    channel: "mcp", grantId: "service:1", rights: ["read", "propose"], now: NOW, publicUrl: "https://groundnote.example.org", search: SETTINGS,
    approval: APPROVAL, feeders: [], release: undefined, agentEmails: new Set<string>(), log: jsonLogger(() => undefined, () => NOW),
  });
  expect(created.ok).toBe(true);
  return stores;
}

const rerun = (stores: Stores, dryRun: boolean, logs: string[]): ApprovalRerunAnswer =>
  ApprovalRerunAnswer.parse(
    rerunApproval(
      stores.scopes.open("acme"),
      "acme",
      { now: NOW, search: SETTINGS, approval: APPROVAL, feeders: [], release: undefined, log: jsonLogger((line) => logs.push(line), () => NOW), absorb: absorbCorroborating, agentEmails: new Set<string>() },
      { after: 0, dryRun, startedBy: "ops" },
    ),
  );

describe("D466: sites that cannot be read", () => {
  it("count the raised doubt as unread, keep the classification's counts and log the error's name in the real run", () => {
    const stores = stored();
    const dryLogs: string[] = [];
    const dry = rerun(stores, true, dryLogs);
    expect(dry.examined).toBe(1);
    expect(dry.held_exceptions.uncertain).toBe(1);
    expect(dry.held_patterns["foreign-letter"]).toBe(1);
    expect(dry.held_doubt_sites).toEqual({ "foreign-letter|mail|unread": 1 });
    expect(dryLogs).toEqual([]);
    const logs: string[] = [];
    const real = rerun(stores, false, logs);
    expect({ ...dry, run: real.run, dry_run: false }).toEqual(real);
    const errors = logs.map((line) => JSON.parse(line) as { event?: string; msg?: string; name?: string }).filter((line) => JSON.stringify(line).includes("doubt-sites-error"));
    expect(errors).toHaveLength(1);
    expect(JSON.stringify(errors[0])).toContain("RangeError");
    expect(logs.join("\n")).not.toContain("Paweł");
  });
});
