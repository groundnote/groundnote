import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseConfig } from "../../src/config/file.js";
import { MAX_OPEN_PROPOSALS_PER_SOURCE, propose } from "../../src/domain/proposals.js";
import { ProposalRequest } from "../../src/domain/proposal-schemas.js";
import { searchSettings } from "../../src/domain/rules.js";
import { mailRequest } from "../domain/sources-fixtures.js";
import { callTool, mcpClient, structured } from "../e2e/stack.js";
import { validConfig } from "../support/config.js";
import { expectWithinLimit, logged, median, referenceRuns, timing } from "../support/reference.js";
import { accessApp, AUD, body, type AppFixture } from "./fixture.js";
import { proposalBody, serviceBearer } from "./proposal-fixtures.js";

/**
 * What a full bucket of quote probes against the largest source costs everybody else. All requests
 * run in this one process, so a probe that blocks the event loop delays the search behind it, as it
 * would on a server: `grant_requests_per_minute` stays at its default of 600, sent without a pause.
 */
const PROBES = 600;
const SEARCH_EVERY = 50;
const SEARCH_LIMIT_MS = 500;
/** The first probes run one at a time, for a price per probe; the rest in parallel, as a burst would. */
const TIMED_PROBES = 60;
const PARALLEL_PROBES = 4;
/** A search arrives this long after a probe was sent, by when the probe holds the event loop. */
const SEARCH_ARRIVES_AFTER_MS = 2;
const TEST_TIMEOUT_MS = 600_000;

const MAIL_ID = "mail:<abc@example.org>";
const CHAT_ID = "chat:19.load:d1";
const SEGMENT_CHARS = 9000;
const JAMIE_ID = "jamie:load";
/** Fills 2 MiB, the most a chat day holds, in what a chat message is. */
const DAY_SEGMENTS = 20_000;
/** A quote is at most this long; whatever else a probe normalizes is the stored text again. */
const MAX_PROBE_NORMALIZED = 8 * 1024;
const PROBER = "probe@example.org";
const MAX_QUOTE_CHARS = 2000;

/** Exactly one byte under the limit of `POST /v1/sources`. */
const TEXT_BYTES = parseConfig(validConfig()).limits.source_max_bytes - 1;

const WORDS = [
  "Haken", "Lieferzeit", "Bestellung", "schwarzen", "abfragen", "Prüfung", "Rückfrage", "Größe", "immer", "erst", "bitte", "Angebot",
  "Montage", "Wärmepumpe", "Termin", "Kunde", "Lager", "Preis", "nächste", "Woche", "wir", "müssen", "den", "die", "für", "über",
];

/** A linear congruence, so a run is the same text every time. */
function wordStream(): () => string {
  let state = 42;
  return () => {
    state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
    return WORDS[Math.floor(state / 65_536) % WORDS.length] ?? "Haken";
  };
}

function mailLikeText(bytes: number): string {
  const next = wordStream();
  const parts: string[] = [];
  let used = 0;
  for (let n = 1; ; n++) {
    const word = next() + (n % 12 === 0 ? ".\n" : " ");
    const size = Buffer.byteLength(word, "utf8");
    if (used + size > bytes) break;
    parts.push(word);
    used += size;
  }
  return parts.join("") + ".".repeat(bytes - used);
}

/** A passage from the part the diagnosis reads, wrong by one word in its middle: what guessing at a text looks like. */
function nearMiss(text: string): string {
  const words = text.split(/\s+/u).slice(1000, 1200);
  words[100] = "Nirgendwort";
  const quote = words.join(" ");
  expect(quote.length).toBeLessThanOrEqual(MAX_QUOTE_CHARS);
  return quote;
}

/** Every line ends in a hyphen or starts with a mail marker, so text and quote each have two readings. */
const PUNCTUATED = `ab,cd;ef:gh!ij?kl-\nmn.op-\n> qr«st»uv—wx/yz\n`;

function punctuatedText(bytes: number): string {
  const unit = Buffer.byteLength(PUNCTUATED, "utf8");
  return PUNCTUATED.repeat(Math.floor(bytes / unit)) + ".".repeat(bytes % unit);
}

const periods = (chars: number): number => Math.floor(chars / PUNCTUATED.length);

interface Sample {
  name: string;
  text: string;
  /** Sent in turn. */
  quotes: readonly string[];
  /** A word of the text, so the search has a hit to build; a run of one letter holds none to index by. */
  search: string;
  kind: "mail" | "chat";
  id: string;
  request: (text: string) => unknown;
}

function daySegments(text: string): { start_s: number; speaker: string; text: string }[] {
  const pieces = text.match(new RegExp(`[\\s\\S]{1,${String(SEGMENT_CHARS)}}(?=\\s|$)|\\S+`, "gu")) ?? [];
  return pieces.map((piece, n) => ({ start_s: n, speaker: n % 2 === 0 ? "Anna" : "Bob", text: piece.trim() === "" ? "." : piece }));
}

/** A chat day of the same text, cut into what a message can hold. */
function chatDayRequest(text: string): unknown {
  return {
    scope: "acme",
    source: { kind: "chat", id: CHAT_ID, title: "Chat", occurred_at: "2026-03-12T09:00:00Z", sender: null, link: null },
    segments: daySegments(text),
    attachments: [],
  };
}

function samples(): Sample[] {
  const mail = mailLikeText(TEXT_BYTES);
  const half = MAX_QUOTE_CHARS / 2;
  const asMail = { kind: "mail", id: MAIL_ID, request: (text: string): unknown => mailRequest({ text, attachments: [] }) } as const;
  return [
    { name: "a chat day of ordinary words", text: mail, quotes: [nearMiss(mail)], search: "Lieferzeit", kind: "chat", id: CHAT_ID, request: chatDayRequest },
    { name: "a mail of ordinary words", text: mail, quotes: [nearMiss(mail)], search: "Lieferzeit", ...asMail },
    {
      name: "a run of one letter",
      text: "a".repeat(TEXT_BYTES),
      quotes: [`${"a".repeat(half - 1)}b${"a".repeat(half)}`, `${"a".repeat(half - 2)}…b…${"a".repeat(half - 2)}`],
      search: "Lieferzeit",
      ...asMail,
    },
    {
      name: "a text of punctuation",
      text: punctuatedText(TEXT_BYTES),
      quotes: [`${PUNCTUATED.repeat(periods(MAX_QUOTE_CHARS - 20))}anders als im Text`],
      search: "ab",
      ...asMail,
    },
  ];
}

const rounded = (ms: number): number => Math.round(ms * 10) / 10;

async function timed<T>(call: () => Promise<T>): Promise<[T, number]> {
  const start = performance.now();
  const result = await call();
  return [result, performance.now() - start];
}

/** CPU time of this thread in ms: the work the event loop did, not the time the thread waited for a core. */
function threadCpuMs(): number {
  const used = process.threadCpuUsage();
  return (used.user + used.system) / 1000;
}

/**
 * The work done before a request that arrives at a set moment is answered. A timer fires late while a
 * probe blocks the event loop, as a socket waits unread; started in a callback, the clock would only run
 * once the loop is free again, the search would overtake the waiting probes, and no block could ever
 * show. Counted in CPU time of this thread, not wall time: under a load above 20 the thread waits for a
 * core, which says nothing about a probe holding the loop and turned this test red on a busy machine.
 * The count starts when the request is sent, `SEARCH_ARRIVES_AFTER_MS` before it arrives, so it can only
 * be larger than the work after the arrival.
 */
function arriving(send: () => Promise<Response>): Promise<[Response, number]> {
  const sent = threadCpuMs();
  return new Promise((resolve, reject) => {
    setTimeout(() => {
      send().then((response) => {
        resolve([response, threadCpuMs() - sent]);
      }, reject);
    }, SEARCH_ARRIVES_AFTER_MS);
  });
}

const fixtures: AppFixture[] = [];
afterEach(() => {
  for (const f of fixtures.splice(0)) f.close();
});

/** Reference runs right before each case; the check takes the second set right after it (test/support/reference.ts). */
let before: number[] = [];
beforeEach(() => {
  before = referenceRuns(threadCpuMs);
});

interface Parties {
  f: AppFixture;
  /** The grant that probes, the same one on both ways in, so both draw on its one bucket. */
  prober: Record<string, string>;
  /** Stores the mail: the prober itself without `read`, or the prober could test no quote at all. */
  feeder: Record<string, string>;
  /** Another grant, the one a probe must not hold up. */
  reader: Record<string, string>;
}

async function parties(canRead: boolean): Promise<Parties> {
  const f = await accessApp(["acme"], { config: { limits: { requests_per_minute: 100_000 } } });
  fixtures.push(f);
  f.person(PROBER, ["acme"], canRead ? ["read", "propose"] : ["propose"]);
  const prober = { "cf-access-jwt-assertion": await f.sign({ email: PROBER }, { aud: AUD.api }) };
  const feeder = canRead ? { authorization: `Bearer ${serviceBearer(f, ["acme"], ["propose"]).token}` } : prober;
  return { f, prober, feeder, reader: { authorization: `Bearer ${serviceBearer(f, ["acme"], ["read"]).token}` } };
}

function post(f: AppFixture, path: string, headers: Record<string, string>, payload: unknown): Promise<Response> {
  return Promise.resolve(f.app.request(path, { method: "POST", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify(payload) }));
}

/** One serial per case, so no case rides on the scan memo a case before it filled: every run starts cold. */
let textSerial = 0;

function coldText(text: string): string {
  textSerial += 1;
  const head = textSerial.toString(36).padStart(4, "0");
  return `${head}${text.slice(head.length)}`;
}

describe.each(samples())("600 quote probes on $name", (sample) => {
  it.each([
    ["without read, on its own source", false],
    ["with read, on a foreign source", true],
  ])(
    "keep a search of another grant under the limit: a grant %s",
    async (grant, canRead) => {
      const text = coldText(sample.text);
      expect(Buffer.byteLength(text, "utf8")).toBe(TEXT_BYTES);
      const { f, prober, feeder, reader } = await parties(canRead);
      const [stored, storeMs] = await timed(() => post(f, "/v1/sources", feeder, sample.request(text)));
      expect(stored.status).toBe(201);

      const client = await mcpClient(f.app, { "cf-access-jwt-assertion": await f.sign({ email: PROBER }, { aud: AUD.mcp }) });
      const payload = (n: number): Record<string, unknown> =>
        proposalBody({ source: { kind: sample.kind, id: sample.id, quote: sample.quotes[n % sample.quotes.length] } });

      const restProbe = async (n: number): Promise<unknown> => (await body(await post(f, "/v1/proposals", prober, payload(n)))).error;
      const mcpProbe = async (n: number): Promise<unknown> => structured(await callTool(client, "propose_rule", payload(n))).error;

      const answers = new Map<unknown, number>();
      const searches: Promise<[Response, number]>[] = [];
      const probed = async (n: number, probe: (n: number) => Promise<unknown>): Promise<void> => {
        const sent = probe(n);
        if (n % SEARCH_EVERY === 0) searches.push(arriving(() => post(f, "/v1/search", reader, { scopes: ["acme"], text: sample.search })));
        const answer = await sent;
        answers.set(answer, (answers.get(answer) ?? 0) + 1);
      };

      const probeMs: number[] = [];
      probeMs.push((await timed(() => probed(0, restProbe)))[1]);
      // The first probe fills the scan memo. After it no probe may read the whole text again, however fast the machine.
      const normalize = vi.spyOn(String.prototype, "normalize");
      for (let n = 1; n < TIMED_PROBES; n++) {
        probeMs.push((await timed(() => probed(n, restProbe)))[1]);
      }
      const longest = normalize.mock.contexts.reduce<number>((most, normalized) => Math.max(most, String(normalized).length), 0);
      normalize.mockRestore();
      expect(longest).toBeLessThanOrEqual(MAX_PROBE_NORMALIZED);
      let next = TIMED_PROBES;
      await Promise.all(
        Array.from({ length: PARALLEL_PROBES }, async () => {
          while (next < PROBES) {
            const n = next++;
            await probed(n, n % 2 === 0 ? restProbe : mcpProbe);
          }
        }),
      );
      await client.close();

      const settled = await Promise.all(searches);
      const searchMs = settled.map(([, ms]) => ms);
      const largest = Math.max(...searchMs);
      const hits = await Promise.all(settled.map(async ([response]) => ((await body(response)).bundles as unknown[]).length));
      const limit = timing(largest, threadCpuMs, before);
      console.info(
        `load-probes ${JSON.stringify({
          text: sample.name,
          grant,
          store_ms: rounded(storeMs),
          probe_median_ms: rounded(median(probeMs)),
          probe_max_ms: rounded(Math.max(...probeMs)),
          search_median_ms: rounded(median(searchMs)),
          search_max_ms: rounded(largest),
          ...logged(limit),
          search_max_hits: Math.max(...hits),
        })}`,
      );

      expect(Object.fromEntries(answers)).toEqual({ "quote-not-found": PROBES });
      expect(settled.map(([response]) => response.status)).toEqual(Array.from({ length: PROBES / SEARCH_EVERY }, () => 200));
      expectWithinLimit(limit, SEARCH_LIMIT_MS);
    },
    TEST_TIMEOUT_MS,
  );
});

const JSON_RPC = { accept: "application/json, text/event-stream", "content-type": "application/json" };


/** Runs `busy`, with a search of another grant arriving while it holds the loop; the search's own time. */
async function searchDuring(busy: () => Promise<Response>, f: AppFixture, reader: Record<string, string>, text: string): Promise<{ busy: Response; busyMs: number; searchMs: number }> {
  const search = arriving(() => post(f, "/v1/search", reader, { scopes: ["acme"], text }));
  const [answer, busyMs] = await timed(busy);
  const [response, searchMs] = await search;
  expect(response.status).toBe(200);
  return { busy: answer, busyMs, searchMs };
}

describe("a search of another grant stays under the limit", () => {
  it(
    "while a batch of 10 propose_rule spends its budgets on one letter",
    async () => {
      const { f, feeder, reader } = await parties(true);
      const text = "a".repeat(TEXT_BYTES);
      expect((await post(f, "/v1/sources", feeder, mailRequest({ text, attachments: [] }))).status).toBe(201);
      const quote = `${"a".repeat(999)}b${"a".repeat(1000)}`;
      const mcp = { "cf-access-jwt-assertion": await f.sign({ email: PROBER }, { aud: AUD.mcp }) };
      const entry = (id: number): Record<string, unknown> => ({
        jsonrpc: "2.0",
        id,
        method: "tools/call",
        params: { name: "propose_rule", arguments: proposalBody({ source: { kind: "mail", id: MAIL_ID, quote } }) },
      });
      const batch = (): Promise<Response> =>
        Promise.resolve(f.app.request("/mcp", { method: "POST", headers: { ...mcp, ...JSON_RPC }, body: JSON.stringify(Array.from({ length: 10 }, (_, i) => entry(i + 1))) }));
      const measured = await searchDuring(batch, f, reader, "Lieferzeit");
      const limit = timing(measured.searchMs, threadCpuMs, before);
      console.info(`load-probes ${JSON.stringify({ case: "hostile batch of 10", batch_ms: rounded(measured.busyMs), search_ms: rounded(measured.searchMs), ...logged(limit) })}`);
      expect(measured.busy.status).toBe(200);
      expectWithinLimit(limit, SEARCH_LIMIT_MS);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "while a batch of 10 propose_rule probes the largest mail",
    async () => {
      const { f, feeder, reader } = await parties(true);
      const text = coldText(mailLikeText(TEXT_BYTES));
      expect((await post(f, "/v1/sources", feeder, mailRequest({ text, attachments: [] }))).status).toBe(201);
      const quote = nearMiss(text);
      const mcp = { "cf-access-jwt-assertion": await f.sign({ email: PROBER }, { aud: AUD.mcp }) };
      const entry = (id: number): Record<string, unknown> => ({
        jsonrpc: "2.0",
        id,
        method: "tools/call",
        params: { name: "propose_rule", arguments: proposalBody({ source: { kind: "mail", id: MAIL_ID, quote } }) },
      });
      const batch = (): Promise<Response> =>
        Promise.resolve(f.app.request("/mcp", { method: "POST", headers: { ...mcp, ...JSON_RPC }, body: JSON.stringify(Array.from({ length: 10 }, (_, i) => entry(i + 1))) }));
      const measured = await searchDuring(batch, f, reader, "Lieferzeit");
      const limit = timing(measured.searchMs, threadCpuMs, before);
      console.info(`load-probes ${JSON.stringify({ case: "batch of 10 propose_rule", batch_ms: rounded(measured.busyMs), search_ms: rounded(measured.searchMs), ...logged(limit) })}`);
      expect(measured.busy.status).toBe(200);
      expectWithinLimit(limit, SEARCH_LIMIT_MS);
    },
    TEST_TIMEOUT_MS,
  );

  it.each([
    ["mail", () => mailRequest({ attachments: [] })],
    [
      "chat",
      () => ({
        scope: "acme",
        source: { kind: "chat", id: CHAT_ID, title: "Chat", occurred_at: "2026-03-12T09:00:00Z", sender: null, link: null },
        attachments: [],
      }),
    ],
  ] as const)(
    "while a new %s version walks 100 open proposals",
    async (kind, base) => {
      const { f, feeder, reader } = await parties(true);
      const isMail = kind === "mail";
      const id = isMail ? MAIL_ID : CHAT_ID;
      const text = coldText(mailLikeText(TEXT_BYTES));
      const contentOf = (body: string): Record<string, unknown> => (isMail ? { text: body } : { segments: daySegments(body) });
      expect((await post(f, "/v1/sources", feeder, { ...base(), ...contentOf(text) })).status).toBe(201);

      const settings = searchSettings(parseConfig(validConfig()));
      const db = f.stores.scopes.open("acme");
      const quotes = text.split(/\s+/u).slice(1000, 1000 + MAX_OPEN_PROPOSALS_PER_SOURCE * 8);
      const context = { channel: "api", grantId: "service:load", rights: ["propose"], now: new Date("2026-03-12T10:00:00Z"), publicUrl: "https://notes.example.org", search: settings } as const;
      for (let n = 0; n < MAX_OPEN_PROPOSALS_PER_SOURCE; n++) {
        const quote = quotes.slice(n * 8, n * 8 + 8).join(" ");
        const request = ProposalRequest.parse(proposalBody({ statement: `Fall ${String(n)}: erst die Lieferzeit abfragen.`, source: { kind, id, quote, link: null } })) as ProposalRequest;
        const filed = propose(db, request, context);
        if (!filed.ok) throw new Error(filed.refusal);
      }

      const version = (): Promise<Response> => post(f, "/v1/sources", feeder, { ...base(), ...contentOf(`${text.slice(0, -40)}${"x".repeat(40)}`) });
      const measured = await searchDuring(version, f, reader, "Lieferzeit");
      const limit = timing(measured.searchMs, threadCpuMs, before);
      console.info(`load-probes ${JSON.stringify({ case: `new ${kind} version with 100 open proposals`, refresh_ms: rounded(measured.busyMs), search_ms: rounded(measured.searchMs), ...logged(limit) })}`);
      expect(measured.busy.status).toBe(201);
      expect((await body(measured.busy)).version).toBe(2);
      expectWithinLimit(limit, SEARCH_LIMIT_MS);
    },
    TEST_TIMEOUT_MS,
  );
});

describe("a search of another grant stays under the limit, on spoken sources", () => {
  const ONE_LETTER_QUOTE = `${"a".repeat(999)}b${"a".repeat(1000)}`;
  const AT = 120;
  const spoken = (start_s: number, text: string): { start_s: number; speaker: string; text: string } => ({ start_s, speaker: start_s % 2 === 0 ? "Anna" : "Bob", text });

  function transcript(): { start_s: number; speaker: string; text: string }[] {
    const next = wordStream();
    return Array.from({ length: DAY_SEGMENTS }, (_, n) => spoken(n, Array.from({ length: 9 }, () => next()).join(" ").slice(0, 90)));
  }

  interface Dense {
    segments: { start_s: number; speaker: string; text: string }[];
    quote: (n: number) => string;
    timestamp: (n: number) => number;
  }

  const CASES: readonly (readonly [string, () => Dense])[] = [
    ["segments of one letter, over the bound", () => ({ segments: [spoken(AT, ONE_LETTER_QUOTE), ...Array.from({ length: 200 }, () => spoken(AT, "a".repeat(10_000)))], quote: () => ONE_LETTER_QUOTE, timestamp: () => AT })],
    ["segments of one letter, just under the bound", () => ({ segments: [spoken(AT, ONE_LETTER_QUOTE), ...Array.from({ length: 190 }, () => spoken(AT, "a".repeat(250)))], quote: () => ONE_LETTER_QUOTE, timestamp: () => AT })],
    [
      "a transcript of words, every rule at a window of its own",
      () => {
        const segments = transcript();
        return { segments, quote: (n) => segments[100 + n * 150]?.text ?? "", timestamp: (n) => 100 + n * 150 };
      },
    ],
  ];

  it.each(CASES)(
    "while a new jamie version walks 100 open proposals: %s",
    async (name, dense) => {
      const { f, feeder, reader } = await parties(true);
      const { segments, quote, timestamp } = dense();
      const source = { kind: "jamie", id: JAMIE_ID, title: "Weekly", occurred_at: "2026-03-12T09:00:00Z", sender: null, link: "https://jamie.example/load" };
      expect((await post(f, "/v1/sources", feeder, { scope: "acme", source, segments: [spoken(AT, "Guten Morgen zusammen.")], attachments: [] })).status).toBe(201);
      const db = f.stores.scopes.open("acme");
      const context = { channel: "api", grantId: "service:load", rights: ["propose"], now: new Date("2026-03-12T10:00:00Z"), publicUrl: "https://notes.example.org", search: searchSettings(parseConfig(validConfig())) } as const;
      for (let n = 0; n < MAX_OPEN_PROPOSALS_PER_SOURCE; n++) {
        const cited = { kind: "jamie", id: JAMIE_ID, quote: quote(n), timestamp_s: timestamp(n), link: null };
        const request = ProposalRequest.parse(proposalBody({ statement: `Fall ${String(n)}: erst die Lieferzeit abfragen.`, speaker: null, source: cited })) as ProposalRequest;
        const filed = propose(db, request, context);
        if (!filed.ok) throw new Error(filed.refusal);
      }
      const version = (): Promise<Response> => post(f, "/v1/sources", feeder, { scope: "acme", source, segments, attachments: [] });
      const measured = await searchDuring(version, f, reader, "Lieferzeit");
      const limit = timing(measured.searchMs, threadCpuMs, before);
      console.info(`load-probes ${JSON.stringify({ case: `new jamie version, ${name}`, refresh_ms: rounded(measured.busyMs), search_ms: rounded(measured.searchMs), ...logged(limit) })}`);
      expect(measured.busy.status).toBe(201);
      expectWithinLimit(limit, SEARCH_LIMIT_MS);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "while a batch of 10 right quotes names the speakers on a chat day of 20 000 segments",
    async () => {
      const { f, feeder, reader } = await parties(true);
      const next = wordStream();
      const segments = Array.from({ length: DAY_SEGMENTS }, (_, n) => ({ start_s: n, speaker: n % 2 === 0 ? "Anna" : "Bob", text: Array.from({ length: 10 }, () => next()).join(" ").slice(0, 100) }));
      const source = { kind: "chat", id: CHAT_ID, title: "Chat", occurred_at: "2026-03-12T09:00:00Z", sender: null, link: null };
      const stored = await post(f, "/v1/sources", feeder, { scope: "acme", source, segments, attachments: [] });
      expect(stored.status).toBe(201);
      const mcp = { "cf-access-jwt-assertion": await f.sign({ email: PROBER }, { aud: AUD.mcp }) };
      const entry = (i: number): Record<string, unknown> => ({
        jsonrpc: "2.0",
        id: i + 1,
        method: "tools/call",
        params: { name: "propose_rule", arguments: proposalBody({ statement: `Fall ${String(i)}: erst die Lieferzeit abfragen.`, source: { kind: "chat", id: CHAT_ID, quote: segments[19_000 + i]?.text, link: null } }) },
      });
      const batch = (): Promise<Response> =>
        Promise.resolve(f.app.request("/mcp", { method: "POST", headers: { ...mcp, ...JSON_RPC }, body: JSON.stringify(Array.from({ length: 10 }, (_, i) => entry(i))) }));
      const normalize = vi.spyOn(String.prototype, "normalize");
      const measured = await searchDuring(batch, f, reader, "Lieferzeit");
      const longest = normalize.mock.contexts.reduce<number>((most, normalized) => Math.max(most, String(normalized).length), 0);
      normalize.mockRestore();
      const limit = timing(measured.searchMs, threadCpuMs, before);
      console.info(`load-probes ${JSON.stringify({ case: "batch of 10 right chat quotes", batch_ms: rounded(measured.busyMs), search_ms: rounded(measured.searchMs), ...logged(limit), longest_normalized: longest })}`);
      expect(measured.busy.status).toBe(200);
      expectWithinLimit(limit, SEARCH_LIMIT_MS);
    },
    TEST_TIMEOUT_MS,
  );
});

describe("a text that NFKC lengthens", () => {
  it("is refused: U+FDFA, three bytes, eighteen characters", async () => {
    const { f, feeder } = await parties(true);
    const answer = await post(f, "/v1/sources", feeder, mailRequest({ text: "\uFDFA".repeat(Math.floor(TEXT_BYTES / 3)), attachments: [] }));
    expect(answer.status).toBe(422);
    expect((await body(answer)).error).toBe("source-too-large");
  });
});
