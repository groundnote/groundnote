import { afterEach, describe, expect, it } from "vitest";
import { ApprovalConfig } from "../../src/config/approval.js";
import { parseConfig } from "../../src/config/file.js";
import { SampleJudgementAnswer, SamplePendingAnswer } from "../../src/contracts/sample-judge.js";
import type { Db } from "../../src/db/connection.js";
import { bearerIdentity, type Right } from "../../src/db/ops-store.js";
import { intake } from "../../src/decision/policy/intake.js";
import { drawSample } from "../../src/decision/policy/sample.js";
import { ProposalRequest } from "../../src/domain/proposal-schemas.js";
import { searchSettings } from "../../src/domain/rules.js";
import { SourceRequest } from "../../src/domain/source-schemas.js";
import { storeSource } from "../../src/domain/sources.js";
import { jsonLogger } from "../../src/log.js";
import { newServiceToken } from "../../src/ops/app.js";
import { mailRequest } from "../domain/sources-fixtures.js";
import { NOW } from "../support/db.js";
import { validConfig } from "../support/config.js";
import { accessApp, body, type AppFixture } from "./fixture.js";

// The external sample judge's routes (D490): right `judge` on the scope, the switch, the daily limit, the body limit and
// a log line without text. Mail and statements are invented.

const MAIL = "mail:<hof@example.org>";
const STATEMENT = "Die Hoftore schließen werktags um achtzehn Uhr.";
const SECOND = "Fahrräder stehen im Unterstand.";
const LATER = new Date("2026-11-11T09:00:00Z");
const RUN = "run-route-0001";
const JUDGE = { auto_sample: { size: 10, judge: { provider: "anthropic", model: "judge-model" } } };

const fixtures: AppFixture[] = [];
afterEach(() => {
  for (const f of fixtures.splice(0)) f.close();
});

function config(enabled: boolean): Record<string, unknown> {
  const base = validConfig();
  return {
    scopes: [
      { name: "acme", providers_allowed: ["local", "anthropic"] },
      { name: "beta", providers_allowed: ["anthropic"] },
    ],
    approval: { ...(base as { approval?: object }).approval, mode: "autonomous", ...JUDGE, scopes: { acme: { mode: "autonomous", auto_sample: { judge: { enabled } } }, beta: { mode: "autonomous", auto_sample: { judge: { enabled: true } } } } },
  };
}

/** Two adoptions of week 45 in `acme`, drawn on Monday. */
function seed(db: Db): void {
  const internal = mailRequest({ text: `${STATEMENT}\n${SECOND}` });
  const auth = { from: "hof@example.org", authentication_results: ["mx.example.org; dmarc=pass header.from=example.org"] };
  const stored = storeSource(db, SourceRequest.parse({ ...internal, source: { ...(internal.source as object), id: MAIL, auth } }), { feeder: "service:1", now: NOW });
  if (!stored.ok) throw new Error(stored.conflict);
  for (const statement of [STATEMENT, SECOND]) adoptOne(db, statement);
  expect(drawSample(db, { size: 10, zone: "Europe/Berlin", now: new Date("2026-11-09T08:00:00Z") })?.drawn).toBe(2);
}

function adoptOne(db: Db, statement: string): void {
  const request = ProposalRequest.parse({ scope: "acme", kind: "rule", statement, source: { kind: "mail", id: MAIL, quote: statement, link: null }, said_at: "2026-11-04T09:00:00Z", speaker: null, relations: [], keywords: [], valid_from: "2026-11-04", supersedes: null }) as ProposalRequest;
  const result = intake(db, request, {
    channel: "mcp",
    grantId: "service:1",
    rights: ["read", "propose"],
    now: NOW,
    publicUrl: "https://groundnote.example.org",
    search: searchSettings(parseConfig(validConfig())),
    approval: ApprovalConfig.parse({ mode: "autonomous", internal_senders: ["example.org"], authserv_ids: ["mx.example.org"], max_auto_per_day: 100 }),
    feeders: [],
    release: undefined,
    agentEmails: new Set<string>(),
    log: jsonLogger(() => undefined, () => NOW),
  });
  if (!result.ok || result.created.adoption !== "auto") throw new Error("not adopted");
}

interface Setup {
  f: AppFixture;
  acme: Db;
  token: (rights: Right[], scopes?: string[]) => string;
}

async function setup(enabled = true): Promise<Setup> {
  const f = await accessApp(["acme", "beta"], { config: config(enabled), now: () => LATER });
  fixtures.push(f);
  const acme = f.stores.scopes.open("acme");
  seed(acme);
  const token = (rights: Right[], scopes = ["acme"]): string => {
    const value = newServiceToken();
    f.stores.ops.createGrant({ kind: "service", auth: "bearer", identity: bearerIdentity(value), scopes, rights, label: null });
    return value;
  };
  return { f, acme, token };
}

function post(s: Setup, token: string, path: string, payload: unknown): Promise<Response> {
  return Promise.resolve(s.f.app.request(path, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(payload) }));
}

const PENDING = "/v1/approval/acme/sample/pending";
const JUDGEMENTS = "/v1/approval/acme/sample/judgements";

describe("POST /v1/approval/:scope/sample/pending and …/judgements (D490)", () => {
  it("hands out the item and stores the delivered judgement once, with a log line that names no text", async () => {
    const s = await setup();
    const token = s.token(["judge"]);
    // One item per fetch, also without `limit` (D490: a tombstone after the fetch stops no model call of the runner).
    const fetched = await post(s, token, PENDING, { run: RUN });
    expect(fetched.status).toBe(200);
    const answer = SamplePendingAnswer.parse(await body(fetched));
    expect(answer).toMatchObject({ scope: "acme", model: "judge-model", halted: null, left: 1 });
    expect(answer.items).toHaveLength(1);
    const [item] = answer.items;
    if (item === undefined) throw new Error("one item");
    const delivery = { run: RUN, sample_id: item.sample_id, rule_id: item.rule_id, source_version: item.source_version, window_sha256: item.window_sha256, outcome: { answer: { answer: { verdict: "right", reason: "stated" } } } };
    const first = await post(s, token, JUDGEMENTS, delivery);
    expect([first.status, SampleJudgementAnswer.parse(await body(first))]).toEqual([200, { stored: true, verdict: "right", reason: "stated" }]);
    const again = await post(s, token, JUDGEMENTS, delivery);
    expect(SampleJudgementAnswer.parse(await body(again))).toEqual({ stored: false, verdict: "right", reason: "stated" });
    const lines = s.f.logs.filter((line) => line.includes("approval-sample-"));
    expect(lines.map((line) => (JSON.parse(line) as { event: string }).event)).toEqual(["approval-sample-pending", "approval-sample-judged", "approval-sample-judged"]);
    expect(lines.join("\n")).not.toMatch(/Hoftore|Fahrräder|Unterstand|stated"?:|⟪gn/);
    expect(lines.join("\n")).not.toContain(token);
  });

  it("refuses a grant without `judge` and a grant of another scope, and reads no body before", async () => {
    const s = await setup();
    for (const token of [s.token(["read", "propose", "extract"]), s.token(["judge"], ["beta"])]) {
      expect((await post(s, token, PENDING, { run: RUN })).status).toBe(403);
      expect((await post(s, token, JUDGEMENTS, {})).status).toBe(403);
    }
    expect((await post(s, "not-a-token", PENDING, { run: RUN })).status).toBe(401);
  });

  it("hands out no window while the switch is off, and refuses a delivery", async () => {
    const s = await setup(false);
    const token = s.token(["judge"]);
    const answer = SamplePendingAnswer.parse(await body(await post(s, token, PENDING, { run: RUN })));
    expect(answer).toMatchObject({ halted: "judge-off", items: [] });
    const refused = await post(s, token, JUDGEMENTS, { run: RUN, sample_id: 1, rule_id: "acme-0001", source_version: 1, window_sha256: "0".repeat(64), outcome: { failed: "judge-failed" } });
    expect([refused.status, (await body(refused)).error]).toEqual([409, "sample-judge-off"]);
    expect(s.acme.prepare("SELECT count(*) FROM auto_sample_judgement").pluck().get()).toBe(0);
  });

  it("names the daily limit, refuses a loose body and a body over the limit", async () => {
    const s = await setup();
    const token = s.token(["judge"]);
    const insert = s.acme.prepare("INSERT INTO auto_sample_judgement (sample_id, rule_id, source_version, verdict, reason, judged_at) SELECT sample_id, rule_id, 1, 'failed', 'judge-failed', ? FROM auto_sample_item");
    for (let i = 0; i < 100; i++) insert.run(new Date("2026-11-11T08:00:00Z").toISOString());
    expect(SamplePendingAnswer.parse(await body(await post(s, token, PENDING, { run: RUN })))).toMatchObject({ halted: "daily-limit", items: [] });
    expect((await post(s, token, PENDING, { run: RUN, extra: 1 })).status).toBe(400);
    for (const limit of [0, 2, 1.5]) expect((await post(s, token, PENDING, { run: RUN, limit })).status, String(limit)).toBe(400);
    expect((await post(s, token, PENDING, { run: "x" })).status).toBe(400);
    expect((await post(s, token, "/v1/approval/Not_A_Scope/sample/pending", { run: RUN })).status).toBe(400);
    const large = await post(s, token, JUDGEMENTS, { run: RUN, sample_id: 1, rule_id: "acme-0001", source_version: 1, window_sha256: "0".repeat(64), outcome: { answer: "x".repeat(2_000_000) } });
    expect(large.status).toBe(413);
  });
});
