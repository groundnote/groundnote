import { readFileSync } from "node:fs";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { afterEach, describe, expect, it } from "vitest";
import { ApprovalConfig } from "../../src/config/approval.js";
import { parseConfig } from "../../src/config/file.js";
import { EntryProposalBody } from "../../src/contracts/kinds.js";
import type { EntryProposal, ProposalResult, QualityGatePort } from "../../src/contracts/ports.js";
import type { Db } from "../../src/db/connection.js";
import { decide } from "../../src/decision/decide.js";
import { SAME_HEADS } from "../../src/decision/policy/duplicate-original.js";
import { intake, type IntakeContext } from "../../src/decision/policy/intake.js";
import { storeAndRefresh } from "../../src/decision/policy/source-refresh.js";
import { attestStandingDiscard, revokeStandingDiscard, standingCallDiscarder, type StandingDiscardContext } from "../../src/decision/standing-discard.js";
import { intakeForSurface } from "../../src/domain/kinds/proposal-port.js";
import { statementKey } from "../../src/domain/kinds/same-statement.js";
import { ProposalRequest } from "../../src/domain/proposal-schemas.js";
import { ProposalCreated } from "../../src/domain/proposals.js";
import { searchSettings } from "../../src/domain/rules.js";
import { SourceRequest } from "../../src/domain/source-schemas.js";
import { storeSource } from "../../src/domain/sources.js";
import { jsonLogger } from "../../src/log.js";
import { DEFAULT_OPTIONS } from "../../src/search/lexical/options.js";
import type { PolicyPerson } from "../../src/trust/discard.js";
import { mailRequest } from "../domain/sources-fixtures.js";
import { callTool, mcpClient, structured } from "../e2e/stack.js";
import { accessApp, AUD, type AppFixture } from "../http/fixture.js";
import { proposalBody, storeSources } from "../http/proposal-fixtures.js";
import { validFixture } from "../fixtures/contracts/index.js";
import { closeAll, kindsPort, kindsScope } from "../memory/kinds/fixture.js";
import { closeStores, NOW, openStores, tempDir, type Stores } from "../support/db.js";
import { validConfig } from "../support/config.js";
import { approval, closeRefreshers, jamieSource, meeting, proposal, refresher } from "./policy/refresh-fixture.js";

// The standing discard policy at intake, after the judge (`settle`) and in the source refresh (docs/approval-modes.md
// §17.8 point 4, D480, S4). Mail, statements and names are invented.

const SETTINGS = searchSettings(parseConfig(validConfig()));
const MAIL = "mail:<abc@example.org>";
const TRUSTED = "mx.example.org; dmarc=pass header.from=example.org";
const LINE = "Bei den schwarzen Haken bitte immer erst die Lieferzeit abfragen.";
const OTHER = "Die Lieferzeit der schwarzen Haken steht im Katalog.";
const STATEMENT = "Vor Bestellungen schwarzer Haken die Lieferzeit abfragen.";
const MANUAL_INPUT = { mode: "manual", internal_senders: ["example.org"], authserv_ids: ["mx.example.org"] };
const MANUAL = ApprovalConfig.parse(MANUAL_INPUT);
const OTHER_MAIL = "mail:<def@example.org>";
const ANNA: PolicyPerson = { grantId: "person:1", identity: "anna@example.org", agentEmails: new Set(), via: "cli" };

const opened: Stores[] = [];
const apps: AppFixture[] = [];
const clients: Client[] = [];
afterEach(async () => {
  for (const c of clients.splice(0)) await c.close();
  for (const f of apps.splice(0)) f.close();
  for (const s of opened.splice(0)) closeStores(s);
  closeAll(opened);
  closeRefreshers();
});

const writer = (extra: Partial<StandingDiscardContext> = {}): StandingDiscardContext => ({ lexical: DEFAULT_OPTIONS, approval: MANUAL, attesterActive: () => true, ...extra });

function mailScope(db: Db): Db {
  const mail = mailRequest({ scope: "acme", text: `${LINE} ${OTHER}`, attachments: [] });
  const stored = storeSource(db, SourceRequest.parse({ ...mail, source: { ...(mail.source as object), auth: { from: "einkauf@example.org", authentication_results: [TRUSTED] } } }), { feeder: "service:1", now: NOW });
  if (!stored.ok) throw new Error(stored.conflict);
  return db;
}

function scope(): Db {
  const stores = openStores(tempDir());
  opened.push(stores);
  stores.scopes.create("acme");
  return mailScope(stores.scopes.open("acme"));
}

function context(logs: string[], extra: Partial<IntakeContext> = {}): IntakeContext {
  return {
    channel: "mcp",
    grantId: "service:1",
    rights: ["read", "propose"],
    now: NOW,
    publicUrl: "https://groundnote.example.org",
    search: SETTINGS,
    approval: MANUAL,
    feeders: [],
    release: undefined,
    agentEmails: new Set<string>(),
    log: jsonLogger((line) => logs.push(line), () => NOW),
    ...extra,
  };
}

const request = (quote = LINE, mail = MAIL): ProposalRequest =>
  ProposalRequest.parse({
    scope: "acme",
    kind: "rule",
    statement: STATEMENT,
    source: { kind: "mail", id: mail, quote, link: null },
    said_at: "2026-03-12T09:00:00Z",
    speaker: null,
    relations: [],
    keywords: [],
    valid_from: "2026-03-12",
    supersedes: null,
  }) as ProposalRequest;

const idOf = (ref: string): string => ref.replace(/^rule\/(.+)@\d+$/, "$1");
const status = (db: Db, id: string): string => db.prepare("SELECT status FROM current_version WHERE rule_id = ?").pluck().get(id) as string;
const count = (db: Db, table: string): number => db.prepare(`SELECT count(*) FROM ${table}`).pluck().get() as number;

function file(db: Db, extra: Partial<IntakeContext> = {}, logs: string[] = []): ProposalCreated {
  const result = intake(db, request(), context(logs, extra));
  if (!result.ok) throw new Error(result.refusal);
  return result.created;
}

/** A confirmed rule saying `STATEMENT`, and a person's standing policy for duplicates. */
function confirmedAndAttested(db: Db): { original: string; policy: number } {
  const original = idOf(file(db).ref);
  const confirmed = decide(db, original, { decision: "confirm", version: 1 }, { grantId: "person:1", identity: "anna@example.org", now: NOW, lexical: DEFAULT_OPTIONS, structure: { approval: MANUAL, scope: "acme", zone: "Europe/Berlin", log: jsonLogger(() => undefined, () => NOW) } });
  expect(confirmed.ok).toBe(true);
  const attested = attestStandingDiscard(db, "acme", ANNA, { scope: "acme", hits: ["duplicate"] }, { now: NOW, decides: () => true });
  if (!attested.ok) throw new Error(attested.error.code);
  return { original, policy: attested.policy.id };
}

describe("standing discard policy at intake (D480, S4)", () => {
  it("discards a duplicate of a confirmed rule at intake: rejected as the attesting person, journal via intake", () => {
    const db = scope();
    const { original, policy } = confirmedAndAttested(db);
    const created = file(db, { discard: standingCallDiscarder(writer()) });
    const copy = idOf(created.ref);
    expect(created).toMatchObject({ ref: `rule/${copy}@2`, status: "rejected", adoption: "discarded", valid: false, reasons: [] });
    expect(status(db, copy)).toBe("rejected");
    expect(db.prepare("SELECT decided_by, reason FROM decision WHERE rule_id = ?").get(copy)).toEqual({ decided_by: "person:1", reason: `discard-policy:standing-${String(policy)}:duplicate` });
    expect(db.prepare("SELECT hit, original_rule_id, via FROM standing_discard_rejection").all()).toEqual([{ hit: "duplicate", original_rule_id: original, via: "intake" }]);
  });

  it("changes nothing without an active policy: the same answer, log and rows as without the writer", () => {
    // Every table of the scope file, `source_reading`, `decision` and the journal included, so a read the writer caches counts
    // too; `schema_applied` alone holds the wall clock of the migrations.
    const rows = (db: Db): Record<string, unknown[]> => {
      const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name <> 'schema_applied' ORDER BY name").pluck().all() as string[];
      return Object.fromEntries(tables.map((table) => [table, db.prepare(`SELECT * FROM "${table}"`).all()]));
    };
    const run = (withWriter: boolean, confirmed: boolean): { created: ProposalCreated; logs: string[]; rows: Record<string, unknown[]> } => {
      const db = scope();
      const original = idOf(file(db).ref);
      if (confirmed) confirm(db, original);
      const logs: string[] = [];
      const created = file(db, withWriter ? { discard: standingCallDiscarder(writer()) } : {}, logs);
      return { created, logs, rows: rows(db) };
    };
    // A confirmed original needs no classification, an open one would (`source_reading`).
    for (const confirmed of [true, false]) {
      const written = run(true, confirmed);
      expect(written.created, `confirmed: ${String(confirmed)}`).toMatchObject({ status: "proposed", adoption: "review" });
      expect(written.created.reasons).toContain("contradiction");
      expect(written, `confirmed: ${String(confirmed)}`).toEqual(run(false, confirmed));
    }
  });

  it("leaves a grant's proposal without `read` held: `rejected` would tell it that a statement saying the same stands (AM14 (d))", () => {
    const db = scope();
    confirmedAndAttested(db);
    const logs: string[] = [];
    const held = file(db, { rights: ["propose"], discard: standingCallDiscarder(writer()) }, logs);
    expect(held).toMatchObject({ status: "proposed", adoption: "review" });
    expect(status(db, idOf(held.ref))).toBe("proposed");
    expect(count(db, "standing_discard_rejection")).toBe(0);
    expect(logs.filter((line) => line.includes("standing-discard-held"))).toEqual([]);
  });

  it("a revoked policy discards nothing", () => {
    const db = scope();
    const { policy } = confirmedAndAttested(db);
    expect(revokeStandingDiscard(db, ANNA, policy, NOW).ok).toBe(true);
    const logs: string[] = [];
    expect(file(db, { discard: standingCallDiscarder(writer()) }, logs)).toMatchObject({ status: "proposed", adoption: "review" });
    expect(count(db, "standing_discard_rejection")).toBe(0);
    // Not even tried: a refusal of the database (`policy-revoked`) would hold it too, but visibly.
    expect(logs.filter((line) => line.includes("standing-discard-held"))).toEqual([]);
  });

  it("holds visibly at the shared daily limit: the proposal stays stored and held, one warning once it commits", () => {
    const db = scope();
    confirmedAndAttested(db);
    const logs: string[] = [];
    const discard = standingCallDiscarder(writer({ dailyLimit: 1 }));
    expect(file(db, { discard }, logs).status).toBe("rejected");
    const held = file(db, { discard }, logs);
    expect(held).toMatchObject({ status: "proposed", adoption: "review" });
    expect(status(db, idOf(held.ref))).toBe("proposed");
    expect(logs.filter((line) => line.includes("standing-discard-held") && line.includes("daily-limit"))).toHaveLength(1);
  });

  it("a trigger's refusal keeps the proposal stored and held, and the intake answers as before", () => {
    const db = scope();
    confirmedAndAttested(db);
    db.exec("CREATE TRIGGER test_refuse BEFORE INSERT ON standing_discard_rejection BEGIN SELECT RAISE(ABORT, 'original-gone'); END");
    const decisions = count(db, "decision");
    const logs: string[] = [];
    const held = file(db, { discard: standingCallDiscarder(writer()) }, logs);
    expect(held).toMatchObject({ status: "proposed", adoption: "review" });
    expect(status(db, idOf(held.ref))).toBe("proposed");
    expect(count(db, "decision")).toBe(decisions);
    expect(logs.filter((line) => line.includes("standing-discard-held") && line.includes("refused"))).toHaveLength(1);
  });

  it("the answer of the agent surfaces (MCP propose_rule, POST /v1/proposals) is `rejected` with the rejected version's ref", () => {
    const db = scope();
    confirmedAndAttested(db);
    const result = intakeForSurface(db, request(OTHER), context([], { discard: standingCallDiscarder(writer()) }), true);
    if (!result.ok) throw new Error(result.refusal);
    const created = ProposalCreated.parse(result.created);
    expect(created).toMatchObject({ status: "rejected", adoption: "discarded" });
    expect(result.refs).toEqual([`rule/${idOf(created.ref)}@1`, created.ref]);
  });

  it("MCP propose_rule answers `rejected` with `adoption: discarded` through the memory runtime's writer", async () => {
    const f = await accessApp(["acme"], { discard: standingCallDiscarder(writer()) });
    apps.push(f);
    storeSources(f, "acme", f.person("anna@example.org", ["acme"], ["read", "propose"]).id);
    const mcp = await mcpClient(f.app, { "cf-access-jwt-assertion": await f.sign({ email: "anna@example.org" }, { aud: AUD.mcp, expiresInS: 86_400 }) });
    clients.push(mcp);
    // No relation, no keyword: a shared pair of both is `contra-overlap`, a conflict the policy never discards (§17.8).
    const body = proposalBody({ relations: [], keywords: [] });
    const first = structured(await callTool(mcp, "propose_rule", body));
    expect(first).toMatchObject({ status: "proposed", adoption: "review" });
    const db = f.stores.scopes.open("acme");
    confirm(db, idOf(String(first.ref)));
    expect(attestStandingDiscard(db, "acme", ANNA, { scope: "acme", hits: ["duplicate"] }, { now: NOW, decides: () => true }).ok).toBe(true);
    const again = structured(await callTool(mcp, "propose_rule", body));
    expect(again).toMatchObject({ status: "rejected", adoption: "discarded", valid: false });
    expect(db.prepare("SELECT via FROM standing_discard_rejection").pluck().all()).toEqual(["intake"]);
  });

  it("the contract (approval-modes.md §6, §9) names the answer's values and the verbatim propose_rule description of the code", async () => {
    const f = await accessApp(["acme"], { discard: standingCallDiscarder(writer()) });
    apps.push(f);
    f.person("anna@example.org", ["acme"], ["read", "propose"]);
    const mcp = await mcpClient(f.app, { "cf-access-jwt-assertion": await f.sign({ email: "anna@example.org" }, { aud: AUD.mcp, expiresInS: 86_400 }) });
    clients.push(mcp);
    const { tools } = await mcp.listTools();
    const description = tools.find((tool) => tool.name === "propose_rule")?.description;
    expect(description).toBeDefined();
    const doc = readFileSync(new URL("../../docs/approval-modes.md", import.meta.url), "utf8").replace(/\s+/g, " ");
    expect(doc).toContain(`"${String(description).replace(/\s+/g, " ")}"`);
    const listed = (values: readonly string[]): string => JSON.stringify(values).replace(/,/g, ", ");
    expect(doc).toContain(`status: z.enum(${listed(ProposalCreated.shape.status.options)})`);
    expect(doc).toContain(`adoption: z.enum(${listed(ProposalCreated.shape.adoption.options)})`);
  });
});

/** An agent's proposal of `STATEMENT` under `quote` from the mail, through the port. */
function entry(quote: string, canRead = true): EntryProposal {
  const body = validFixture("proposals", "rule", EntryProposalBody);
  return {
    scope: "acme",
    body: EntryProposalBody.parse({ ...body, statement: STATEMENT, relations: [], details: null }),
    source: { id: MAIL, version: 1, quote, timestamp_s: null, link: null },
    origin: { by: "agent", grant: "service:1", can_read: canRead },
    corroborates: [],
    answers: [],
    motivated_by: [],
    fulfils: [],
  };
}

describe("standing discard policy after the judge and in the extraction delivery (D480, S4)", () => {
  const AUTO = ApprovalConfig.parse({ mode: "autonomous", internal_senders: ["example.org"], authserv_ids: ["mx.example.org"] });

  async function adopted(supportOn: boolean): Promise<{ db: Db; propose: (quote: string, canRead?: boolean) => Promise<ProposalResult> }> {
    const db = mailScope(kindsScope(opened));
    const port = kindsPort({ db, approval: AUTO, supportOn, judge: { judge: () => Promise.resolve({ support: "supported", confidence: 0.9 }) }, discard: standingCallDiscarder(writer({ approval: AUTO })) });
    const settle = async (result: ProposalResult): Promise<ProposalResult> => (result.outcome === "waiting" ? port.settle(result.ref, 0) : result);
    const first = await settle(await port.propose(entry(LINE)));
    expect(first).toMatchObject({ outcome: "created", status: "confirmed" });
    expect(attestStandingDiscard(db, "acme", ANNA, { scope: "acme", hits: ["duplicate"] }, { now: NOW, decides: () => true }).ok).toBe(true);
    return { db, propose: async (quote, canRead = true) => settle(await port.propose(entry(quote, canRead))) };
  }

  it("a grant without `read` is never answered `rejected`, after the judge or without it: AM14 (d), the rerun takes it over", async () => {
    for (const supportOn of [true, false]) {
      const { db, propose } = await adopted(supportOn);
      const answer = await propose(OTHER, false);
      expect(answer, `support ${String(supportOn)}`).toMatchObject({ outcome: "created", status: "proposed" });
      expect(count(db, "standing_discard_rejection")).toBe(0);
    }
  });

  it("settle discards a duplicate the judge let through, and answers `rejected`", async () => {
    const { db, propose } = await adopted(true);
    const answer = await propose(OTHER);
    expect(answer).toMatchObject({ outcome: "created", status: "rejected", exception: null });
    if (answer.outcome !== "created") throw new Error(answer.outcome);
    expect(status(db, idOf(answer.ref))).toBe("rejected");
    expect(db.prepare("SELECT via FROM standing_discard_rejection").pluck().all()).toEqual(["intake"]);
  });

  it("settle warns of a halt only once its transaction committed, as intake does", async () => {
    const db = mailScope(kindsScope(opened));
    const lines: { event: unknown; open: boolean }[] = [];
    const port = kindsPort({
      db,
      approval: AUTO,
      judge: { judge: () => Promise.resolve({ support: "supported", confidence: 0.9 }) },
      discard: standingCallDiscarder(writer({ approval: AUTO, attesterActive: () => false })),
      settleLog: (line) => lines.push({ event: (JSON.parse(line) as { event?: unknown }).event, open: db.inTransaction }),
    });
    const settle = async (result: ProposalResult): Promise<ProposalResult> => (result.outcome === "waiting" ? port.settle(result.ref, 0) : result);
    expect(await settle(await port.propose(entry(LINE)))).toMatchObject({ status: "confirmed" });
    expect(attestStandingDiscard(db, "acme", ANNA, { scope: "acme", hits: ["duplicate"] }, { now: NOW, decides: () => true }).ok).toBe(true);
    expect(await settle(await port.propose(entry(OTHER)))).toMatchObject({ outcome: "created", status: "proposed" });
    expect(lines.filter((l) => l.event === "standing-discard-held")).toEqual([{ event: "standing-discard-held", open: false }]);
  });

  it("the port's intake without the judge discards too, and answers `rejected`", async () => {
    const { propose } = await adopted(false);
    expect(await propose(OTHER)).toMatchObject({ outcome: "created", status: "rejected", exception: null });
  });
});

describe("standing discard policy in the source refresh (D480, S4)", () => {
  it("discards a proposal the full classification holds as a duplicate once its source changes", () => {
    // Held by mode alone at intake, before its statement was confirmed: only the full classification of the refresh sees
    // the duplicate, the cheap one with its kept exceptions would adopt.
    const r = refresher(approval("manual"));
    // Without relations and keywords, so the two say the same and do not overlap (`contra-overlap` is never discarded).
    const copy = r.propose({ relations: [], keywords: [] });
    const original = r.propose({ relations: [], keywords: [] });
    r.person(original, "confirm", 1);
    r.config.current = approval("autonomous");
    expect(attestStandingDiscard(r.db, "acme", ANNA, { scope: "acme", hits: ["duplicate"] }, { now: NOW, decides: () => true }).ok).toBe(true);
    const refreshed = storeAndRefresh(r.db, jamieSource(meeting("Bob Gast", undefined, 118).map((s) => (s.text === "Ja." ? { ...s, text: "Ja, gut." } : s))), {
      feeder: "feeder:jamie-1",
      now: NOW,
      search: SETTINGS,
      approval: approval("autonomous"),
      release: undefined,
      agentEmails: new Set<string>(),
      log: jsonLogger((line) => r.logs.push(line), () => NOW),
      feeders: [],
      discard: standingCallDiscarder(writer({ approval: approval("autonomous") })),
    });
    if (!refreshed.ok) throw new Error(refreshed.conflict);
    expect(refreshed.refresh?.rules).toContainEqual({ ref: `rule/${copy}@2`, action: "discarded" });
    expect(r.status(copy)).toBe("rejected");
    expect(r.checks(copy)).toEqual([expect.objectContaining({ rule_version: 1, source_version: 1, outcome: "proposed" }), expect.objectContaining({ rule_version: 1, source_version: 2, outcome: "quote-found" })]);
    expect(r.db.prepare("SELECT via, original_rule_id FROM standing_discard_rejection").all()).toEqual([{ via: "refresh", original_rule_id: original }]);
  });
});

const confirm = (db: Db, id: string): void => {
  const confirmed = decide(db, id, { decision: "confirm", version: 1 }, { grantId: "person:1", identity: "anna@example.org", now: NOW, lexical: DEFAULT_OPTIONS, structure: { approval: MANUAL, scope: "acme", zone: "Europe/Berlin", log: jsonLogger(() => undefined, () => NOW) } });
  expect(confirmed.ok).toBe(true);
};

describe("standing discard policy at intake: what it leaves held (D480, S4)", () => {
  it("does not discard a proposal that takes over an expired or outdated one: proposal_replaced is written only after the filing", () => {
    const db = scope();
    confirmedAndAttested(db);
    const earlier = idOf(file(db).ref);
    const logs: string[] = [];
    for (const takeOver of [{ takesOverExpired: earlier }, { takesOverOutdated: earlier }]) {
      const created = file(db, { discard: standingCallDiscarder(writer()), ...takeOver }, logs);
      expect(created, Object.keys(takeOver)[0]).toMatchObject({ status: "proposed", adoption: "review" });
      expect(status(db, idOf(created.ref))).toBe("proposed");
    }
    expect(count(db, "standing_discard_rejection")).toBe(0);
    expect(logs.filter((line) => line.includes("standing-discard-held"))).toEqual([]);
  });

  it("never discards a possible pair of `two-sources`: an open proposal of another mail with no common thread says the same", () => {
    const PAIRED = ApprovalConfig.parse({ ...MANUAL_INPUT, scopes: { acme: { mode: "manual", trust: ["two-sources"] } } });
    const run = (partner: boolean): ProposalCreated => {
      const db = scope();
      const other = mailRequest({ scope: "acme", text: `${LINE} ${OTHER}`, attachments: [] });
      const stored = storeSource(db, SourceRequest.parse({ ...other, source: { ...(other.source as object), id: OTHER_MAIL, thread: "mail:<other-root@example.org>", auth: { from: "einkauf@example.org", authentication_results: [TRUSTED] } } }), { feeder: "service:1", now: NOW });
      if (!stored.ok) throw new Error(stored.conflict);
      const original = idOf(file(db, { approval: PAIRED }).ref);
      confirm(db, original);
      if (partner) {
        const filed = intake(db, request(LINE, OTHER_MAIL), context([], { approval: PAIRED }));
        if (!filed.ok) throw new Error(filed.refusal);
        expect(filed.created.status).toBe("proposed");
      }
      expect(attestStandingDiscard(db, "acme", ANNA, { scope: "acme", hits: ["duplicate"] }, { now: NOW, decides: () => true }).ok).toBe(true);
      return file(db, { approval: PAIRED, discard: standingCallDiscarder(writer({ approval: PAIRED })) });
    };
    expect(run(false)).toMatchObject({ status: "rejected", adoption: "discarded" });
    expect(run(true)).toMatchObject({ status: "proposed", adoption: "review" });
  });

  it("more than SAME_HEADS heads with the proposal's pair key count as a pair: a partner of `two-sources` may lie beyond the bound", () => {
    const PAIRED = ApprovalConfig.parse({ ...MANUAL_INPUT, scopes: { acme: { mode: "manual", trust: ["two-sources"] } } });
    const run = (copies: number, withPartner = true): ProposalCreated => {
      const db = scope();
      const other = mailRequest({ scope: "acme", text: `${LINE} ${OTHER}`, attachments: [] });
      const stored = storeSource(db, SourceRequest.parse({ ...other, source: { ...(other.source as object), id: OTHER_MAIL, thread: "mail:<other-root@example.org>", auth: { from: "einkauf@example.org", authentication_results: [TRUSTED] } } }), { feeder: "service:1", now: NOW });
      if (!stored.ok) throw new Error(stored.conflict);
      confirm(db, idOf(file(db, { approval: PAIRED }).ref));
      // Open copies of the same mail, no partner of the proposal; the search reads them before the younger partner.
      for (let i = 0; i < copies; i += 1) expect(file(db, { approval: PAIRED }).status).toBe("proposed");
      if (withPartner) {
        const partner = intake(db, request(LINE, OTHER_MAIL), context([], { approval: PAIRED }));
        if (!partner.ok) throw new Error(partner.refusal);
      }
      expect(attestStandingDiscard(db, "acme", ANNA, { scope: "acme", hits: ["duplicate"] }, { now: NOW, decides: () => true }).ok).toBe(true);
      return file(db, { approval: PAIRED, discard: standingCallDiscarder(writer({ approval: PAIRED })) });
    };
    expect(run(SAME_HEADS - 2)).toMatchObject({ status: "proposed", adoption: "review" });
    expect(run(SAME_HEADS)).toMatchObject({ status: "proposed", adoption: "review" });
    // Without a partner, the original and SAME_HEADS copies are more heads with the pair key than the bound: it fails closed.
    expect(run(SAME_HEADS, false)).toMatchObject({ status: "proposed", adoption: "review" });
  });

  it("rules that only share a word with the proposal count against no bound, unless they fill the search's pool", () => {
    const PAIRED = ApprovalConfig.parse({ ...MANUAL_INPUT, scopes: { acme: { mode: "manual", trust: ["two-sources"] } } });
    const run = (search = SETTINGS): ProposalCreated => {
      const db = scope();
      confirm(db, idOf(file(db, { approval: PAIRED }).ref));
      // Other statements of the same mail with a common word: the OR search finds them all, none says the same.
      for (let i = 0; i < SAME_HEADS + 10; i += 1) {
        const foreign = intake(db, ProposalRequest.parse({ ...request(), statement: `Die Lieferzeit für Haken der Sorte ${String(i)} beträgt ${String(i + 2)} Tage.` }), context([], { approval: PAIRED }));
        if (!foreign.ok) throw new Error(foreign.refusal);
      }
      expect(attestStandingDiscard(db, "acme", ANNA, { scope: "acme", hits: ["duplicate"] }, { now: NOW, decides: () => true }).ok).toBe(true);
      return file(db, { approval: PAIRED, search, discard: standingCallDiscarder(writer({ approval: PAIRED })) });
    };
    expect(run()).toMatchObject({ status: "rejected", adoption: "discarded" });
    // The partners are read by their key, not through the search: a full pool cuts none off.
    expect(run({ ...SETTINGS, lexical: { ...SETTINGS.lexical, poolSize: 10 } })).toMatchObject({ status: "rejected", adoption: "discarded" });
  });

  it("finds a partner with the pair key however the search reads the statement: codes and units written another way (P-10703)", () => {
    const PAIRED = ApprovalConfig.parse({ ...MANUAL_INPUT, scopes: { acme: { mode: "manual", trust: ["two-sources"] } } });
    // More than 25 content words: the search asks for six key terms, codes and units first. Codes of few digits and no
    // country letters, else `digit-run` holds the proposal before any pair is read.
    const words =
      "Elektroinstallation Neubau Hauptverteilung Zählerschrank Unterverteilung Fehlerstromschutzschalter Leitungsschutzschalter Potentialausgleich Erdungsanlage Fundamenterder Blitzschutz Überspannungsschutz Kabelverlegung Steckdosen Lichtschalter Beleuchtung Außenbereich Gartenhaus Garage Wallbox Photovoltaik Wechselrichter Batteriespeicher Netzanschluss Hausanschlusskasten Abnahmeprotokoll Messprotokoll";
    const codes = (dash: string): string => `${words} gemäß ${["KFW-55", "WPX-12", "HVX-33", "SKU-30", "NR-50", "VDI-70"].map((c) => c.replace("-", dash)).join(" ")}`;
    const units = (space: string): string => `${words} mit ${["11 kW", "12 kWh", "3 bar", "16 mm", "25 cm", "40 kg"].map((u) => u.replace(" ", space)).join(", ")}`;
    const filedAs = (db: Db, statement: string, extra: Partial<IntakeContext>, mail = MAIL): ProposalCreated => {
      const result = intake(db, ProposalRequest.parse({ ...request(LINE, mail), statement }), context([], extra));
      if (!result.ok) throw new Error(result.refusal);
      return result.created;
    };
    const run = (statement: string, partner: string | null, stock = false): ProposalCreated => {
      const db = scope();
      const other = mailRequest({ scope: "acme", text: `${LINE} ${OTHER}`, attachments: [] });
      const stored = storeSource(db, SourceRequest.parse({ ...other, source: { ...(other.source as object), id: OTHER_MAIL, thread: "mail:<other-root@example.org>", auth: { from: "einkauf@example.org", authentication_results: [TRUSTED] } } }), { feeder: "service:1", now: NOW });
      if (!stored.ok) throw new Error(stored.conflict);
      confirm(db, idOf(filedAs(db, statement, { approval: PAIRED }).ref));
      for (let i = 0; i < 40; i += 1) filedAs(db, `Füllregel Nummer ${String(i)} über Urlaubsplanung Reisekosten Fahrtenbuch Spesen`, { approval: PAIRED });
      if (partner !== null) expect(filedAs(db, partner, { approval: PAIRED }, OTHER_MAIL).status).toBe("proposed");
      // The stock as migration 0075 leaves it: nothing keyed, the mark at 0.
      if (stock) db.exec("DELETE FROM statement_key; UPDATE statement_key_mark SET through_rowid = 0;");
      expect(attestStandingDiscard(db, "acme", ANNA, { scope: "acme", hits: ["duplicate"] }, { now: NOW, decides: () => true }).ok).toBe(true);
      return filedAs(db, statement, { approval: PAIRED, discard: standingCallDiscarder(writer({ approval: PAIRED })) });
    };
    for (const [statement, partner] of [
      [units(" "), units("  ")],
      [codes("-"), codes("‑")],
    ] as const) {
      expect(statementKey("rule", { statement: partner, relations: [] })).toBe(statementKey("rule", { statement, relations: [] }));
      expect(run(statement, null), statement).toMatchObject({ status: "rejected", adoption: "discarded" });
      // U+2011 in the codes, two spaces before the units: the code and unit tokens differ, the pair key does not.
      expect(run(statement, partner), partner).toMatchObject({ status: "proposed", adoption: "review" });
      expect(run(statement, partner, true), `stock: ${partner}`).toMatchObject({ status: "proposed", adoption: "review" });
    }
  });
});

const RED: QualityGatePort = { isBlocked: () => true, adoptionPaused: () => false, proactivePaused: () => false, red: () => [] };
/** A new version that changes only the text beside the quote: step 3b reads the cheap classification first. */
const TEXT_CHANGED = meeting("Bob Gast", undefined, 118).map((s) => (s.text === "Ja." ? { ...s, text: "Ja, gut." } : s));
/** A new version that names another speaker at the quote: step 2 writes a version, so step 3b skips the cheap read. */
const SPEAKER_CHANGED = meeting("Anna Beispiel");

/** A new version of the meeting under `autonomous`, with the standing discard policy's writer and the gate given. */
function refreshAutonomous(r: ReturnType<typeof refresher>, segments: ReturnType<typeof meeting>, extra: { gate?: QualityGatePort; discard?: boolean } = {}): NonNullable<Extract<ReturnType<typeof storeAndRefresh>, { ok: true }>["refresh"]> {
  const refreshed = storeAndRefresh(r.db, jamieSource(segments), {
    feeder: "feeder:jamie-1",
    now: NOW,
    search: SETTINGS,
    approval: approval("autonomous"),
    release: undefined,
    agentEmails: new Set<string>(),
    log: jsonLogger((line) => r.logs.push(line), () => NOW),
    feeders: [],
    ...(extra.discard === false ? {} : { discard: standingCallDiscarder(writer({ approval: approval("autonomous") })) }),
    ...(extra.gate === undefined ? {} : { gate: extra.gate }),
  });
  if (!refreshed.ok) throw new Error(refreshed.conflict);
  if (refreshed.refresh === null) throw new Error("no refresh");
  return refreshed.refresh;
}

describe("the nightly gate in the source refresh (D480, S4, A-8912)", () => {
  it("a red gate holds an open proposal the refresh would adopt, as at intake", () => {
    const run = (gate?: QualityGatePort): string => {
      const r = refresher(approval("manual"));
      const copy = r.propose();
      r.config.current = approval("autonomous");
      refreshAutonomous(r, TEXT_CHANGED, { discard: false, ...(gate === undefined ? {} : { gate }) });
      return r.status(copy);
    };
    expect(run()).toBe("confirmed");
    expect(run(RED)).toBe("proposed");
  });

  it("a red gate keeps a duplicate the full classification would discard (§17.8 point 1), with and without a speaker change", () => {
    const run = (segments: ReturnType<typeof meeting>, gate?: QualityGatePort): string => {
      const r = refresher(approval("manual"));
      const copy = r.propose({ relations: [], keywords: [] });
      const original = r.propose({ relations: [], keywords: [] });
      r.person(original, "confirm", 1);
      r.config.current = approval("autonomous");
      expect(attestStandingDiscard(r.db, "acme", ANNA, { scope: "acme", hits: ["duplicate"] }, { now: NOW, decides: () => true }).ok).toBe(true);
      refreshAutonomous(r, segments, gate === undefined ? {} : { gate });
      return r.status(copy);
    };
    for (const [name, segments] of [["text", TEXT_CHANGED], ["speaker", SPEAKER_CHANGED]] as const) {
      expect(run(segments), name).toBe("rejected");
      expect(run(segments, RED), name).toBe("proposed");
    }
  });
});

describe("standing discard policy: kept exceptions in the source refresh (D480, S4)", () => {
  it("keeps a proposal an earlier `quality-gate` held when the new version names another speaker: the full classification keeps it too", () => {
    const r = refresher(approval("manual"));
    const filed = intake(r.db, proposal({ relations: [], keywords: [] }), { ...context(r.logs, { approval: approval("manual") }), gate: RED });
    if (!filed.ok) throw new Error(filed.refusal);
    const copy = idOf(filed.created.ref);
    const original = r.propose({ relations: [], keywords: [] });
    r.person(original, "confirm", 1);
    r.config.current = approval("autonomous");
    expect(attestStandingDiscard(r.db, "acme", ANNA, { scope: "acme", hits: ["duplicate"] }, { now: NOW, decides: () => true }).ok).toBe(true);
    const refreshed = refreshAutonomous(r, SPEAKER_CHANGED);
    expect(refreshed.rules).toContainEqual({ ref: `rule/${copy}@2`, action: "speaker-updated" });
    expect(refreshed.rules.filter((e) => e.action === "discarded")).toEqual([]);
    expect(r.status(copy)).toBe("proposed");
    expect(count(r.db, "standing_discard_rejection")).toBe(0);
  });

  it("keeps a proposal an earlier exception held (`quality-gate`) when its source changes, though it says what a confirmed rule says", () => {
    const r = refresher(approval("manual"));
    const blocked: QualityGatePort = { isBlocked: () => true, adoptionPaused: () => false, proactivePaused: () => false, red: () => [] };
    const filed = intake(r.db, proposal({ relations: [], keywords: [] }), { ...context(r.logs, { approval: approval("manual") }), gate: blocked });
    if (!filed.ok) throw new Error(filed.refusal);
    const copy = idOf(filed.created.ref);
    expect(r.classifications(copy).map((c) => JSON.parse(c.exceptions) as string[])).toEqual([expect.arrayContaining(["quality-gate"])]);
    const original = r.propose({ relations: [], keywords: [] });
    r.person(original, "confirm", 1);
    r.config.current = approval("autonomous");
    expect(attestStandingDiscard(r.db, "acme", ANNA, { scope: "acme", hits: ["duplicate"] }, { now: NOW, decides: () => true }).ok).toBe(true);
    const refreshed = storeAndRefresh(r.db, jamieSource(meeting("Bob Gast", undefined, 118).map((s) => (s.text === "Ja." ? { ...s, text: "Ja, gut." } : s))), {
      feeder: "feeder:jamie-1",
      now: NOW,
      search: SETTINGS,
      approval: approval("autonomous"),
      release: undefined,
      agentEmails: new Set<string>(),
      log: jsonLogger((line) => r.logs.push(line), () => NOW),
      feeders: [],
      discard: standingCallDiscarder(writer({ approval: approval("autonomous") })),
    });
    if (!refreshed.ok) throw new Error(refreshed.conflict);
    expect(refreshed.refresh?.rules.filter((e) => e.action === "discarded")).toEqual([]);
    expect(r.status(copy)).toBe("proposed");
    expect(count(r.db, "standing_discard_rejection")).toBe(0);
  });
});
