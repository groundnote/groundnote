import { afterEach, describe, expect, it } from "vitest";
import { scopeCounts } from "../../src/approval/policy-queries.js";
import type { Db } from "../../src/db/connection.js";
import { parseConfig, type Config } from "../../src/config/file.js";
import { decide } from "../../src/decision/decide.js";
import { storeAndRefresh } from "../../src/decision/policy/source-refresh.js";
import { SourceRequest } from "../../src/domain/source-schemas.js";
import { jsonLogger } from "../../src/log.js";
import { jamieRequest } from "../domain/sources-fixtures.js";
import { recordSourceEvent } from "../../src/domain/sources.js";
import { searchSettings } from "../../src/domain/rules.js";
import { accessApp, AUD, body, type AppFixture } from "../http/fixture.js";
import { postProposal, proposalBody, serviceBearer, storeSources } from "../http/proposal-fixtures.js";
import { validConfig } from "../support/config.js";
import { NOW } from "../support/db.js";
import { DECIDE_STRUCTURE } from "../memory/identity/support.js";

const ANNA = "anna@example.org";
const MAIL = "mail:<abc@example.org>";
const JAMIE = "jamie:m-42";
const ago = (days: number): Date => new Date(NOW.getTime() - days * 24 * 3_600_000);
const fixtures: AppFixture[] = [];
afterEach(() => {
  for (const f of fixtures.splice(0)) f.close();
});

interface Setup {
  f: AppFixture;
  config: Config;
  db: Db;
  token: string;
  page(path: string): Promise<string>;
  propose(overrides?: Record<string, unknown>): Promise<string>;
  counted(): number;
}

async function setup(approval: Record<string, unknown> = { mode: "manual" }): Promise<Setup> {
  const f = await accessApp(["acme"], { config: { approval, limits: { requests_per_minute: 1000 } } });
  fixtures.push(f);
  storeSources(f);
  const { token } = serviceBearer(f);
  f.person(ANNA, ["acme"], ["read", "decide"]);
  const jwt = await f.sign({ email: ANNA }, { aud: AUD.approval });
  const db = f.stores.scopes.open("acme");
  const config = parseConfig({ ...validConfig(), approval });
  return {
    f,
    config,
    db,
    token,
    page: async (path) => {
      const response = await f.app.request(path, { headers: { "cf-access-jwt-assertion": jwt } });
      expect(response.status).toBe(200);
      return response.text();
    },
    propose: async (overrides = {}) => {
      const response = await postProposal(f, token, proposalBody(overrides));
      expect(response.status).toBe(201);
      return ((await body(response)) as { ref: string }).ref.replace(/^rule\/(.+)@\d+$/, "$1");
    },
    counted: () => scopeCounts(db, "acme", config, "UTC", NOW).exceptions,
  };
}

const event = (db: Db, sourceId: string, kind: "deleted-upstream" | "restored-upstream" | "foreign-copy" | "link-unresolved", at: Date, extra: { actor?: string; ref?: string } = {}): void => {
  recordSourceEvent(db, { sourceId, kind, actor: extra.actor ?? "feeder:jamie-one", ref: extra.ref ?? null, at });
};

describe("source events on /approval/exceptions (§16.2)", () => {
  it("an empty section names that nothing happened, after the structure items", async () => {
    const s = await setup();
    const page = await s.page("/approval/exceptions?scope=acme");
    expect(page).toContain("Nothing happened to a source at its provider.");
    expect(page.indexOf('id="source-events"')).toBeGreaterThan(page.indexOf('id="large-subtree"'));
    expect(page.indexOf('id="source-events"')).toBeLessThan(page.indexOf('id="others"'));
  });

  it("newest first, each kind with its fields, in the viewer's words", async () => {
    const s = await setup();
    const rule = await s.propose();
    event(s.db, JAMIE, "deleted-upstream", ago(4));
    event(s.db, JAMIE, "restored-upstream", ago(3));
    event(s.db, MAIL, "foreign-copy", ago(2), { actor: "service:7" });
    event(s.db, MAIL, "link-unresolved", ago(1), { ref: `rule/${rule}` });
    const page = await s.page("/approval/exceptions?scope=acme");
    const kinds = [...page.matchAll(/data-source-event="([a-z-]+)"/g)].map((m) => m[1]);
    expect(kinds).toEqual(["link-unresolved", "foreign-copy", "restored-upstream", "deleted-upstream"]);
    expect(page).toContain("is deleted or no longer accessible at the provider");
    expect(page).toContain("Nothing was removed; use redaction to remove.");
    expect(page).toContain("is available at the provider again");
    expect(page).toContain("service:7");
    expect(page).toContain(`href="/approval/rules/${rule}"`);
  });

  it("the deleted notice counts the rules resting on the source, and not rejected or foreign ones", async () => {
    const s = await setup();
    const a = await s.propose();
    await s.propose({ statement: "Ask for the stock level before ordering black hooks." });
    event(s.db, JAMIE, "deleted-upstream", ago(1));
    expect(await s.page("/approval/exceptions?scope=acme")).toContain("2 rules rest on it");
    const result = decide(s.db, a, { decision: "reject", version: 1, reason: "falsch verstanden" }, { grantId: "person:1", identity: ANNA, now: NOW, lexical: searchSettings(s.config).lexical, structure: DECIDE_STRUCTURE });
    expect(result.ok).toBe(true);
    expect(await s.page("/approval/exceptions?scope=acme")).toContain("1 rule rests on it");
    expect(await s.page("/approval/exceptions?scope=acme")).not.toContain("1 rules");
  });

  it("escapes what it shows", async () => {
    const s = await setup();
    const db = s.db;
    event(db, MAIL, "foreign-copy", ago(1), { actor: '<script>alert("x")</script>' });
    const page = await s.page("/approval/exceptions?scope=acme");
    expect(page).not.toContain('<script>alert("x")');
    expect(page).toContain("&lt;script&gt;");
    expect(page).toContain("mail:&lt;abc@example.org&gt;");
  });

  it("shows at most 100", async () => {
    const s = await setup();
    for (let i = 0; i < 105; i += 1) event(s.db, MAIL, "foreign-copy", new Date(NOW.getTime() - i * 1000));
    const page = await s.page("/approval/exceptions?scope=acme");
    expect([...page.matchAll(/data-source-event=/g)]).toHaveLength(100);
  });

  it("counts deleted without a later restore, and foreign copies and unresolved links of 30 days", async () => {
    const s = await setup();
    const base = s.counted();
    event(s.db, JAMIE, "deleted-upstream", ago(100));
    expect(s.counted()).toBe(base + 1);
    event(s.db, JAMIE, "restored-upstream", ago(99));
    expect(s.counted()).toBe(base);
    event(s.db, JAMIE, "deleted-upstream", ago(98));
    expect(s.counted()).toBe(base + 1);
    event(s.db, MAIL, "foreign-copy", ago(29));
    expect(s.counted()).toBe(base + 2);
    event(s.db, MAIL, "foreign-copy", ago(31));
    expect(s.counted()).toBe(base + 2);
    event(s.db, MAIL, "link-unresolved", ago(1), { ref: "rule/acme-0001" });
    expect(s.counted()).toBe(base + 3);
    event(s.db, MAIL, "link-unresolved", ago(31), { ref: "rule/acme-0001" });
    expect(s.counted()).toBe(base + 3);
  });

  it("the overview shows that count", async () => {
    const s = await setup();
    const before = s.counted();
    event(s.db, JAMIE, "deleted-upstream", ago(1));
    expect(await s.page("/approval")).toContain(`Exceptions: ${String(before + 1)}`);
  });
});

describe("the confirm button of a rule with a predecessor (§13.4)", () => {
  const person = (s: Setup): { grantId: string; identity: string; now: Date; lexical: ReturnType<typeof searchSettings>["lexical"]; structure: typeof DECIDE_STRUCTURE } => ({ grantId: "person:1", identity: ANNA, now: NOW, lexical: searchSettings(s.config).lexical, structure: DECIDE_STRUCTURE });

  async function replaced(s: Setup): Promise<{ old: string; next: string }> {
    const old = await s.propose();
    expect(decide(s.db, old, { decision: "confirm", version: 1 }, person(s)).ok).toBe(true);
    const next = await s.propose({ statement: "Ask for the delivery time and the colour code of black hooks.", supersedes: old });
    return { old, next };
  }

  it("X still valid: the button says it replaces X", async () => {
    const s = await setup();
    const { old, next } = await replaced(s);
    const page = await s.page(`/approval/rules/${next}`);
    expect(page).toContain(`Confirm and replace ${old}`);
    expect(page).toContain(`Replaces ${old}`);
  });

  it("X already replaced by this rule, the rule back in review: the button is the plain one, and the page says X stays", async () => {
    const s = await setup();
    const { old, next } = await replaced(s);
    expect(decide(s.db, next, { decision: "confirm", version: 1 }, person(s)).ok).toBe(true);
    // The real path: the source loses the quote, and the confirmed rule goes back to review (§13.1 step 1).
    const refreshed = storeAndRefresh(s.db, SourceRequest.parse(jamieRequest({ segments: [{ start_s: 0, speaker: "Anna", text: "Ganz andere Worte." }] })), {
      feeder: "service:0",
      now: NOW,
      search: searchSettings(s.config),
      approval: s.config.approval,
      release: undefined, agentEmails: new Set<string>(), log: jsonLogger(() => undefined, () => NOW),
    });
    expect(refreshed.ok).toBe(true);
    expect(s.db.prepare("SELECT status FROM rule_version WHERE rule_id = ? ORDER BY version DESC LIMIT 1").get(next)).toEqual({ status: "proposed" });
    const page = await s.page(`/approval/rules/${next}`);
    expect(page).not.toContain(`Confirm and replace ${old}`);
    expect(page).toContain("Confirm rule");
    expect(page).toContain(`Already replaced ${old}`);
    expect(page).toContain(`Confirming does not change ${old}`);
    expect(page).not.toContain(`href="#compare">Replaces`);
  });

  it("X replaced by another rule: no promise to replace it either", async () => {
    const s = await setup();
    const { old, next } = await replaced(s);
    const other = await s.propose({ statement: "Ask for the stock level before ordering black hooks.", supersedes: old });
    expect(decide(s.db, other, { decision: "confirm", version: 1 }, person(s)).ok).toBe(true);
    const page = await s.page(`/approval/rules/${next}`);
    expect(page).not.toContain(`Confirm and replace ${old}`);
    expect(page).toContain("Confirm without replacing");
    expect(page).toContain(`${old} is already replaced`);
    expect(page).not.toContain("Confirming replaces");
  });
});
