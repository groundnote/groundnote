import { createHmac } from "node:crypto";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { afterEach, describe, expect, it } from "vitest";
import type { Provenance } from "../../src/domain/provenance.js";
import { runCli } from "../../src/ops/cli-run.js";
import { CompactSearchResponse } from "../../src/search/schemas.js";
import { NOW } from "../support/db.js";
import { API_KEY, FEEDER_ENV, fakeJamie, jamieFeeder, json, MEETING_ID, meetingAnswer, recording, WEBHOOK_SECRET, type FakeJamie } from "../support/feeders.js";
import { AUD, callTool, decisionForm, mcpClient, PUBLIC_URL, startStack, structured, type Stack } from "./stack.js";

/** Docs/feeders.md §20, S6: the correction of a speaker's name, from the provider's webhook to what an agent reads. */

const ANNA = "pruefer@example.org";
const SOURCE = `jamie:${MEETING_ID}`;
const RULE = "acme-0001";
const HOUR = 60 * 60 * 1000;
const WRONG = "Bert Muster - Firma Muster";
const RIGHT = "Anna Beispiel";
const QUOTE = "Bei den schwarzen Haken bitte immer erst die Lieferzeit abfragen.";
const STATEMENT = "Vor Bestellungen schwarzer Haken die Lieferzeit abfragen.";
/** Sensitive for an external speaker, so mode A only adopts it once the speaker is internal (approval-modes.md). */
const PRICING = "Rabatt auf schwarze Haken nur nach Rücksprache geben.";
const SEARCH_TEXT = "schwarze Haken";
/** The recording is the corrected meeting; the provider first served the same blocks under the wrong name. */
const RIGHT_TRANSCRIPT = String(meetingField("transcript"));
const WRONG_TRANSCRIPT = RIGHT_TRANSCRIPT.replace(`${RIGHT}\n\n###### 00:05`, `${WRONG}\n\n###### 00:05`);
const OTHER_TEXT_TRANSCRIPT = RIGHT_TRANSCRIPT.replace(QUOTE, "Das Thema verschieben wir auf die nächste Woche, sagte jemand.");
/** The mark of a statement a person confirmed (src/security/untrusted.ts, kind human-confirmed). */
const humanConfirmed = (version: number): RegExp => new RegExp(`gn:[0-9a-f]+ confirmed ref=rule/${RULE}@${String(version)}`);

function meetingField(name: string): unknown {
  return (JSON.parse(meetingAnswer()) as { result: { data: { json: Record<string, unknown> } } }).result.data.json[name];
}

const stacks: Stack[] = [];
const clients: Client[] = [];
afterEach(async () => {
  for (const c of clients.splice(0)) await c.close();
  for (const s of stacks.splice(0)) await s.close();
});

interface World {
  stack: Stack;
  fake: FakeJamie;
  advance(ms: number): void;
  /** A client with a JWT of the current clock: Access tokens live for five minutes, and the clock moves. */
  mcp(): Promise<Client>;
  approval(): Promise<Record<string, string>>;
  api(): Promise<Record<string, string>>;
  serve(transcript: string): void;
}

async function world(approval?: Record<string, unknown>): Promise<World> {
  let now = NOW;
  const fake = fakeJamie();
  const stack = await startStack("cloudflare-access", {
    now: () => now,
    feederFetch: fake.fetch,
    env: FEEDER_ENV,
    config: { feeders: [jamieFeeder()], ...(approval === undefined ? {} : { approval }) },
  });
  stacks.push(stack);
  expect((await stack.ops("/ops/scopes", { name: "acme" })).status).toBe(201);
  expect((await stack.ops("/ops/grants", { kind: "person", email: ANNA, scopes: ["acme"], rights: ["read", "propose", "decide"] })).status).toBe(201);
  fake.list(() => json(recording("jamie-list.json")));
  const w: World = {
    stack,
    fake,
    advance: (ms) => {
      now = new Date(now.getTime() + ms);
    },
    mcp: async () => {
      const client = await mcpClient(stack.app, { "cf-access-jwt-assertion": await stack.sign(ANNA, AUD.mcp) });
      clients.push(client);
      return client;
    },
    approval: async () => ({ "cf-access-jwt-assertion": await stack.sign(ANNA, AUD.approval) }),
    api: async () => ({ "cf-access-jwt-assertion": await stack.sign(ANNA, AUD.api) }),
    serve: (transcript) => {
      fake.meeting(MEETING_ID, () => json(meetingAnswer({ transcript })));
    },
  };
  return w;
}

/** Jamie's delivery as sent: the recording's bytes, signed as §8.1 checks them. */
async function deliver(w: World, at: Date): Promise<void> {
  const raw = recording("jamie-delivery.json");
  const t = String(Math.floor(at.getTime() / 1000));
  const signature = createHmac("sha256", WEBHOOK_SECRET).update(`${t}.${raw}`).digest("hex");
  const response = await w.stack.app.request("/v1/events/jamie/jamie-one", {
    method: "POST",
    headers: { "content-type": "application/json", "x-jamie-signature": `t=${t},v0=${signature}`, "jamie-delivery": "delivery-1", "jamie-event": "meeting.completed" },
    body: raw,
  });
  expect(response.status).toBe(202);
}

/** The meeting arrives by webhook and worker, under the wrong name. */
async function capturedWithWrongName(w: World): Promise<void> {
  w.serve(WRONG_TRANSCRIPT);
  await deliver(w, NOW);
  expect(w.fake.calls).toEqual([]);
  await w.stack.feeders.tick();
  expect(w.fake.calls.map((c) => c.procedure)).toEqual(["meetings.list", "meetings.get"]);
  expect(w.fake.calls.every((c) => new Headers(c.init.headers).get("x-api-key") === API_KEY)).toBe(true);
  expect(w.stack.feeders.status().feeders[0]?.jobs).toEqual({ stored: 1 });
}

async function propose(w: World, statement = STATEMENT): Promise<Record<string, unknown>> {
  const result = await callTool(await w.mcp(), "propose_rule", {
    scope: "acme",
    kind: "rule",
    statement,
    source: { kind: "jamie", id: SOURCE, quote: QUOTE, timestamp_s: 5, link: null },
    said_at: "2026-11-05T09:00:05Z",
    speaker: WRONG,
    relations: [],
    keywords: ["Haken"],
    valid_from: "2026-11-05",
    supersedes: null,
  });
  expect(result.isError).not.toBe(true);
  return structured(result);
}

/** A person opens the rule's page and presses the button that page offers. */
async function confirmByPerson(w: World): Promise<void> {
  const credentials = await w.approval();
  const page = await w.stack.app.request(`/approval/rules/${RULE}`, { headers: credentials });
  expect(page.status).toBe(200);
  const form = decisionForm(await page.text(), "confirm");
  const response = await w.stack.app.request(form.action, {
    method: "POST",
    headers: { ...credentials, "content-type": "application/x-www-form-urlencoded", origin: PUBLIC_URL },
    body: new URLSearchParams(form.fields).toString(),
  });
  expect(response.status).toBe(303);
}

/** Webhook, worker, verbatim proposal, a person's confirmation: the rule at version 2, the source at version 1. */
async function confirmedUnderWrongName(w: World): Promise<void> {
  await capturedWithWrongName(w);
  expect(await propose(w)).toMatchObject({ ref: `rule/${RULE}@1`, status: "proposed" });
  await confirmByPerson(w);
}

/** The watch's first check: two hours after the store, one look at the meeting and no list. */
async function nextWatchCheck(w: World): Promise<void> {
  const before = w.fake.calls.length;
  w.advance(2 * HOUR);
  await w.stack.feeders.tick();
  expect(w.fake.calls.slice(before).map((c) => c.procedure)).toEqual(["meetings.get"]);
}

interface Read {
  structured: Record<string, unknown>;
  text: string;
}

async function readRule(w: World, ref = `rule/${RULE}`): Promise<Read> {
  const result = await callTool(await w.mcp(), "read_rule", { ref });
  expect(result.isError).not.toBe(true);
  return { structured: structured(result), text: (result.content[0] as { text: string }).text };
}

function statusOf(read: Read): unknown {
  return ((read.structured.versions as { status: string }[]).at(-1) as { status: string }).status;
}

async function openProposals(w: World): Promise<string[]> {
  const answer = structured(await callTool(await w.mcp(), "open_proposals", { scope: "acme" }));
  return (answer.proposals as { ref: string }[]).map((p) => p.ref);
}

async function searchHeads(w: World, extra: { include_proposals?: boolean } = {}): Promise<string[]> {
  const result = await callTool(await w.mcp(), "search_rules", { scopes: ["acme"], text: SEARCH_TEXT, ...extra });
  expect(result.isError).not.toBe(true);
  return CompactSearchResponse.parse(structured(result)).bundles.map((b) => b.head.ref);
}

async function provenanceOf(w: World, version?: number): Promise<Provenance> {
  const query = version === undefined ? "" : `?version=${String(version)}`;
  const response = await w.stack.app.request(`/v1/provenance/${RULE}${query}`, { headers: await w.api() });
  expect(response.status).toBe(200);
  return (await response.json()) as Provenance;
}

function quotedLabel(provenance: Provenance): string | null | undefined {
  return provenance.segments?.find((s) => s.text.includes(QUOTE))?.speaker;
}

async function exceptionsPage(w: World): Promise<string> {
  const response = await w.stack.app.request("/approval/exceptions?scope=acme", { headers: await w.approval() });
  expect(response.status).toBe(200);
  return response.text();
}

interface CliRun {
  code: number;
  out: string;
  err: string;
}

/** `groundnote sources refresh` over the real ops socket; a fetch here would be a bug, the ops route does the work. */
async function groundnote(w: World, ...argv: string[]): Promise<CliRun> {
  const run: CliRun = { code: -1, out: "", err: "" };
  run.code = await runCli(argv, {
    env: w.stack.env,
    stdout: (t) => {
      run.out += t;
    },
    stderr: (t) => {
      run.err += t;
    },
    serve: () => Promise.reject(new Error("no serve in this test")),
    fetch: () => Promise.reject(new Error("the refresh goes over the ops socket")),
  });
  return run;
}

describe("E2E feeders: the corrected speaker (§20, S6)", () => {
  it("a person confirmed the rule, the recording gets the right name: same status, no new decision, new speaker, both names kept", async () => {
    const w = await world();
    await confirmedUnderWrongName(w);
    const confirmed = await readRule(w);
    expect(statusOf(confirmed)).toBe("confirmed");
    expect(confirmed.text).toMatch(humanConfirmed(2));
    expect(quotedLabel(await provenanceOf(w))).toBe(WRONG);
    expect((await provenanceOf(w)).source).toMatchObject({ version: 1, current_version: 1, quote_state: "found" });

    // The recording now has the right name, and nothing reads it before the watch is due.
    w.serve(RIGHT_TRANSCRIPT);
    const calls = w.fake.calls.length;
    w.advance(2 * HOUR - 1000);
    await w.stack.feeders.tick();
    expect(w.fake.calls).toHaveLength(calls);
    expect((await readRule(w)).structured.versions).toHaveLength(2);

    w.advance(1000);
    await w.stack.feeders.tick();
    expect(w.fake.calls.slice(calls).map((c) => c.procedure)).toEqual(["meetings.get"]);

    const read = await readRule(w);
    expect(read.structured.bundle).toMatchObject({ head: { ref: `rule/${RULE}@3`, status: "confirmed", speaker: RIGHT } });
    expect(read.structured.versions).toMatchObject([
      { version: 1, status: "proposed", speaker: WRONG },
      { version: 2, status: "confirmed", speaker: WRONG },
      { version: 3, status: "confirmed", speaker: RIGHT, reason: "source-refresh:speaker" },
    ]);
    expect(read.structured.decisions).toEqual(confirmed.structured.decisions);
    expect(read.structured.decisions).toMatchObject([{ kind: "confirm", origin: "grant", version: 1, new_version: 2 }]);
    expect(await openProposals(w)).toEqual([]);
    expect(read.text).toMatch(humanConfirmed(3));
    expect(read.text).not.toContain("auto-adopted");
    expect(await searchHeads(w)).toEqual([`rule/${RULE}@3`]);

    const current = await provenanceOf(w);
    expect(current.source).toMatchObject({ id: SOURCE, version: 2, current_version: 2, quote_state: "found" });
    expect(quotedLabel(current)).toBe(RIGHT);
    const before = await provenanceOf(w, 2);
    expect(before.source).toMatchObject({ version: 1, current_version: 2, quote_state: "found" });
    expect(quotedLabel(before)).toBe(WRONG);

    // The MCP tool an agent uses says the same as the route.
    const viaMcp = structured(await callTool(await w.mcp(), "provenance", { ref: `rule/${RULE}` }));
    expect(viaMcp).toMatchObject({ ref: `rule/${RULE}@3`, source: { version: 2, current_version: 2, quote_state: "found" } });

    // The next tick has nothing to do: the watch stepped on to 24 h.
    const settled = w.fake.calls.length;
    await w.stack.feeders.tick();
    expect(w.fake.calls).toHaveLength(settled);
  });

  it("the old version stays readable through provenance, and the source route opens to no grant", async () => {
    const w = await world();
    await confirmedUnderWrongName(w);
    w.serve(RIGHT_TRANSCRIPT);
    await nextWatchCheck(w);
    expect(quotedLabel(await provenanceOf(w, 2))).toBe(WRONG);
    expect(quotedLabel(await provenanceOf(w))).toBe(RIGHT);
    const response = await w.stack.app.request(`/v1/sources/${encodeURIComponent(SOURCE)}?scope=acme&version=1&include=text`, { headers: await w.api() });
    expect(response.status).toBe(404);
  });

  it("the text changed so the quote is gone: back to review, off search, the decision untouched", async () => {
    const w = await world();
    await confirmedUnderWrongName(w);
    const confirmed = await readRule(w);
    expect(await searchHeads(w)).toEqual([`rule/${RULE}@2`]);

    w.serve(OTHER_TEXT_TRANSCRIPT);
    await nextWatchCheck(w);

    const read = await readRule(w);
    expect(read.structured.versions).toMatchObject([
      { version: 1, status: "proposed" },
      { version: 2, status: "confirmed" },
      { version: 3, status: "proposed", speaker: WRONG, reason: "source-refresh:quote-lost" },
    ]);
    expect(read.structured.decisions).toEqual(confirmed.structured.decisions);
    expect(read.text).not.toMatch(humanConfirmed(3));
    expect(await searchHeads(w)).toEqual([]);
    // the default view holds a head whose quote is lost (§17.2); asked for explicitly it comes back as a proposal
    expect(await searchHeads(w, { include_proposals: true })).toEqual([`rule/${RULE}@3`]);
    expect(await openProposals(w)).toEqual([`rule/${RULE}@3`]);
    expect((await provenanceOf(w)).source).toMatchObject({ version: 2, current_version: 2, quote_state: "lost" });

    const page = await w.stack.app.request(`/approval/rules/${RULE}`, { headers: await w.approval() });
    expect(await page.text()).toContain("quote-lost");
  });

  it("the meeting is gone at the provider (the measured 403): a notice on the exceptions page, nothing removed, the rule stands", async () => {
    const w = await world();
    await confirmedUnderWrongName(w);
    const confirmed = await readRule(w);
    expect(await exceptionsPage(w)).toContain("Nothing happened to a source at its provider.");

    w.fake.meeting(MEETING_ID, () => json(recording("jamie-meeting-denied.json"), 403));
    await nextWatchCheck(w);

    const page = await exceptionsPage(w);
    expect([...page.matchAll(/data-source-event="([a-z-]+)"/g)].map((m) => m[1])).toEqual(["deleted-upstream"]);
    expect(page).toContain("is deleted or no longer accessible at the provider");
    expect(page).toContain("Nothing was removed; use redaction to remove.");
    expect(page).toMatch(/1 rule/);

    const read = await readRule(w);
    expect(read.structured).toEqual(confirmed.structured);
    expect(read.text).toMatch(humanConfirmed(2));
    expect(await searchHeads(w)).toEqual([`rule/${RULE}@2`]);
    expect(await openProposals(w)).toEqual([]);
    const provenance = await provenanceOf(w);
    expect(provenance.source).toMatchObject({ id: SOURCE, version: 1, current_version: 1, quote_state: "found" });
    expect(quotedLabel(provenance)).toBe(WRONG);
    expect(w.stack.feeders.status().feeders[0]?.watches).toMatchObject({ deleted: 1 });
    expect(w.stack.feeders.status().feeders[0]?.jobs).toEqual({ stored: 1 });
  });

  it("groundnote sources refresh names the changes and the rules they touched, at once and without the watch", async () => {
    const w = await world();
    await confirmedUnderWrongName(w);

    const unchanged = await groundnote(w, "sources", "refresh", SOURCE, "--scope", "acme", "--json");
    expect(unchanged).toMatchObject({ code: 0, err: "" });
    expect(JSON.parse(unchanged.out)).toEqual({ source: SOURCE, version_before: 1, version_after: 1, upstream: "ok", changes: [], rules: [] });

    w.serve(RIGHT_TRANSCRIPT);
    const refreshed = await groundnote(w, "sources", "refresh", SOURCE, "--scope", "acme", "--json");
    expect(refreshed).toMatchObject({ code: 0, err: "" });
    expect(JSON.parse(refreshed.out)).toEqual({
      source: SOURCE,
      version_before: 1,
      version_after: 2,
      upstream: "ok",
      changes: ["speakers"],
      rules: [{ ref: `rule/${RULE}@3`, action: "speaker-updated" }],
    });
    expect((await readRule(w)).structured.bundle).toMatchObject({ head: { status: "confirmed", speaker: RIGHT } });

    w.serve(OTHER_TEXT_TRANSCRIPT);
    const human = await groundnote(w, "sources", "refresh", SOURCE, "--scope", "acme");
    expect(human).toMatchObject({ code: 0, out: "" });
    expect(human.err).toMatch(/changes\[0\]:\n⟪gn:[0-9a-f]+ untrusted source=response⟫text⟪/);
    expect(human.err).toContain(`rules[0].ref: rule/${RULE}@4`);
    expect(human.err).toMatch(new RegExp(`rules\\[0\\]\\.action:\\n⟪gn:[0-9a-f]+ untrusted source=rule/${RULE}@4⟫quote-lost⟪`));

    w.fake.meeting(MEETING_ID, () => json(recording("jamie-meeting-denied.json"), 403));
    const gone = await groundnote(w, "sources", "refresh", SOURCE, "--scope", "acme", "--json");
    expect(gone.code).toBe(0);
    expect(JSON.parse(gone.out)).toMatchObject({ upstream: "deleted", version_before: 3, version_after: 3, changes: [], rules: [] });
  });

  it("mode A with the corrected speaker's address listed: the open proposal is adopted on the correction", async () => {
    const w = await world({ mode: "manual", scopes: { acme: { mode: "autonomous", internal_participants: ["anna.beispiel@example.org"] } } });
    await capturedWithWrongName(w);
    expect(await propose(w, PRICING)).toMatchObject({ ref: `rule/${RULE}@1`, status: "proposed" });
    expect(await openProposals(w)).toEqual([`rule/${RULE}@1`]);
    expect((await readRule(w)).structured.classification).toMatchObject({ outcome: "review", mode: "autonomous", reasons: ["external-sensitive"] });

    w.serve(RIGHT_TRANSCRIPT);
    await nextWatchCheck(w);

    const read = await readRule(w);
    expect(read.structured.versions).toMatchObject([
      { version: 1, status: "proposed", speaker: WRONG },
      { version: 2, status: "proposed", speaker: RIGHT, reason: "source-refresh:speaker" },
      { version: 3, status: "confirmed", speaker: RIGHT },
    ]);
    expect(read.structured.decisions).toMatchObject([{ kind: "confirm", origin: "auto", version: 2, new_version: 3 }]);
    expect(read.text).toContain("auto-adopted");
    expect(read.text).not.toMatch(humanConfirmed(3));
    expect(await openProposals(w)).toEqual([]);
    expect(await searchHeads(w)).toEqual([`rule/${RULE}@3`]);
  });

  it("mode A without the address listed: the same correction leaves it open for a person", async () => {
    const w = await world({ mode: "manual", scopes: { acme: { mode: "autonomous", internal_participants: ["andere.person@example.org"] } } });
    await capturedWithWrongName(w);
    await propose(w, PRICING);

    w.serve(RIGHT_TRANSCRIPT);
    await nextWatchCheck(w);

    const read = await readRule(w);
    expect(read.structured.versions).toMatchObject([
      { version: 1, status: "proposed", speaker: WRONG },
      { version: 2, status: "proposed", speaker: RIGHT, reason: "source-refresh:speaker" },
    ]);
    expect(read.structured.decisions).toEqual([]);
    expect(await openProposals(w)).toEqual([`rule/${RULE}@2`]);
    // The corrected speaker is not an internal participant, so `external-sensitive` keeps it open. Since E-008 the default
    // view shows that exception, marked as a hint with it named; no source check holds it (the quote and speaker stand).
    expect(read.structured.classification).toMatchObject({ outcome: "review", reasons: ["external-sensitive"] });
    const found = CompactSearchResponse.parse(structured(await callTool(await w.mcp(), "search_rules", { scopes: ["acme"], text: SEARCH_TEXT })));
    expect(found.bundles.map((b) => [b.head.ref, "trust" in b.head ? b.head.trust : null])).toEqual([
      [`rule/${RULE}@2`, { level: "unconfirmed", basis: null, conflicts: [], exceptions: ["external-sensitive"] }],
    ]);
    expect(await searchHeads(w, { include_proposals: false })).toEqual([]);
  });
});
