import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { IngestConnectorConfig } from "../../../src/config/memory/connectors.js";
import { notionConnector } from "../../../src/connectors/notion/connector.js";
import { CHECKS_PER_MINUTE, passageCheck, type CheckConnector, type CheckHead } from "../../../src/connectors/runtime/check.js";
import { clearPending, pendingOf, saveItem } from "../../../src/connectors/runtime/state.js";
import type { IngestConnector } from "../../../src/contracts/connector.js";
import { FakeIngestConnector } from "../../../src/contracts/fakes/index.js";
import type { Db } from "../../../src/db/connection.js";
import type { Logger } from "../../../src/log.js";
import { opsDbWith } from "../../helpers/migrate-with.js";
import { FakeNotion, TOKEN } from "../../memory/sources/fake-notion.js";

const P1 = "a1000000-0000-4000-8000-000000000001";
const P2 = "a1000000-0000-4000-8000-000000000002";
const P3 = "a1000000-0000-4000-8000-000000000003";
const MISSING = "a1000000-0000-4000-8000-0000000000ff";
/** `last_edited_time` of P1 in the fixture. */
const E = Date.parse("2026-03-12T09:00:00.000Z");
const OWNER = "connector:acme-notion";
const MIN = 60_000;

const connectorConfig: IngestConnectorConfig = {
  id: "acme-notion",
  kind: "ingest",
  system: "notion",
  scope: "acme",
  roots: ["workspace"],
  extract: "off",
  poll_minutes: 60,
  token_env: "GROUNDNOTE_CONNECTOR_NOTION_ACME",
  mcp: null,
};

let ops: Db;
let fake: FakeNotion;
let lines: { level: string; event: string; fields: Record<string, unknown> }[];
const log: Logger = {
  info: (event, fields = {}) => lines.push({ level: "info", event, fields }),
  warn: (event, fields = {}) => lines.push({ level: "warn", event, fields }),
  error: (event, fields = {}) => lines.push({ level: "error", event, fields }),
};

beforeEach(() => {
  ops = opsDbWith([]);
  fake = new FakeNotion();
  lines = [];
});
afterEach(() => {
  ops.close();
});

function notion(token: string | null = TOKEN): IngestConnector {
  return notionConnector(connectorConfig, { fetch: fake.fetch, now: fake.now, ...(token === null ? {} : { token }) }, { sleep: fake.sleep });
}

/** An ingest connector that only peeks. */
function peeking(peek: NonNullable<IngestConnector["peek"]>): IngestConnector {
  return {
    kind: "ingest",
    changes: () => ({ [Symbol.asyncIterator]: () => ({ next: () => Promise.resolve({ done: true as const, value: undefined }) }) }),
    fetch: () => Promise.reject(new Error("unused")),
    peek,
  };
}

function checker(connector: IngestConnector = notion(), extra: [string, CheckConnector][] = []) {
  return passageCheck({ connectors: new Map([["acme-notion", { config: connectorConfig, connector }], ...extra]), ops, now: fake.now, log });
}

/** The runtime read `ref` at edit time `editedAt` (ms) at time `seenAt` (ms). */
function known(ref: string, editedAt: number | null, seenAt: number, state: "present" | "gone" = "present"): void {
  saveItem(ops, OWNER, { external_id: ref, scope: "acme", source_id: `notion:${ref}`, state, content_sha: null, edited_at: editedAt === null ? null : new Date(editedAt).toISOString() }, new Date(seenAt));
}

const head = (ref: string, over: Partial<CheckHead> = {}): CheckHead => ({ scope: "acme", sourceId: `notion:${ref}`, feeder: OWNER, ...over });
const open = (): AbortSignal => new AbortController().signal;
const pages = (): number => fake.calls.filter((c) => c.url.pathname.startsWith("/v1/pages/")).length;

describe("passageCheck: the comparison (D322)", () => {
  it("calls an item read two minutes after its edit time checked, with the time Notion answered", async () => {
    known(P1, E, E + 2 * MIN);
    const [result] = await checker().check([head(P1)], open());
    expect(result).toEqual({ state: "checked", checked_at: fake.now().toISOString() });
    expect(pendingOf(ops, OWNER, 10)).toEqual([]);
  });

  it("calls an item read within two minutes of an edit Notion still names unchecked: settling and queues it once", async () => {
    known(P1, E, E + 2 * MIN - 1000);
    const check = checker();
    expect(await check.check([head(P1)], open())).toEqual([{ state: "unchecked", reason: "settling" }]);
    expect(pendingOf(ops, OWNER, 10)).toEqual([P1]);
    clearPending(ops, OWNER, P1);
    await fake.sleep(61_000);
    expect(await check.check([head(P1)], open())).toEqual([{ state: "unchecked", reason: "settling" }]);
    expect(pages()).toBe(2);
    expect(pendingOf(ops, OWNER, 10)).toEqual([]);
  });

  it("calls an item read within two minutes of its edit stale once Notion names a newer edit", async () => {
    known(P1, E, E + 2 * MIN - 1000);
    fake.edit(P1, "2026-03-12T09:05:00.000Z");
    expect(await checker().check([head(P1)], open())).toEqual([{ state: "stale", checked_at: fake.now().toISOString() }]);
    expect(pendingOf(ops, OWNER, 10)).toEqual([P1]);
  });

  it("calls a page Notion edited after the stored edit stale and queues it", async () => {
    known(P1, E, E + 10 * MIN);
    fake.edit(P1, "2026-03-12T09:05:00.000Z");
    expect(await checker().check([head(P1)], open())).toMatchObject([{ state: "stale" }]);
    expect(pendingOf(ops, OWNER, 10)).toEqual([P1]);
  });

  it("queues a stale page once per Notion edit time, though the runtime refused to read it", async () => {
    known(P1, E, E + 10 * MIN);
    fake.edit(P1, "2026-03-12T09:05:00.000Z");
    const check = checker();
    for (let round = 0; round < 3; round++) {
      expect(await check.check([head(P1)], open())).toMatchObject([{ state: "stale" }]);
      expect(pendingOf(ops, OWNER, 10), String(round)).toEqual(round === 0 ? [P1] : []);
      clearPending(ops, OWNER, P1);
      await fake.sleep(61_000);
    }
    fake.edit(P1, "2026-03-12T09:30:00.000Z");
    expect(await check.check([head(P1)], open())).toMatchObject([{ state: "stale" }]);
    expect(pendingOf(ops, OWNER, 10)).toEqual([P1]);
  });

  it("calls an item without a stored edit time stale, as the runtime would read it again", async () => {
    known(P1, null, E + 10 * MIN);
    expect(await checker().check([head(P1)], open())).toMatchObject([{ state: "stale" }]);
  });
});

describe("passageCheck: failures", () => {
  it.each([
    ["archived", P3],
    ["not found", MISSING],
  ])("calls a page %s gone and queues it", async (_name, ref) => {
    known(ref, E, E + 10 * MIN);
    expect(await checker().check([head(ref)], open())).toEqual([{ state: "failed", reason: "gone" }]);
    expect(pendingOf(ops, OWNER, 10)).toEqual([ref]);
  });

  it("does not ask for a page the runtime already found gone", async () => {
    known(P1, E, E + 10 * MIN, "gone");
    expect(await checker().check([head(P1)], open())).toEqual([{ state: "failed", reason: "gone" }]);
    expect(fake.calls).toHaveLength(0);
    expect(pendingOf(ops, OWNER, 10)).toEqual([]);
  });

  it("calls a source the connector never read untracked, without a request", async () => {
    expect(await checker().check([head(P1)], open())).toEqual([{ state: "failed", reason: "untracked" }]);
    expect(fake.calls).toHaveLength(0);
  });

  it("asks only the ingest connector of the head's own scope, and only one that can peek", async () => {
    known(P1, E, E + 10 * MIN);
    const other: CheckConnector = { config: { scope: "other" }, connector: new FakeIngestConnector("notion") };
    const results = await checker(notion(), [["other-notion", other]]).check(
      [head(P1, { feeder: "feeder:gmail" }), head(P1, { feeder: "connector:unknown" }), head(P1, { scope: "beta" }), head(P1, { scope: "other", feeder: "connector:other-notion" })],
      open(),
    );
    expect(results).toEqual(Array.from({ length: 4 }, () => ({ state: "failed", reason: "no-connector" })));
    expect(fake.calls).toHaveLength(0);
  });

  it.each([
    ["token-missing", () => notion(null), []],
    ["auth-failed", () => notion(), [new Response("{}", { status: 401 }), new Response("{}", { status: 401 })]],
    ["rate-limited", () => notion(), [new Response("{}", { status: 429, headers: { "retry-after": "5" } })]],
    ["http-503", () => notion(), [new Response("{}", { status: 503 })]],
  ] as const)("passes the connector's failure on as %s and warns once", async (reason, make, injected) => {
    known(P1, E, E + 10 * MIN);
    known(P2, E, E + 10 * MIN);
    fake.injected.push(...injected);
    const check = checker(make());
    expect(await check.check([head(P1)], open())).toEqual([{ state: "failed", reason }]);
    if (reason !== "http-503") expect(await check.check([head(P2)], open())).toEqual([{ state: "failed", reason }]);
    expect(lines.filter((l) => l.event === "passage-check-failed")).toEqual([{ level: "warn", event: "passage-check-failed", fields: { connector: "acme-notion", code: reason } }]);
    expect(pendingOf(ops, OWNER, 10)).toEqual([]);
  });

  it("gives up with timeout when the signal aborts, also on a connector that ignores it", async () => {
    known(P1, E, E + 10 * MIN);
    const hanging = peeking(() => new Promise(() => undefined));
    const ac = new AbortController();
    const pending = checker(hanging).check([head(P1)], ac.signal);
    ac.abort();
    expect(await pending).toEqual([{ state: "failed", reason: "timeout" }]);
    const aborted = new AbortController();
    aborted.abort();
    expect(await checker().check([head(P1)], aborted.signal)).toEqual([{ state: "failed", reason: "timeout" }]);
    expect(fake.calls).toHaveLength(0);
  });

  it("never throws: a fault of the store becomes internal and is logged by its class only", async () => {
    ops.close();
    expect(await checker().check([head(P1)], open())).toEqual([{ state: "failed", reason: "internal" }]);
    ops = opsDbWith([]);
    expect(lines.filter((l) => l.event === "passage-check-error")).toEqual([{ level: "error", event: "passage-check-error", fields: { name: "TypeError", code: null } }]);
  });

  it("logs a connector fault without a code as passage-check-error, never its message or the page", async () => {
    known(P1, E, E + 10 * MIN);
    const broken = peeking(() => Promise.reject(new RangeError(`page ${P1} Protokoll Einkauf`)));
    expect(await checker(broken).check([head(P1)], open())).toEqual([{ state: "failed", reason: "internal" }]);
    expect(lines.filter((l) => l.event === "passage-check-error")).toEqual([{ level: "error", event: "passage-check-error", fields: { connector: "acme-notion", name: "RangeError", code: null } }]);
    expect(JSON.stringify(lines)).not.toContain(P1);
  });

  it("logs a fault of the check itself and answers internal for every head", async () => {
    const throwing = (): Date => {
      throw new SyntaxError("clock");
    };
    const check = passageCheck({ connectors: new Map(), ops, now: throwing, log });
    expect(await check.check([head(P1), head(P2)], open())).toEqual([
      { state: "failed", reason: "internal" },
      { state: "failed", reason: "internal" },
    ]);
    expect(lines).toEqual([{ level: "error", event: "passage-check-error", fields: { name: "SyntaxError", code: null } }]);
  });
});

describe("passageCheck: load", () => {
  it("asks once per page and call, and keeps the order of the heads", async () => {
    known(P1, E, E + 10 * MIN);
    known(P3, E, E + 10 * MIN);
    const results = await checker().check([head(P1), head(P2), head(P1), head(P3)], open());
    expect(results.map((r) => (r.state === "failed" ? r.reason : r.state))).toEqual(["checked", "untracked", "checked", "gone"]);
    expect(pages()).toBe(2);
  });

  it("reuses Notion's answer for 60 seconds with its own time, then asks again", async () => {
    known(P1, E, E + 10 * MIN);
    const check = checker();
    const first = await check.check([head(P1)], open());
    const answered = fake.now().toISOString();
    await fake.sleep(59_000);
    expect(await check.check([head(P1)], open())).toEqual(first);
    expect(first).toEqual([{ state: "checked", checked_at: answered }]);
    expect(pages()).toBe(1);
    await fake.sleep(1000);
    expect(await check.check([head(P1)], open())).toEqual([{ state: "checked", checked_at: fake.now().toISOString() }]);
    expect(pages()).toBe(2);
  });

  it(`sends at most ${String(CHECKS_PER_MINUTE)} checks per connector and minute; the rest fail with budget`, async () => {
    let asked = 0;
    const counting = peeking(() => {
      asked += 1;
      return Promise.resolve({ state: "present", edited_at: new Date(E).toISOString() });
    });
    const refs = Array.from({ length: CHECKS_PER_MINUTE + 1 }, (_, i) => `a1000000-0000-4000-8000-${String(i).padStart(12, "0")}`);
    for (const ref of refs) known(ref, E, E + 10 * MIN);
    const check = checker(counting);
    const results = await check.check(refs.map((ref) => head(ref)), open());
    expect(asked).toBe(CHECKS_PER_MINUTE);
    expect(results.filter((r) => r.state === "checked")).toHaveLength(CHECKS_PER_MINUTE);
    expect(results.at(-1)).toEqual({ state: "failed", reason: "budget" });
    await fake.sleep(MIN);
    expect(await check.check([head(refs.at(-1) ?? "")], open())).toMatchObject([{ state: "checked" }]);
  });

  it("logs counts by state per connector and the duration, never a page id, title or token", async () => {
    known(P1, E, E + 10 * MIN);
    known(P2, E, E + 1000);
    await checker().check([head(P1), head(P2), head(P3), head(P1, { feeder: "feeder:gmail" })], open());
    const info = lines.filter((l) => l.event === "passage-check");
    expect(info).toEqual([
      { level: "info", event: "passage-check", fields: { connector: "acme-notion", checked: 1, stale: 1, "failed:untracked": 1, ms: expect.any(Number) as number } },
      { level: "info", event: "passage-check", fields: { connector: null, "failed:no-connector": 1, ms: expect.any(Number) as number } },
    ]);
    const text = JSON.stringify(lines);
    for (const secret of [P1, P2, P3, P1.replaceAll("-", ""), TOKEN, "Protokoll Einkauf", "notion:"]) expect(text).not.toContain(secret);
  });
});
