import { createHmac } from "node:crypto";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import type { ExtractionModel } from "../../src/contracts/extraction.js";
import { HttpJobSource } from "../../src/extraction/http-jobs.js";
import { ModelRunner } from "../../src/extraction/runner.js";
import { jsonLogger } from "../../src/log.js";
import type { JevAsker } from "../../src/search/rerank/jev-client.js";
import { validConfig } from "../support/config.js";
import { NOW } from "../support/db.js";
import { FEEDER_ENV, fakeJamie, jamieFeeder, json as answerOf, MEETING_ID, meetingAnswer, recording, WEBHOOK_SECRET } from "../support/feeders.js";
import { json, startStack, type Stack } from "./stack.js";

/**
 * The phase "memory" end to end (docs/memory.md): a meeting comes in through the Jamie feeder, the
 * subscription runner extracts from it over HTTP, the proposal waits for its quote support, the memory
 * pass judges it and the policy adopts it on its own, search shows it with the reading fields, and the
 * knowledge page names it. Every step goes through the real routes and the runtime of one stack.
 */

const stacks: Stack[] = [];
afterEach(async () => {
  for (const s of stacks.splice(0)) await s.close();
});

const SOURCE = `jamie:${MEETING_ID}`;
/** Said by Anna Beispiel in the recorded meeting; she is listed as internal below. */
const QUOTE = "Bei den schwarzen Haken bitte immer erst die Lieferzeit abfragen.";
const STATEMENT = "Vor Bestellungen schwarzer Haken die Lieferzeit abfragen.";
const READING = {
  context: "Einkauf von acme, Bestellungen von Haken.",
  questions: [
    { lang: "de", text: "Was ist vor einer Bestellung schwarzer Haken zu tun?" },
    { lang: "en", text: "What to do before ordering black hooks?" },
  ],
  applies_when: "Vor jeder Bestellung schwarzer Haken.",
};

/** JEV as the support judge sees it: the quote supports its statement. */
const SUPPORTS: JevAsker & { asked: number } = {
  asked: 0,
  ask() {
    SUPPORTS.asked += 1;
    return Promise.resolve({ ok: true, scores: [0.97], usage: { calls: 1, unmeteredCalls: 0, inputTokens: 40, outputTokens: 1 } });
  },
};

/** The subscription runner's model: one rule quoting Anna's segment. */
function model(segment: number): ExtractionModel & { calls: number } {
  const m = {
    calls: 0,
    complete() {
      m.calls += 1;
      const entry = {
        kind: "rule",
        statement: STATEMENT,
        segment,
        quote: QUOTE,
        relations: [],
        keywords: ["haken", "lieferzeit"],
        valid_from: null,
        valid_until: null,
        supersedes: null,
        corroborates: [],
        answers: [],
        motivated_by: [],
        fulfils: [],
        reading: READING,
        details: null,
      };
      return Promise.resolve({ text: JSON.stringify({ nothing_found: false, entries: [entry], new_entities: [] }), usage: { input_tokens: 900, output_tokens: 150, cost_usd: null } });
    },
  };
  return m;
}

async function stack(): Promise<Stack> {
  const base = validConfig();
  const fake = fakeJamie();
  fake.list(() => answerOf(recording("jamie-list.json")));
  fake.meeting(MEETING_ID, () => answerOf(meetingAnswer()));
  const s = await startStack("dev-token", {
    now: () => NOW,
    asker: SUPPORTS,
    feederFetch: fake.fetch,
    env: { ...FEEDER_ENV, TYPESAFE_API_KEY: "t".repeat(40) },
    config: {
      feeders: [jamieFeeder()],
      scopes: [{ name: "acme", providers_allowed: ["local", "typesafe", "anthropic"], reranker: true }],
      search: { ...(base.search as object), reranker: { enabled: true } },
      approval: { mode: "manual", scopes: { acme: { mode: "autonomous", internal_participants: ["anna.beispiel@example.org"] } } },
      memory: { extraction: { enabled: true, runner: "external", provider: "anthropic", model: "claude-test", price: { input_usd_per_mtok: 3, output_usd_per_mtok: 15 } }, scopes: { acme: { jev_uses: ["support"] } } },
      limits: { requests_per_minute: 1000, decisions_per_minute: 100 },
    },
  });
  stacks.push(s);
  return s;
}

async function grant(s: Stack, rights: string[]): Promise<string> {
  const answer = await s.ops("/ops/grants", { kind: "service", auth: "bearer", scopes: ["acme"], rights });
  expect(answer.status).toBe(201);
  return String((await json(answer)).token);
}

async function deliver(s: Stack): Promise<void> {
  const raw = recording("jamie-delivery.json");
  const t = String(Math.floor(NOW.getTime() / 1000));
  const signature = createHmac("sha256", WEBHOOK_SECRET).update(`${t}.${raw}`).digest("hex");
  const response = await s.app.request("/v1/events/jamie/jamie-one", {
    method: "POST",
    headers: { "content-type": "application/json", "x-jamie-signature": `t=${t},v0=${signature}`, "jamie-delivery": "delivery-1", "jamie-event": "meeting.completed" },
    body: raw,
  });
  expect(response.status).toBe(202);
}

function segmentOf(s: Stack, quote: string): number {
  const db = new Database(`${String(s.env.GROUNDNOTE_DATA_DIR)}/scopes/acme.sqlite`, { readonly: true });
  try {
    const row = db.prepare("SELECT n FROM source_segment WHERE source_id = ? AND instr(text, ?) > 0").get(SOURCE, quote) as { n: number } | undefined;
    if (row === undefined) throw new Error("the recorded meeting no longer holds the quote");
    return row.n;
  } finally {
    db.close();
  }
}

describe("E2E memory: source → proposal → quote support → autonomous adoption → search → knowledge page", () => {
  it("runs the whole chain through the real routes; the one proposal of the run is adopted without a person", async () => {
    const s = await stack();
    expect((await s.ops("/ops/scopes", { name: "acme" })).status).toBe(201);
    const identity = String(s.env.GROUNDNOTE_DEV_IDENTITY);
    expect((await s.ops("/ops/grants", { kind: "person", email: identity, scopes: ["acme"], rights: ["read", "decide"] })).status).toBe(201);
    const runnerToken = await grant(s, ["extract"]);
    const reader = await grant(s, ["read"]);

    // 1. The meeting comes in through the feeder; the listener queues its extraction job with it.
    await deliver(s);
    await s.feeders.tick();
    expect(await json(await s.opsGet("/ops/extraction/acme"))).toMatchObject({ enabled: true, states: { queued: 1 } });

    // 2. The subscription runner claims the job over HTTP and delivers; the extractor proposes.
    const m = model(segmentOf(s, QUOTE));
    const viaApp = (input: string | URL | Request, init?: RequestInit): Promise<Response> => Promise.resolve(s.app.request(input instanceof Request ? input : input.toString(), init));
    const runner = new ModelRunner({ jobs: new HttpJobSource("http://groundnote.test", { kind: "bearer", token: runnerToken }, viaApp), model: m, scopes: ["acme"], name: "external", log: jsonLogger(() => undefined) });
    expect(await runner.tick(2)).toBe(1);
    const proposals = async () => (await json(await s.app.request("/v1/proposals?scope=acme", { headers: { authorization: `Bearer ${reader}` } }))).proposals as unknown[];
    expect(await proposals()).toHaveLength(1);

    // 3. It waits for its quote support; the memory pass asks JEV and the policy adopts it on its own.
    await s.memory.kick("acme");
    expect(SUPPORTS.asked).toBeGreaterThan(0);
    expect(await proposals()).toEqual([]);

    // 4. Search finds it, with the reading fields of the memory phase.
    const searched = await s.app.request("/v1/search", {
      method: "POST",
      headers: { authorization: `Bearer ${reader}`, "content-type": "application/json" },
      body: JSON.stringify({ scopes: ["acme"], text: "Lieferzeit schwarze Haken", purpose: "lookup" }),
    });
    expect(searched.status).toBe(200);
    const answer = await json(searched);
    const heads = (answer.bundles as { head: Record<string, unknown> }[]).map((b) => b.head);
    const head = heads.find((h) => h.title === STATEMENT);
    expect(head).toMatchObject({ kind: "rule", status: "confirmed", adoption: { kind: "auto" }, evidence: { sources: 1, channels: ["jamie"], confirmed_by: "policy" } });
    expect(head?.why_found).toEqual(expect.stringContaining("lieferzeit"));
    for (const field of ["coverage", "not_connected", "live"]) expect(answer).toHaveProperty(field);

    // 5. The knowledge page of the scope opens for a person.
    const login = await s.app.request("/approval/login", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token: String(s.env.GROUNDNOTE_DEV_APPROVAL_TOKEN) }).toString(),
    });
    const cookie = login.headers.get("set-cookie")?.split(";")[0] ?? "";
    const page = await s.app.request("/approval/knowledge?scope=acme", { headers: { cookie } });
    expect(page.status).toBe(200);

    // Autonomy of the simulation: adopted without a person over all proposals of the run.
    const db = new Database(`${String(s.env.GROUNDNOTE_DATA_DIR)}/scopes/acme.sqlite`, { readonly: true });
    const counts = db.prepare("SELECT count(*) AS proposed, sum(CASE WHEN status = 'confirmed' THEN 1 ELSE 0 END) AS auto FROM current_version").get() as { proposed: number; auto: number };
    db.close();
    expect(counts).toEqual({ proposed: 1, auto: 1 });
  });
});
