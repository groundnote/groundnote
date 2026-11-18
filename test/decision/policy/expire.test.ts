import Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RESTORE_PATH } from "../../../src/approval/expired.js";
import { csrfToken } from "../../../src/auth/csrf.js";
import { ApprovalConfig } from "../../../src/config/approval.js";
import type { Db } from "../../../src/db/connection.js";
import { dueToExpire, expireProposals } from "../../../src/decision/policy/expire.js";
import { listProposals, MAX_OPEN_PROPOSALS_PER_SOURCE, propose as fileProposal } from "../../../src/domain/proposals.js";
import { ProposalRequest } from "../../../src/domain/proposal-schemas.js";
import { quoteKey } from "../../../src/domain/quote-check.js";
import { SourceRequest } from "../../../src/domain/source-schemas.js";
import { storeSource } from "../../../src/domain/sources.js";
import { resolveOptions } from "../../../src/search/lexical/options.js";
import { mailRequest } from "../../domain/sources-fixtures.js";
import { DEFAULT_ENTITY_TYPES, GraphConfig } from "../../../src/graph/config.js";
import type { GraphWriteDeps } from "../../../src/graph/deps.js";
import { createEntity } from "../../../src/graph/entities.js";
import { accessApp, AUD, body, PUBLIC_URL, type AppFixture } from "../../http/fixture.js";
import { MAIL_QUOTE, postProposal, proposalBody, serviceBearer, storeSources } from "../../http/proposal-fixtures.js";
import { NOW, type Stores } from "../../support/db.js";
import { EntryProposalBody } from "../../../src/contracts/kinds.js";
import type { EntryProposal } from "../../../src/contracts/ports.js";
import { validFixture } from "../../fixtures/contracts/index.js";
import { closeAll, kindsPort, kindsScope } from "../../memory/kinds/fixture.js";
import { tombstone } from "../../support/redaction.js";
import { jsonLogger } from "../../../src/log.js";
import { startExpiryTimer } from "../../../src/main.js";
import { callTool, mcpClient, structured } from "../../e2e/stack.js";

/** P3, D393: proposals nobody touched for `approval.proposal_ttl_days` leave the queues; nothing is taken over. */

const ANNA = "anna@example.org";
const DAY_MS = 86_400_000;
const APPROVAL = ApprovalConfig.parse({ mode: "autonomous" });
const fixtures: AppFixture[] = [];
afterEach(() => {
  for (const f of fixtures.splice(0)) f.close();
});

const manual = (quote: string) => ({ kind: "manual", quote, link: null });
const neutral = (statement: string, topic: string, quote: string): Record<string, unknown> => ({
  statement,
  keywords: [topic],
  relations: [{ kind: "product", name: `Thema ${topic}`, ref: null }],
  source: manual(quote),
});

async function setup() {
  const f = await accessApp(["acme", "beta"], { config: { approval: { mode: "autonomous" }, limits: { requests_per_minute: 1000 } } });
  fixtures.push(f);
  storeSources(f);
  const { token } = serviceBearer(f);
  f.person(ANNA, ["acme"], ["read", "decide"]);
  const db: Db = f.stores.scopes.open("acme");
  const jwt = await f.sign({ email: ANNA }, { aud: AUD.approval });
  const csrf = csrfToken(String(f.env.GROUNDNOTE_SESSION_SECRET), ANNA);
  const propose = async (overrides: Record<string, unknown>, bearer = token): Promise<{ status: number; id: string; adoption: string }> => {
    const response = await postProposal(f, bearer, proposalBody(overrides));
    const created = (await body(response)) as { ref: string; adoption: string };
    return { status: response.status, id: created.ref.replace(/^rule\/(.+)@\d+$/, "$1"), adoption: created.adoption };
  };
  const changedAt = (id: string, d: Db = db): Date => new Date((d.prepare("SELECT changed_at FROM current_version WHERE rule_id = ?").pluck().get(id) as string));
  const after = (id: string, days: number, d: Db = db): Date => new Date(changedAt(id, d).getTime() + days * DAY_MS);
  const page = async (path: string): Promise<string> => {
    const response = await f.app.request(path, { headers: { "cf-access-jwt-assertion": jwt } });
    expect(response.status, path).toBe(200);
    return response.text();
  };
  const restore = async (rule: string, options: { csrf?: string | null; headers?: Record<string, string> } = {}): Promise<Response> => {
    const form = new URLSearchParams([["rule", rule]]);
    if (options.csrf !== null) form.append("csrf", options.csrf ?? csrf);
    return f.app.request(RESTORE_PATH, {
      method: "POST",
      headers: options.headers ?? { "cf-access-jwt-assertion": jwt, "content-type": "application/x-www-form-urlencoded", origin: PUBLIC_URL },
      body: form.toString(),
    });
  };
  const decide = async (id: string, decision: Record<string, unknown>): Promise<Response> =>
    f.app.request(`/v1/rules/${id}/decision`, {
      method: "POST",
      headers: { "cf-access-jwt-assertion": jwt, "content-type": "application/json", origin: PUBLIC_URL, csrf },
      body: JSON.stringify(decision),
    });
  const search = async (includeProposals: boolean): Promise<string> => {
    const response = await f.app.request("/v1/search", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ scopes: ["acme"], text: "paletten", include_proposals: includeProposals }),
    });
    expect(response.status).toBe(200);
    return response.text();
  };
  const expired = (id: string, d: Db = db): boolean => d.prepare("SELECT 1 FROM expired_proposal WHERE rule_id = ?").get(id) !== undefined;
  return { f, db, token, propose, after, page, restore, decide, search, expired };
}

const PALLETS = neutral("Pallets are counted every Monday morning.", "paletten", "Paletten zählen wir jeden Montag.");

async function commitments(s: Awaited<ReturnType<typeof setup>>) {
  const agent = s.f.person("agent@example.org", ["acme"], ["read", "propose"]);
  const graph = GraphConfig.parse({ entity_types: [...DEFAULT_ENTITY_TYPES] });
  const deps: GraphWriteDeps = { db: s.db, scope: "acme", allowedScopes: new Set(["acme"]), graph, zone: "Europe/Berlin", publicUrl: PUBLIC_URL, now: NOW, actor: { grantId: agent.id, channel: "mcp", canRead: true } };
  const debtor = `entity/${createEntity(deps, { type: "department", name: "Buchhaltung", parent_id: null }).entity.id}`;
  const dated = await s.propose({
    ...neutral("Accounting sends the price list by Friday.", "preisliste", "Die Buchhaltung schickt die Preisliste bis Freitag."),
    kind: "commitment",
    details: { debtor, creditor: null, due: "2026-11-20", due_basis: "stated" },
  });
  const undated = await s.propose({
    ...neutral("Accounting sends the price list some time.", "preisliste-offen", "Die Buchhaltung schickt irgendwann die Preisliste."),
    kind: "commitment",
    details: { debtor, creditor: null, due: "none", due_basis: "stated" },
  });
  return { dated, undated };
}

describe("expiry of untouched proposals (D393)", () => {
  it("expires a proposal untouched for proposal_ttl_days: gone from the exceptions page and open_proposals, still found with include_proposals", async () => {
    const s = await setup();
    const p = await s.propose(PALLETS);
    expect(p.adoption).toBe("review");
    expect(expireProposals(s.db, APPROVAL, s.after(p.id, 13))).toBe(0);
    expect(dueToExpire(s.db, APPROVAL, s.after(p.id, 14))).toBe(1);
    expect(expireProposals(s.db, APPROVAL, s.after(p.id, 14))).toBe(1);
    expect(s.expired(p.id)).toBe(true);
    expect(s.db.prepare("SELECT ttl_days FROM proposal_expiry WHERE rule_id = ?").pluck().get(p.id)).toBe(14);
    expect(s.db.prepare("SELECT count(*) FROM decision").pluck().get()).toBe(0);
    expect(s.db.prepare("SELECT status FROM current_version WHERE rule_id = ?").pluck().get(p.id)).toBe("proposed");
    expect(await s.page("/approval/exceptions?scope=acme")).not.toContain(p.id);
    expect(await s.page("/approval")).not.toContain(p.id);
    expect(listProposals(s.db, PUBLIC_URL).map((x) => x.ref)).not.toContain(`rule/${p.id}@1`);
    expect(await s.search(true)).toContain(p.id);
    expect(await s.search(false)).not.toContain(p.id);
    const rulePage = await s.page(`/approval/rules/${p.id}`);
    expect(rulePage).toContain("<strong>Expired ");
    expect(await s.page("/approval/expired?scope=acme")).toContain(`<input type="hidden" name="rule" value="${p.id}@1">`);
    expect(expireProposals(s.db, APPROVAL, s.after(p.id, 30))).toBe(0);
  });

  // The default view holds this proposal for a person (§17.2), so `open_items` never shows it; `open_proposals` does.
  it("MCP open_proposals lists an expired proposal no longer as waiting", async () => {
    const s = await setup();
    const p = await s.propose(PALLETS);
    const client = await mcpClient(s.f.app, { "cf-access-jwt-assertion": await s.f.sign({ email: ANNA }, { aud: AUD.mcp }) });
    const waiting = async (): Promise<string> => JSON.stringify((structured(await callTool(client, "open_proposals", { scope: "acme" })) as { proposals: unknown }).proposals);
    try {
      expect(JSON.stringify((structured(await callTool(client, "open_items", { scope: "acme" })) as { proposals: unknown }).proposals)).not.toContain(p.id);
      expect(await waiting()).toContain(p.id);
      expireProposals(s.db, APPROVAL, s.after(p.id, 14));
      expect(await waiting()).not.toContain(p.id);
      expect(await s.search(true)).toContain(p.id);
    } finally {
      await client.close();
    }
  });

  it("a new proposal of the same quote after expiry is created, not answered as duplicate, and raises no contra-duplicate", async () => {
    const opened: Stores[] = [];
    try {
      const db = kindsScope(opened);
      const port = kindsPort({ db, judge: { judge: () => Promise.reject(new Error("no judge without support")) }, supportOn: false });
      const proposal: EntryProposal = {
        scope: "acme",
        body: validFixture("proposals", "rule", EntryProposalBody),
        source: { id: "manual:expiry-1", version: null, quote: "Die Paletten zählen wir jeden Montag im Lager.", timestamp_s: null, link: null },
        origin: { by: "agent", grant: "grant-1", can_read: true },
        corroborates: [],
        answers: [],
        motivated_by: [],
        fulfils: [],
      };
      const first = await port.propose(proposal);
      expect(first).toMatchObject({ outcome: "created", status: "proposed" });
      if (first.outcome !== "created") throw new Error("expected created");
      expect(await port.propose(proposal)).toEqual({ outcome: "duplicate", ref: first.ref });
      expect(expireProposals(db, APPROVAL, new Date(NOW.getTime() + 15 * DAY_MS))).toBe(1);
      const fresh = await port.propose(proposal);
      expect(fresh).toMatchObject({ outcome: "created", status: "proposed" });
      if (fresh.outcome !== "created") throw new Error("expected created");
      expect(fresh.ref).not.toBe(first.ref);
      const freshId = fresh.ref.replace(/^rule\/(.+)@\d+$/, "$1");
      const exceptions = JSON.parse(db.prepare("SELECT exceptions FROM classification WHERE rule_id = ?").pluck().get(freshId) as string) as string[];
      expect(exceptions).not.toContain("contradiction");
      expect(db.prepare("SELECT rule_id FROM proposal_key").pluck().all()).toEqual([freshId]);
      expect(await port.propose(proposal)).toEqual({ outcome: "duplicate", ref: fresh.ref });
    } finally {
      closeAll(opened);
    }
  });

  it("lets past the source limit only the new proposal that takes over an expired key: at most one more per quote and run of the ttl", async () => {
    const opened: Stores[] = [];
    try {
      const db = kindsScope(opened);
      const mail = "mail:<limit-expiry@example.org>";
      const stored = storeSource(db, SourceRequest.parse(mailRequest({ source: { ...(mailRequest().source as object), id: mail }, attachments: [] })), { feeder: "service:0", now: NOW });
      if (!stored.ok) throw new Error(stored.conflict);
      const search = { zone: "Europe/Berlin", lexical: resolveOptions(undefined) } as never;
      for (let n = 0; n < MAX_OPEN_PROPOSALS_PER_SOURCE - 1; n++) {
        const request = ProposalRequest.parse(proposalBody({ statement: `Fall ${String(n)}: erst die Lieferzeit abfragen.`, source: { kind: "mail", id: mail, quote: MAIL_QUOTE, link: null } })) as ProposalRequest;
        const filed = fileProposal(db, request, { channel: "api", grantId: "service:9", rights: ["propose"], now: NOW, publicUrl: PUBLIC_URL, search });
        if (!filed.ok) throw new Error(`refused: ${filed.refusal}`);
      }
      const port = kindsPort({ db, judge: { judge: () => Promise.reject(new Error("no judge without support")) }, supportOn: false });
      const proposal = (quote = MAIL_QUOTE): EntryProposal => ({
        scope: "acme",
        body: validFixture("proposals", "rule", EntryProposalBody),
        source: { id: mail, version: null, quote, timestamp_s: null, link: null },
        origin: { by: "agent", grant: "grant-1", can_read: true },
        corroborates: [],
        answers: [],
        motivated_by: [],
        fulfils: [],
      });
      const rules = (): number => db.prepare("SELECT count(*) FROM rule").pluck().get() as number;
      const expireAll = (): void => {
        for (const id of db.prepare("SELECT rule_id FROM open_proposal").pluck().all() as string[]) {
          db.prepare("INSERT INTO proposal_expiry (rule_id, version, expired_at, ttl_days) VALUES (?, 1, ?, 14)").run(id, NOW.toISOString());
        }
      };
      const first = await port.propose(proposal());
      expect(first).toMatchObject({ outcome: "created" });
      expect(await port.propose(proposal("immer erst die Lieferzeit abfragen"))).toMatchObject({ outcome: "refused", code: "source-rule-limit" });
      expireAll();
      expect(await port.propose(proposal("immer erst die Lieferzeit abfragen"))).toMatchObject({ outcome: "refused", code: "source-rule-limit" });
      const again = await port.propose(proposal());
      expect(again).toMatchObject({ outcome: "created" });
      if (again.outcome !== "created") throw new Error("expected created");
      expect(await port.propose(proposal())).toEqual({ outcome: "duplicate", ref: again.ref });
      expect(rules()).toBe(MAX_OPEN_PROPOSALS_PER_SOURCE + 1);
      expireAll();
      expect(await port.propose(proposal())).toMatchObject({ outcome: "created" });
      expect(await port.propose(proposal())).toMatchObject({ outcome: "duplicate" });
      expect(rules()).toBe(MAX_OPEN_PROPOSALS_PER_SOURCE + 2);
    } finally {
      closeAll(opened);
    }
  });

  it("refuses to restore an expired proposal whose quote was proposed again, as a form and as JSON", async () => {
    const s = await setup();
    const old = await s.propose(PALLETS);
    expireProposals(s.db, APPROVAL, s.after(old.id, 14));
    const fresh = await s.propose({ ...PALLETS, statement: "Pallets are counted on Monday mornings." });
    const row = s.db.prepare("SELECT source_id, quote, kind FROM rule_version WHERE rule_id = ?").get(old.id) as { source_id: string; quote: string; kind: string };
    s.db.prepare("INSERT INTO proposal_key (source_id, quote_sha256, kind, rule_id) VALUES (?, ?, ?, ?)").run(row.source_id, quoteKey(row.quote), row.kind, fresh.id);
    const form = await s.restore(`${old.id}@1`);
    expect(form.status).toBe(409);
    const page = await form.text();
    expect(page).toContain("Proposed again");
    expect(page).toContain(`<a href="/approval/rules/${fresh.id}">Open the new proposal</a>`);
    const jwt = await s.f.sign({ email: ANNA }, { aud: AUD.approval });
    const json = await s.f.app.request(RESTORE_PATH, {
      method: "POST",
      headers: { "cf-access-jwt-assertion": jwt, "content-type": "application/json", origin: PUBLIC_URL, csrf: csrfToken(String(s.f.env.GROUNDNOTE_SESSION_SECRET), ANNA) },
      body: JSON.stringify({ rule: `${old.id}@1` }),
    });
    expect(json.status).toBe(409);
    // The approval channel answers every refusal as a page, a JSON body too.
    const answer = await json.text();
    expect(answer).toContain("Error 409: proposed-again");
    expect(answer).toContain(`<a href="/approval/rules/${fresh.id}">Open the new proposal</a>`);
    expect(s.expired(old.id)).toBe(true);
    expect(s.db.prepare("SELECT count(*) FROM proposal_restore").pluck().get()).toBe(0);
  });

  it("a replaced proposal stays on the expired page with a link to its successor, and neither a decision nor a restore reaches it", async () => {
    const s = await setup();
    const old = await s.propose(PALLETS);
    expireProposals(s.db, APPROVAL, s.after(old.id, 14));
    const fresh = await s.propose({ ...PALLETS, statement: "Pallets are counted on Monday mornings." });
    const row = s.db.prepare("SELECT source_id, quote, kind FROM rule_version WHERE rule_id = ?").get(old.id) as { source_id: string; quote: string; kind: string };
    // What the port writes when the new filing takes the key over (test/decision/policy/replaced.test.ts).
    s.db.prepare("INSERT INTO proposal_key (source_id, quote_sha256, kind, rule_id) VALUES (?, ?, ?, ?)").run(row.source_id, quoteKey(row.quote), row.kind, fresh.id);
    s.db.prepare("INSERT INTO proposal_replaced (rule_id, version, by_rule_id, cause, replaced_at) VALUES (?, 1, ?, 'expired', ?)").run(old.id, fresh.id, NOW.toISOString());
    const page = await s.page("/approval/expired?scope=acme");
    expect(page).toContain(`Proposed again as <a href="/approval/rules/${fresh.id}">${fresh.id}</a>`);
    expect(page).not.toContain(`value="${old.id}@1"`);
    for (const decision of [{ decision: "confirm", version: 1 }, { decision: "reject", version: 1, reason: "doppelt" }]) {
      const response = await s.decide(old.id, decision);
      expect(response.status, decision.decision).toBe(409);
      expect(await response.json()).toMatchObject({ error: "proposed-again", current: `rule/${fresh.id}@1` });
    }
    expect(s.db.prepare("SELECT max(version) FROM rule_version WHERE rule_id = ?").pluck().get(old.id)).toBe(1);
    expect((await s.restore(`${old.id}@1`)).status).toBe(409);
    expect(s.expired(old.id)).toBe(true);
    expect(s.db.prepare("SELECT count(*) FROM decision WHERE rule_id = ?").pluck().get(old.id)).toBe(0);
  });

  it("a proposal a newer source version retired without successor answers 409 source-version-replaced and shows why (D410)", async () => {
    const s = await setup();
    const old = await s.propose(PALLETS);
    // The surface files from a manual source, which has no source check; the row stands in for the extractor's (D410).
    s.db.prepare("INSERT INTO rule_source_check (rule_id, rule_version, source_id, source_version, outcome, at) SELECT rule_id, 1, source_id, 1, 'proposed', ? FROM current_version WHERE rule_id = ?").run(NOW.toISOString(), old.id);
    const newer = 2;
    s.db.prepare("INSERT INTO proposal_replaced (rule_id, version, by_rule_id, cause, source_version, replaced_at) VALUES (?, 1, NULL, 'source-version', ?, ?)").run(old.id, newer, NOW.toISOString());
    for (const decision of [{ decision: "confirm", version: 1 }, { decision: "reject", version: 1, reason: "veraltet" }]) {
      const response = await s.decide(old.id, decision);
      expect(response.status, decision.decision).toBe(409);
      expect(await response.json()).toMatchObject({ error: "source-version-replaced" });
    }
    const page = await s.page(`/approval/rules/${old.id}`);
    expect(page).toContain(`Version ${String(newer)} of its source replaced the version it was proposed from.`);
    expect(page).toContain("there is nothing left to decide");
    expect(s.db.prepare("SELECT count(*) FROM decision WHERE rule_id = ?").pluck().get(old.id)).toBe(0);
  });

  it("an expired proposal a newer source version then retired shows no expiry notice and answers a restore with 409 source-version-replaced (D410)", async () => {
    const s = await setup();
    const old = await s.propose(PALLETS);
    expireProposals(s.db, APPROVAL, s.after(old.id, 14));
    s.db.prepare("INSERT INTO rule_source_check (rule_id, rule_version, source_id, source_version, outcome, at) SELECT rule_id, 1, source_id, 1, 'proposed', ? FROM current_version WHERE rule_id = ?").run(NOW.toISOString(), old.id);
    s.db.prepare("INSERT INTO proposal_replaced (rule_id, version, by_rule_id, cause, source_version, replaced_at) VALUES (?, 1, NULL, 'source-version', 2, ?)").run(old.id, NOW.toISOString());
    const page = await s.page(`/approval/rules/${old.id}`);
    expect(page).toContain("Version 2 of its source replaced the version it was proposed from.");
    // An expiry notice would offer the restore that nothing is left for.
    expect(page).not.toContain("Nobody decided it in time");
    const response = await s.restore(`${old.id}@1`);
    expect(response.status).toBe(409);
    expect(await response.text()).toContain("source-version-replaced");
    expect(s.db.prepare("SELECT count(*) FROM proposal_restore").pluck().get()).toBe(0);
  });

  it("never expires a commitment with a due date, a waiting proposal or a redacted one", async () => {
    const s = await setup();
    const { dated } = await commitments(s);
    const waiting = await s.propose(neutral("Crates are stacked four high at most.", "kisten", "Kisten stapeln wir höchstens vier hoch."));
    s.db.prepare("INSERT INTO proposal_wait (rule_id, can_read, since) VALUES (?, 1, ?)").run(waiting.id, NOW.toISOString());
    const redacted = await s.propose(neutral("Forklifts are charged overnight.", "stapler", "Die Stapler laden wir nachts."));
    tombstone(s.db, `rule/${redacted.id}`);
    expireProposals(s.db, APPROVAL, s.after(dated.id, 400));
    for (const id of [dated.id, waiting.id, redacted.id]) expect(s.expired(id), id).toBe(false);
  });

  it("never expires a contradiction", async () => {
    const s = await setup();
    const adopted = await s.propose({});
    expect(adopted.adoption).toBe("auto");
    const contra = await s.propose({ statement: "Ask for the delivery time of the black hooks twice before ordering.", supersedes: adopted.id });
    expect(contra.adoption).toBe("review");
    expect(expireProposals(s.db, APPROVAL, s.after(contra.id, 400))).toBe(0);
    expect(s.expired(contra.id)).toBe(false);
  });

  it("never expires a proposal with supersedes, even when its classification lacks the contradiction", async () => {
    const s = await setup();
    const adopted = await s.propose({});
    const contra = await s.propose({ statement: "Ask for the delivery time of the black hooks twice before ordering.", supersedes: adopted.id });
    s.db.exec("DROP TRIGGER classification_no_update");
    s.db.prepare(`UPDATE classification SET exceptions = '["classifier-error"]' WHERE rule_id = ?`).run(contra.id);
    expect(expireProposals(s.db, APPROVAL, s.after(contra.id, 400))).toBe(0);
    expect(s.expired(contra.id)).toBe(false);
  });

  it("never expires a proposal without a classification of its version", async () => {
    const s = await setup();
    const p = await s.propose(PALLETS);
    s.db.exec("DROP TRIGGER classification_no_delete");
    s.db.prepare("DELETE FROM classification WHERE rule_id = ?").run(p.id);
    expect(dueToExpire(s.db, APPROVAL, s.after(p.id, 400))).toBe(0);
    expect(expireProposals(s.db, APPROVAL, s.after(p.id, 400))).toBe(0);
    expect(s.expired(p.id)).toBe(false);
  });

  it("the first tick runs one hour after start, so doctor names beforehand what it lets expire", async () => {
    const s = await setup();
    const p = await s.propose(PALLETS);
    const now = s.after(p.id, 20);
    expect(dueToExpire(s.db, APPROVAL, now)).toBe(1);
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      const timer = startExpiryTimer(s.f.stores.scopes, ["acme"], APPROVAL, () => now, jsonLogger(() => undefined));
      expect(s.expired(p.id)).toBe(false);
      expect(dueToExpire(s.db, APPROVAL, now)).toBe(1);
      vi.advanceTimersByTime(3_600_000 - 1);
      expect(s.expired(p.id)).toBe(false);
      vi.advanceTimersByTime(1);
      expect(s.expired(p.id)).toBe(true);
      clearInterval(timer);
    } finally {
      vi.useRealTimers();
    }
  });

  it("the tick logs a failing scope and goes on with the others, on every interval", async () => {
    const s = await setup();
    const p = await s.propose(PALLETS);
    const broken = new Database(":memory:");
    broken.close();
    const scopes = s.f.stores.scopes;
    const open = scopes.open.bind(scopes);
    vi.spyOn(scopes, "open").mockImplementation((scope: string) => (scope === "beta" ? broken : open(scope)));
    const lines: string[] = [];
    const failures = (): unknown[] =>
      lines.map((line) => JSON.parse(line) as { event: string }).filter((line) => line.event === "expiry-tick-failed");
    let now = s.after(p.id, 1);
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      const timer = startExpiryTimer(scopes, ["beta", "acme"], APPROVAL, () => now, jsonLogger((line) => lines.push(line)));
      expect(failures()).toEqual([]);
      expect(() => vi.advanceTimersByTime(3_600_000)).not.toThrow();
      expect(failures()).toEqual([expect.objectContaining({ level: "error", scope: "beta", name: "TypeError" })]);
      expect(s.expired(p.id)).toBe(false);
      now = s.after(p.id, 14);
      expect(() => vi.advanceTimersByTime(3_600_000)).not.toThrow();
      expect(failures()).toHaveLength(2);
      expect(s.expired(p.id)).toBe(true);
      clearInterval(timer);
    } finally {
      vi.useRealTimers();
    }
  });

  it("lists an expired commitment without a due date apart on the expired page", async () => {
    const s = await setup();
    const { undated } = await commitments(s);
    const p = await s.propose(PALLETS);
    expireProposals(s.db, APPROVAL, s.after(p.id, 15));
    expect([s.expired(undated.id), s.expired(p.id)]).toEqual([true, true]);
    const page = await s.page("/approval/expired?scope=acme");
    const apart = page.slice(page.indexOf('id="expired-commitments"'), page.indexOf('id="expired-others"'));
    expect(apart).toContain(undated.id);
    expect(apart).not.toContain(`>${p.id}<`);
    expect(page.slice(page.indexOf('id="expired-others"'))).toContain(p.id);
  });

  it("does nothing without an approval block or with proposal_ttl_days null", async () => {
    const s = await setup();
    const p = await s.propose(PALLETS);
    const later = s.after(p.id, 400);
    expect(expireProposals(s.db, undefined, later)).toBe(0);
    expect(expireProposals(s.db, ApprovalConfig.parse({ mode: "autonomous", proposal_ttl_days: null }), later)).toBe(0);
    expect(dueToExpire(s.db, undefined, later)).toBeNull();
    expect(s.expired(p.id)).toBe(false);
  });

  it("a person can still confirm an expired proposal", async () => {
    const s = await setup();
    const p = await s.propose(PALLETS);
    expireProposals(s.db, APPROVAL, s.after(p.id, 15));
    const response = await s.decide(p.id, { decision: "confirm", version: 1 });
    expect(response.status).toBe(200);
    expect(s.db.prepare("SELECT status FROM current_version WHERE rule_id = ?").pluck().get(p.id)).toBe("confirmed");
    expect(s.expired(p.id)).toBe(false);
  });

  it("restores an expired proposal to the queue, append-only, and the clock starts again", async () => {
    const s = await setup();
    const p = await s.propose(PALLETS);
    expireProposals(s.db, APPROVAL, s.after(p.id, 15));
    const response = await s.restore(`${p.id}@1`);
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe("/approval/expired?scope=acme&done=restore");
    expect(s.expired(p.id)).toBe(false);
    expect(s.db.prepare("SELECT count(*) FROM proposal_expiry").pluck().get()).toBe(1);
    expect(s.db.prepare("SELECT restored_by_identity FROM proposal_restore").pluck().all()).toEqual([ANNA]);
    expect(await s.page("/approval")).toContain(p.id);
    expect(() => s.db.prepare("DELETE FROM proposal_restore").run()).toThrow(/append-only/);
    expect(() => s.db.prepare("UPDATE proposal_expiry SET ttl_days = 2").run()).toThrow(/append-only/);
    const restoredAt = new Date(s.db.prepare("SELECT restored_at FROM proposal_restore").pluck().get() as string);
    expect(expireProposals(s.db, APPROVAL, new Date(restoredAt.getTime() + 13 * DAY_MS))).toBe(0);
    expect(expireProposals(s.db, APPROVAL, new Date(restoredAt.getTime() + 14 * DAY_MS))).toBe(1);
    expect(s.db.prepare("SELECT count(*) FROM proposal_expiry").pluck().get()).toBe(2);
    expect((await s.restore(`${p.id}@1`)).status).toBe(303);
    expect((await s.restore(`${p.id}@1`)).status).toBe(409);
  });

  it("the restore route refuses without CSRF, for an agent token and across scopes", async () => {
    const s = await setup();
    const p = await s.propose(PALLETS);
    expireProposals(s.db, APPROVAL, s.after(p.id, 15));
    expect((await s.restore(`${p.id}@1`, { csrf: null })).status).toBe(403);
    expect((await s.restore(`${p.id}@1`, { csrf: "forged" })).status).toBe(403);
    const agent = await s.restore(`${p.id}@1`, { headers: { authorization: `Bearer ${s.token}`, "content-type": "application/x-www-form-urlencoded", origin: PUBLIC_URL } });
    expect([401, 403]).toContain(agent.status);
    expect(s.expired(p.id)).toBe(true);

    const beta = s.f.stores.scopes.open("beta");
    const other = await s.propose({ ...PALLETS, scope: "beta" }, serviceBearer(s.f, ["beta"]).token);
    expireProposals(beta, APPROVAL, s.after(other.id, 15, beta));
    expect(s.expired(other.id, beta)).toBe(true);
    expect((await s.restore(`${other.id}@1`)).status).toBe(403);
    expect(s.expired(other.id, beta)).toBe(true);
    expect((await s.restore("acme-0001")).status).toBe(400);
  });
});
