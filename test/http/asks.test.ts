import Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Db } from "../../src/db/connection.js";
import { ErrorBody } from "../../src/domain/schemas.js";
import { LATE_CHECKS_PER_SECOND } from "../../src/http/delegate-auth.js";
import { AnswerOut, AsksOut } from "../../src/http/routes/asks.js";
import { basisOf } from "../../src/trust/level.js";
import { insert, NOW } from "../support/db.js";
import { frontEndKey, proofPayload, signPayload } from "../support/delegate.js";
import { tombstone } from "../support/redaction.js";
import { adoptIt, ANNA, ask, askRow, asksApp, closeAsks, idOf, LATER, personDecides, propose, REASON, refOf, type Answer, type AsksFixture } from "./asks-fixture.js";
import { AUD, PUBLIC_URL } from "./fixture.js";

// `GET /v1/asks` and `POST /v1/asks/:id/answer` over a real server (architecture.md §17.6a, D500). Invented data only.

afterEach(closeAsks);

const decisions = (db: Db): unknown[] => db.prepare("SELECT rule_id, version, kind, decided_by, decided_by_identity, reason FROM decision WHERE origin = 'grant' ORDER BY id").all();
const askState = (db: Db, id: number): unknown => db.prepare("SELECT outcome, closed_by, decision_id IS NOT NULL AS decided FROM trust_ask WHERE id = ?").get(id);
const OPEN = { outcome: null, closed_by: null, decided: 0 };
const head = (db: Db, seq: number): { version: number; status: string; valid_until: string | null } =>
  db.prepare("SELECT version, status, valid_until FROM current_version WHERE rule_id = ?").get(idOf(seq)) as { version: number; status: string; valid_until: string | null };
const answerLog = (db: Db): unknown[] => db.prepare("SELECT grant_id, channel, operation, outcome, refs FROM search_log WHERE operation = 'answer_ask' ORDER BY rowid").all();
const itemsOf = (answer: Answer): AsksOut["items"] => AsksOut.parse(answer.body).items;

function expectError(answer: Answer, status: number, code: string, extra: Record<string, unknown> = {}): void {
  expect([answer.status, answer.body.error], answer.text).toEqual([status, code]);
  expect(ErrorBody.strict().parse(answer.body)).toMatchObject(extra);
}

/** No decision, no new version, the ask still open. */
function expectNothingWritten(db: Db, id: number, run: () => unknown): void {
  expect(askState(db, id)).toEqual(OPEN);
  expect(run()).toEqual([]);
}

describe("GET /v1/asks", () => {
  it("lists an open ask in exactly the documented form", async () => {
    const t = await asksApp();
    propose(t.db, 1);
    const id = ask(t.db, 1);
    const answer = await t.list();
    expect(answer.status).toBe(200);
    expect(answer.body).toEqual({
      items: [
        {
          id,
          scope: "acme",
          ref: refOf(1),
          asked_at: NOW.toISOString(),
          reason: REASON,
          statement: "Statement number 1.",
          quote: "bei den schwarzen Haken müssen wir immer erst die Lieferzeit abfragen",
          said_at: "2026-03-12T09:02:00Z",
          source: { kind: "jamie", title: "Weekly", sender: "bo@example.org", link: "https://example.org/m1" },
          confirms: { kind: "rule", about: ["Haken RAL 9005"], speaker: null, valid_from: null, expires_on: null },
          quote_doubted: false,
          decidable: true,
          approval_url: `${PUBLIC_URL}/approval/rules/${idOf(1)}`,
        },
      ],
      more: false,
    });
    expect(t.db.prepare("SELECT grant_id, channel, operation, outcome, refs FROM search_log").all()).toEqual([{ grant_id: "person:1", channel: "approval", operation: "list_asks", outcome: 200, refs: JSON.stringify([refOf(1)]) }]);
  });

  it("puts the newest first, five unless told otherwise, and says whether there are more", async () => {
    const t = await asksApp();
    for (let seq = 1; seq <= 7; seq++) {
      propose(t.db, seq);
      ask(t.db, seq, 1, new Date(NOW.getTime() + seq * 1000));
    }
    const five = AsksOut.parse((await t.list()).body);
    expect(five.items.map((item) => item.ref)).toEqual([7, 6, 5, 4, 3].map((seq) => refOf(seq)));
    expect(five.more).toBe(true);
    expect(AsksOut.parse((await t.list("scope=acme&limit=7")).body)).toMatchObject({ more: false, items: { length: 7 } });
    expect(AsksOut.parse((await t.list("scope=acme&limit=1")).body)).toMatchObject({ more: true, items: [{ ref: refOf(7) }] });
  });

  it("leaves out what nobody can decide any more, and `more` counts without it", async () => {
    const t = await asksApp();
    for (let seq = 1; seq <= 5; seq++) {
      propose(t.db, seq);
      ask(t.db, seq, 1, new Date(NOW.getTime() + seq * 1000));
    }
    insert(t.db, "proposal_expiry", { seq: 1, rule_id: idOf(5), version: 1, expired_at: NOW.toISOString(), ttl_days: 30 });
    insert(t.db, "proposal_replaced", { rule_id: idOf(5), version: 1, by_rule_id: idOf(1), cause: "expired", source_version: null, replaced_at: NOW.toISOString() });
    tombstone(t.db, `rule/${idOf(4)}`);
    const { items, more } = AsksOut.parse((await t.list("scope=acme&limit=3")).body);
    expect(items.map((item) => item.ref)).toEqual([3, 2, 1].map((seq) => refOf(seq)));
    expect(more).toBe(false);
  });

  it("names the current version, not the one the asker read", async () => {
    const t = await asksApp();
    propose(t.db, 1, { auto: true });
    adoptIt(t.db, 1);
    ask(t.db, 1, 2);
    expect(itemsOf(await t.list()).map((item) => item.ref)).toEqual([refOf(1, 2)]);
  });

  it.each(["limit=0", "limit=21", "limit=05", "limit=x", "limit=5&page=2"])("refuses %s with 400", async (query) => {
    const t = await asksApp();
    expectError(await t.list(`scope=acme&${query}`), 400, "validation-failed");
    expectError(await t.list("limit=5"), 400, "validation-failed");
  });
});

describe("POST /v1/asks/:id/answer: the four decisions", () => {
  async function answered(answer: "yes" | "no", adopted: boolean, validFrom?: string): Promise<{ t: AsksFixture; id: number; response: Answer }> {
    const t = await asksApp();
    propose(t.db, 1, { auto: adopted, ...(validFrom === undefined ? {} : { validFrom }) });
    if (adopted) adoptIt(t.db, 1);
    const id = ask(t.db, 1, adopted ? 2 : 1);
    return { t, id, response: await t.answer(id, refOf(1, adopted ? 2 : 1), answer) };
  }
  const decided = (kind: string, version: number, answer: "yes" | "no", id: number): unknown[] => [
    { rule_id: idOf(1), version, kind, decided_by: "person:1", decided_by_identity: ANNA, reason: `answer:ask-${String(id)}:${answer}` },
  ];

  it("yes to a proposal confirms it as the named person, on use", async () => {
    const { t, id, response } = await answered("yes", false);
    expect(response).toMatchObject({ status: 200, body: { ref: refOf(1), outcome: "confirmed", decided_at: LATER.toISOString() } });
    expect(AnswerOut.safeParse(response.body).success).toBe(true);
    expect(decisions(t.db)).toEqual(decided("confirm", 1, "yes", id));
    expect(askState(t.db, id)).toEqual({ outcome: "confirmed", closed_by: "person:1", decided: 1 });
    expect(head(t.db, 1)).toMatchObject({ version: 2, status: "confirmed" });
    expect(basisOf(t.db, { rule_id: idOf(1), version: 2, status: "confirmed" })).toBe("operator_on_use");
    expect(answerLog(t.db)).toEqual([{ grant_id: "person:1", channel: "approval", operation: "answer_ask", outcome: 200, refs: JSON.stringify([refOf(1, 2)]) }]);
  });

  it("no to a proposal rejects it", async () => {
    const { t, id, response } = await answered("no", false);
    expect(response).toMatchObject({ status: 200, body: { ref: refOf(1), outcome: "rejected" } });
    expect(decisions(t.db)).toEqual(decided("reject", 1, "no", id));
    expect(askState(t.db, id)).toEqual({ outcome: "rejected", closed_by: "person:1", decided: 1 });
    expect(head(t.db, 1)).toMatchObject({ version: 2, status: "rejected" });
  });

  it("yes to an adopted statement reviews it unchanged: no new version, on use instead of policy", async () => {
    const { t, id, response } = await answered("yes", true);
    expect(response).toMatchObject({ status: 200, body: { ref: refOf(1, 2), outcome: "confirmed" } });
    expect(decisions(t.db)).toEqual(decided("review", 2, "yes", id));
    expect(askState(t.db, id)).toEqual({ outcome: "confirmed", closed_by: "person:1", decided: 1 });
    expect(head(t.db, 1)).toMatchObject({ version: 2, status: "confirmed" });
    expect(basisOf(t.db, { rule_id: idOf(1), version: 2, status: "confirmed" })).toBe("operator_on_use");
  });

  it.each([
    ["today", undefined, "2026-11-05"],
    ["its first day, when that is still to come", "2026-12-01", "2026-12-01"],
  ])("no to an adopted statement revokes it as of %s", async (_, validFrom, validUntil) => {
    const { t, id, response } = await answered("no", true, validFrom);
    expect(response).toMatchObject({ status: 200, body: { ref: refOf(1, 2), outcome: "rejected" } });
    expect(decisions(t.db)).toEqual(decided("revoke", 2, "no", id));
    expect(askState(t.db, id)).toEqual({ outcome: "rejected", closed_by: "person:1", decided: 1 });
    expect(head(t.db, 1)).toMatchObject({ version: 3, valid_until: validUntil });
  });
});

/** An open conflict (§17.2 c1) between the statements 1 and 2. */
function contradict(db: Db): void {
  insert(db, "link", { seq: 1, id: "acme-l0001", from_ref: `rule/${idOf(2)}`, to_ref: `rule/${idOf(1)}`, type: "contradicts", origin: "proposed", confidence: 0.4, reason: "the days differ", evidence: null, valid_from: "2026-03-12T10:00:00Z", valid_to: null, created_at: "2026-03-12T10:00:00Z", created_by: "agent:1", follows_proposal: 0 });
}

type Setup = (db: Db) => void;
/** Every reason the front end does not decide statement 1; `held`: the default view holds its text back as well. */
const PAGE_ONLY: [string, { held: boolean; setup: Setup }][] = [
  ["secret", { held: true, setup: (db) => { propose(db, 1, { exceptions: ["secret"] }); } }],
  ["injection", { held: true, setup: (db) => { propose(db, 1, { exceptions: ["injection"] }); } }],
  ["a missing classification", { held: true, setup: (db) => { propose(db, 1, { exceptions: null }); } }],
  ["contradiction", { held: false, setup: (db) => { propose(db, 1, { exceptions: ["contradiction"] }); } }],
  ["unchecked-quote", { held: false, setup: (db) => { propose(db, 1, { exceptions: ["payment", "unchecked-quote"] }); } }],
  ["access", { held: false, setup: (db) => { propose(db, 1, { exceptions: ["access"] }); } }],
  ["large-subtree", { held: false, setup: (db) => { propose(db, 1, { exceptions: ["large-subtree"] }); } }],
  ["an exception this version does not know", { held: false, setup: (db) => { propose(db, 1, { exceptions: ["from-the-future"] }); } }],
  ["an open conflict", {
    held: false,
    setup: (db) => {
      propose(db, 1);
      propose(db, 2);
      contradict(db);
    },
  }],
  ["replacing another statement", {
    held: false,
    setup: (db) => {
      propose(db, 2);
      personDecides(db, 2, "confirm");
      propose(db, 1, { supersedes: idOf(2) });
    },
  }],
];

describe("the one rule for reading and answering: only the approval page decides", () => {
  it.each(PAGE_ONLY)("G8: %s", async (_, { held, setup }) => {
    const t = await asksApp();
    setup(t.db);
    const id = ask(t.db, 1);
    const before = decisions(t.db);
    const listed = await t.list();
    const [item] = itemsOf(listed);
    expect(item).toMatchObject({ ref: refOf(1), decidable: false, approval_url: `${PUBLIC_URL}/approval/rules/${idOf(1)}` });
    if (held) expect(item).toMatchObject({ reason: "", statement: "", quote: "", confirms: null, quote_doubted: false, source: { kind: "jamie", title: null, sender: null, link: null } });
    else expect(item?.statement).toBe("Statement number 1.");

    const answers = [await t.answer(id, refOf(1), "yes"), await t.answer(id, refOf(1), "no")];
    for (const answer of answers) expectError(answer, 409, "approval-page-only", { approval_url: `${PUBLIC_URL}/approval/rules/${idOf(1)}` });
    expect(askState(t.db, id)).toEqual(OPEN);
    expect(decisions(t.db)).toEqual(before);
    expect(head(t.db, 1)).toMatchObject({ version: 1, status: "proposed" });
    if (held) {
      const seen = [listed.text, ...answers.map((answer) => answer.text), ...t.f.logs, JSON.stringify(t.db.prepare("SELECT * FROM search_log").all())].join("\n");
      for (const text of [REASON, "Haken RAL 9005", "Statement number 1", "schwarzen Haken", "Weekly", "bo@example.org", "example.org/m1"]) expect(seen).not.toContain(text);
    }
  });

  it.each(["payment", "external-sensitive", "uncertain", "volume", "quality-gate", "quote-support", "one-off"])("G8: %s alone is decided in the front end, and only quote-support is told", async (exception) => {
    const t = await asksApp();
    propose(t.db, 1, { exceptions: [exception] });
    const id = ask(t.db, 1);
    expect(itemsOf(await t.list())).toMatchObject([{ decidable: true, statement: "Statement number 1.", quote_doubted: exception === "quote-support" }]);
    expect((await t.answer(id, refOf(1), "yes")).status).toBe(200);
  });
});

describe("POST /v1/asks/:id/answer: refusals", () => {
  async function asked(adopted = false): Promise<{ t: AsksFixture; id: number }> {
    const t = await asksApp();
    propose(t.db, 1, { auto: true });
    if (adopted) adoptIt(t.db, 1);
    return { t, id: ask(t.db, 1, adopted ? 2 : 1) };
  }
  const post = (t: AsksFixture, id: number | string, body: string): Promise<Answer> => t.send("POST", `/v1/asks/${String(id)}/answer`, body);

  it("400 validation-failed: every wrong form, nothing written", async () => {
    const { t, id } = await asked();
    const good = { scope: "acme", ref: refOf(1), answer: "yes" };
    const bodies = ["{", "", "[]", ...[{ ...good, answer: "maybe" }, { ...good, ref: `rule/${idOf(1)}` }, { ...good, scope: "beta" }, { ...good, reason: "because" }, { scope: "acme", ref: refOf(1) }].map((body) => JSON.stringify(body))];
    for (const body of bodies) expectError(await post(t, id, body), 400, "validation-failed");
    for (const path of ["0", "01", "x", "-1", "1e3"]) expectError(await post(t, path, JSON.stringify(good)), 400, "validation-failed");
    expectNothingWritten(t.db, id, () => decisions(t.db));
  });

  it("413 payload-too-large: a signed body above the limit", async () => {
    const { t, id } = await asked();
    expectError(await post(t, id, JSON.stringify({ pad: "x".repeat(300 * 1024) })), 413, "payload-too-large");
  });

  it("403 scope-not-allowed: a scope the block does not name, though the grant has it", async () => {
    const { t } = await asked();
    expectError(await t.list("scope=beta"), 403, "scope-not-allowed");
    expectError(await post(t, 1, JSON.stringify({ scope: "beta", ref: "rule/beta-0001@1", answer: "yes" })), 403, "scope-not-allowed");
  });

  it("403 channel-not-allowed: a person without the right to decide", async () => {
    const { t, id } = await asked();
    t.f.person("cem@example.org", ["acme"], ["read", "propose"]);
    expectError(await t.answer(id, refOf(1), "yes", { sub: "cem@example.org" }), 403, "channel-not-allowed");
    expectError(await t.send("GET", "/v1/asks?scope=acme", "", { sub: "cem@example.org" }), 403, "channel-not-allowed");
    expectNothingWritten(t.db, id, () => decisions(t.db));
  });

  it("404 not-found: no such ask, or one of another statement", async () => {
    const { t, id } = await asked();
    propose(t.db, 2);
    expectError(await t.answer(id + 1, refOf(1), "yes"), 404, "not-found");
    expectError(await t.answer(id, refOf(2), "yes"), 404, "not-found");
    expectNothingWritten(t.db, id, () => decisions(t.db));
  });

  it("404 not-found: an ask of another scope", async () => {
    const t = await asksApp({ delegate: { scopes: ["acme", "beta"] } });
    propose(t.db, 1);
    const id = ask(t.db, 1);
    expectError(await post(t, id, JSON.stringify({ scope: "beta", ref: "rule/beta-0001@1", answer: "yes" })), 404, "not-found");
    expect(askState(t.db, id)).toEqual(OPEN);
  });

  it("409 ask-closed: names the outcome, before any check of the statement", async () => {
    const { t, id } = await asked();
    expect((await t.answer(id, refOf(1), "no")).status).toBe(200);
    expectError(await t.answer(id, refOf(1), "yes"), 409, "ask-closed", { outcome: "rejected" });
    tombstone(t.db, `rule/${idOf(1)}`);
    expectError(await t.answer(id, refOf(1), "yes"), 409, "ask-closed", { outcome: "rejected" });
  });

  it("409 ask-closed: the policy adopted the statement meanwhile", async () => {
    const { t, id } = await asked();
    adoptIt(t.db, 1);
    expectError(await t.answer(id, refOf(1), "yes"), 409, "ask-closed", { outcome: "adopted" });
  });

  it("two answers at once: one 200, the other 409 ask-closed, one decision", async () => {
    const { t, id } = await asked();
    const both = await Promise.all([t.answer(id, refOf(1), "yes"), t.answer(id, refOf(1), "no")]);
    expect(both.map((answer) => answer.status).sort()).toEqual([200, 409]);
    const [won, lost] = both[0].status === 200 ? both : [both[1], both[0]];
    expectError(lost, 409, "ask-closed", { outcome: won.body.outcome });
    expect(decisions(t.db)).toHaveLength(1);
  });

  it("409 version-outdated: names the current version", async () => {
    const { t, id } = await asked(true);
    expectError(await t.answer(id, refOf(1, 1), "yes"), 409, "version-outdated", { current: refOf(1, 2) });
    expectNothingWritten(t.db, id, () => decisions(t.db));
  });

  it("409 version-outdated comes before approval-page-only: the page shows another version than the person saw", async () => {
    const { t, id } = await asked(true);
    propose(t.db, 2);
    contradict(t.db);
    expectError(await t.answer(id, refOf(1, 1), "yes"), 409, "version-outdated", { current: refOf(1, 2) });
    expectError(await t.answer(id, refOf(1, 2), "yes"), 409, "approval-page-only");
  });

  it.each(["rule", "source"])("409 redacted: the %s is gone", async (what) => {
    const { t, id } = await asked();
    tombstone(t.db, what === "rule" ? `rule/${idOf(1)}` : "source/jamie:m1");
    expectError(await t.answer(id, refOf(1), "no"), 409, "redacted");
    expectNothingWritten(t.db, id, () => decisions(t.db));
  });

  it("409 superseded: a confirmed successor ended the statement", async () => {
    const { t, id } = await asked(true);
    propose(t.db, 2, { supersedes: idOf(1) });
    personDecides(t.db, 2, "confirm");
    const before = decisions(t.db);
    expectError(await t.answer(id, refOf(1, 2), "yes"), 409, "superseded", { current: refOf(1, 3) });
    expect(askState(t.db, id)).toEqual(OPEN);
    expect(decisions(t.db)).toEqual(before);
  });

  it("409 already-decided: a person had confirmed or rejected it", async () => {
    const t = await asksApp();
    propose(t.db, 1);
    personDecides(t.db, 1, "confirm");
    propose(t.db, 2);
    personDecides(t.db, 2, "reject");
    const before = decisions(t.db);
    expectError(await t.answer(askRow(t.db, 1, 2), refOf(1, 2), "yes"), 409, "already-decided", { current: refOf(1, 2) });
    expectError(await t.answer(askRow(t.db, 2, 2), refOf(2, 2), "no"), 409, "already-decided", { current: refOf(2, 2) });
    expect(decisions(t.db)).toEqual(before);
  });

  it.each([
    ["source-version-replaced", { by_rule_id: null, cause: "source-version", source_version: 2 }],
    ["corroborated", { by_rule_id: idOf(2), cause: "corroborated", source_version: null }],
    ["proposed-again", { by_rule_id: idOf(2), cause: "expired", source_version: null }],
  ])("409 %s: passed on as decide() says it", async (code, replaced) => {
    const { t, id } = await asked();
    propose(t.db, 2);
    if (replaced.cause === "expired") insert(t.db, "proposal_expiry", { seq: 1, rule_id: idOf(1), version: 1, expired_at: NOW.toISOString(), ttl_days: 30 });
    if (replaced.cause === "source-version") insert(t.db, "rule_source_check", { rule_id: idOf(1), rule_version: 1, source_id: "jamie:m1", source_version: 1, outcome: "proposed", at: NOW.toISOString() });
    if (replaced.cause === "corroborated") {
      personDecides(t.db, 2, "confirm");
      insert(t.db, "corroboration_check", { rule_id: idOf(2), version: 1, source_id: "jamie:m1", verdict: "independent", basis: "indep-ok", checked_at: NOW.toISOString() });
      insert(t.db, "link", { seq: 1, id: "acme-l0001", from_ref: "source/jamie:m1", to_ref: `rule/${idOf(2)}`, type: "corroborates", origin: "deterministic", confidence: null, reason: null, evidence: null, valid_from: "2026-03-12T10:00:00Z", valid_to: null, created_at: "2026-03-12T10:00:00Z", created_by: "code", follows_proposal: 0 });
    }
    insert(t.db, "proposal_replaced", { rule_id: idOf(1), version: 1, ...replaced, replaced_at: NOW.toISOString() });
    const before = decisions(t.db);
    expectError(await t.answer(id, refOf(1), "yes"), 409, code);
    expect(askState(t.db, id)).toEqual(OPEN);
    expect(decisions(t.db)).toEqual(before);
  });

  it("503 scope-locked: nothing of the scope is read or written", async () => {
    const { t, id } = await asked();
    t.f.stores.scopes.lockAfterFailedRedaction("acme");
    expectError(await t.answer(id, refOf(1), "yes"), 503, "scope-locked");
    expectError(await t.list(), 503, "scope-locked");
  });

  it("holds the write lock from its first read on, so nothing changes between check and decision", async () => {
    const { t, id } = await asked();
    const other = new Database(t.db.name, { timeout: 0 });
    const prepare = t.db.prepare.bind(t.db);
    const locked: string[] = [];
    const spy = vi.spyOn(t.db, "prepare").mockImplementation((sql: string) => {
      if (sql.startsWith("SELECT rule_id, outcome FROM trust_ask")) {
        try {
          other.exec("BEGIN IMMEDIATE; ROLLBACK");
        } catch (error) {
          locked.push((error as { code: string }).code);
        }
      }
      return prepare(sql);
    });
    const answer = await t.answer(id, refOf(1), "yes");
    spy.mockRestore();
    other.close();
    expect(answer.status).toBe(200);
    expect(locked).toEqual(["SQLITE_BUSY"]);
  });

  it("a failure after the decision leaves nothing behind", async () => {
    const { t, id } = await asked();
    t.db.exec("CREATE TRIGGER no_log BEFORE INSERT ON search_log BEGIN SELECT RAISE(ABORT, 'disk'); END");
    expectError(await t.answer(id, refOf(1), "yes"), 500, "internal");
    expectNothingWritten(t.db, id, () => decisions(t.db));
    expect(head(t.db, 1)).toMatchObject({ version: 1, status: "proposed" });
    t.db.exec("DROP TRIGGER no_log");
    expect((await t.answer(id, refOf(1), "yes")).status).toBe(200);
  });
});

describe("401 unauthorized: only a signed proof opens the two paths", () => {
  const ANSWER: ["POST", string, string] = ["POST", "/v1/asks/1/answer", JSON.stringify({ scope: "acme", ref: refOf(1), answer: "yes" })];
  const PATHS: ["GET" | "POST", string, string][] = [["GET", "/v1/asks?scope=acme", ""], ANSWER];
  const REFUSED = { error: "unauthorized" };

  it.each(PATHS)("%s %s without the block, though the proof is right", async (method, path, body) => {
    const t = await asksApp({ delegate: null });
    const answer = await t.send(method, path, body);
    expect(answer).toMatchObject({ status: 401, body: REFUSED });
    expect(t.f.logs.join("\n")).toContain("delegate-off");
  });

  it.each(PATHS)("%s %s with a cookie, an Access JWT or a bearer instead", async (method, path, body) => {
    const t = await asksApp();
    propose(t.db, 1);
    const id = ask(t.db, 1);
    const jwt = await t.f.sign({ email: ANNA }, { aud: [AUD.api, AUD.approval, AUD.mcp] });
    for (const headers of [{ "cf-access-jwt-assertion": jwt }, { cookie: `CF_Authorization=${jwt}` }, { authorization: `Bearer ${jwt}` }]) {
      expect(await t.send(method, path, body, { proof: null, headers })).toMatchObject({ status: 401, body: REFUSED });
    }
    expectNothingWritten(t.db, id, () => decisions(t.db));
  });

  it("a proof opens no other path", async () => {
    const t = await asksApp();
    for (const path of ["/v1/status", "/v1/asks/", "/v1/asks/1", "/v1/rules/acme-0001"]) expect((await t.send("GET", path)).status, path).toBe(401);
  });

  it("the same answer for every reason, the reason only in the log", async () => {
    const t = await asksApp();
    const [method, path, body] = ANSWER;
    const fresh = (): string => t.proof({ method, path, body });
    const used = fresh();
    await t.send(method, path, body, { proof: used });
    const late = fresh();
    const cases: [string, string | string[] | null][] = [
      ["proof-missing", null],
      ["proof-malformed", "v2.x"],
      ["proof-malformed", [fresh(), fresh()]],
      ["proof-signature", signPayload(proofPayload({ method, path, body, at: LATER }), frontEndKey())],
      ["proof-path", t.proof({ method, path: "/v1/asks/2/answer", body })],
      ["proof-method", t.proof({ method: "GET", path, body })],
      ["proof-body", t.proof({ method, path, body: `${body} ` })],
      ["proof-replayed", used],
      ["proof-expired", late],
    ];
    const texts = new Set<string>();
    for (const [reason, proof] of cases) {
      if (proof === late) t.at(new Date(LATER.getTime() + 70_000));
      const answer = await t.send(method, path, body, { proof });
      expect(answer.status, reason).toBe(401);
      expect(t.f.logs.at(-1), reason).toContain(reason);
      texts.add(answer.text);
    }
    expect(texts.size).toBe(1);
    expect(t.f.logs.join("\n")).not.toMatch(/v2\.|anna@/);
  });

  it("no grant for the person", async () => {
    const t = await asksApp({ grant: false });
    expect(await t.list()).toMatchObject({ status: 401, body: REFUSED });
  });

  it("the path counts byte for byte, with its query", async () => {
    const t = await asksApp();
    const answer = await t.send("GET", "/v1/asks?scope=acme&limit=5", "", { proof: t.proof({ path: "/v1/asks?limit=5&scope=acme" }) });
    expect(answer.status).toBe(401);
  });

  it("without a Node socket there is no request target, so nothing passes", async () => {
    const t = await asksApp();
    const response = await t.f.app.request("/v1/asks?scope=acme", { headers: { "x-groundnote-proof": t.proof() } });
    expect(response.status).toBe(401);
  });
});

describe("429 rate-limited", () => {
  it("reading and deciding have a budget each, per grant", async () => {
    const t = await asksApp({ limits: { requests_per_minute: 3, decisions_per_minute: 2 } });
    for (let i = 0; i < 3; i++) expect((await t.list()).status).toBe(200);
    expectError(await t.list(), 429, "rate-limited", { retry_after_s: 20 });
    for (let i = 0; i < 2; i++) expectError(await t.answer(9, refOf(1), "yes"), 404, "not-found");
    expectError(await t.answer(9, refOf(1), "yes"), 429, "rate-limited", { retry_after_s: 30 });
  });

  it("shares the budgets with the person's own channels", async () => {
    const t = await asksApp({ limits: { requests_per_minute: 2, decisions_per_minute: 2 } });
    const jwt = await t.f.sign({ email: ANNA }, { aud: AUD.api });
    for (let i = 0; i < 2; i++) await t.send("GET", "/v1/rules/acme-0001", "", { proof: null, headers: { "cf-access-jwt-assertion": jwt } });
    expect((await t.list()).status).toBe(429);
  });

  it("refused proofs run dry per address: then garbage gets no log line, and a valid proof still passes", async () => {
    const t = await asksApp({ limits: { requests_per_minute: 3 } });
    for (let i = 0; i < 3; i++) expect((await t.send("GET", "/v1/asks?scope=acme", "", { proof: "garbage" })).status).toBe(401);
    const logged = t.f.logs.length;
    for (let i = 0; i < 5; i++) expectError(await t.send("GET", "/v1/asks?scope=acme", "", { proof: "garbage" }), 429, "rate-limited");
    expect((await t.list()).status).toBe(200);
    const expired = t.proof({ path: "/v1/asks?scope=acme", at: new Date(LATER.getTime() - 600_000) });
    for (const proof of [expired, null]) expect((await t.send("GET", "/v1/asks?scope=acme", "", { proof })).status).toBe(429);
    expect(t.f.logs).toHaveLength(logged);
  });

  it("the checks for spent addresses are bounded together, and never cost another address anything", async () => {
    const t = await asksApp({ limits: { requests_per_minute: 1, trusted_proxy: true } });
    const from = async (address: string, proof?: string): Promise<number> =>
      (await t.send("GET", "/v1/asks?scope=acme", "", { ...(proof === undefined ? {} : { proof }), headers: { "x-forwarded-for": address } })).status;
    expect(await from("192.0.2.1", "garbage")).toBe(401);
    for (let i = 0; i < LATE_CHECKS_PER_SECOND; i++) expect(await from("192.0.2.1", "garbage")).toBe(429);
    expect(await from("192.0.2.1")).toBe(429);
    expect(await from("192.0.2.2")).toBe(200);
  });

  it("a second later the late checks are back, while the address' own budget is still spent", async () => {
    const t = await asksApp({ limits: { requests_per_minute: 1 } });
    const garbage = async (): Promise<number> => (await t.send("GET", "/v1/asks?scope=acme", "", { proof: "garbage" })).status;
    expect(await garbage()).toBe(401);
    for (let i = 0; i < LATE_CHECKS_PER_SECOND; i++) expect(await garbage()).toBe(429);
    t.at(new Date(LATER.getTime() + 1000));
    expect((await t.list()).status).toBe(200);
    expect(await garbage()).toBe(429);
  });

  it("behind a trusted proxy one address does not spend another's", async () => {
    const t = await asksApp({ limits: { requests_per_minute: 1, trusted_proxy: true } });
    const from = (address: string, proof?: string): Promise<Answer> => t.send("GET", "/v1/asks?scope=acme", "", { ...(proof === undefined ? {} : { proof }), headers: { "x-forwarded-for": address } });
    expect((await from("192.0.2.1", "garbage")).status).toBe(401);
    expect((await from("192.0.2.1", "garbage")).status).toBe(429);
    expect((await from("192.0.2.2")).status).toBe(200);
  });

  it("a body is read only for a proof whose signature holds", async () => {
    const t = await asksApp();
    const large = JSON.stringify({ pad: "x".repeat(300 * 1024) });
    expect((await t.send("POST", "/v1/asks/1/answer", large, { proof: "garbage" })).status).toBe(401);
  });
});
