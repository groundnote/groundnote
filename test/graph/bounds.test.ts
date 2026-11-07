import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { afterEach, describe, expect, it } from "vitest";
import { normalize, osaDistance } from "../../src/graph/normalize.js";
import { resolveEntity } from "../../src/graph/resolve.js";
import { CreateInput, ResolveInput, UpdateInput } from "../../src/graph/schemas.js";
import { callTool, mcpClient } from "../e2e/stack.js";
import { accessApp, AUD, body, type AppFixture } from "../http/fixture.js";
import { countCalls } from "../support/work-counters.js";
import { graphFixture, seedEntity } from "./support.js";

/** 197 raw characters that NFKC expands to 3,546 (one ligature becomes 18 characters). */
const EXPANDING = "ﷺ".repeat(197);
const TOO_LONG = /normalized form \(NFKC\) is longer than 200 characters/;

/** Reference: the full optimal-string-alignment matrix, unbounded. */
function fullOsa(a: string, b: string): number {
  const s = Array.from(a);
  const t = Array.from(b);
  const d = Array.from({ length: s.length + 1 }, (_, i) => Array.from({ length: t.length + 1 }, (_, j) => (i === 0 ? j : j === 0 ? i : 0)));
  const at = (i: number, j: number): number => d[i]?.[j] ?? Number.POSITIVE_INFINITY;
  for (let i = 1; i <= s.length; i++) {
    for (let j = 1; j <= t.length; j++) {
      let best = Math.min(at(i - 1, j) + 1, at(i, j - 1) + 1, at(i - 1, j - 1) + (s[i - 1] === t[j - 1] ? 0 : 1));
      if (i > 1 && j > 1 && s[i - 1] === t[j - 2] && s[i - 2] === t[j - 1]) best = Math.min(best, at(i - 2, j - 2) + 1);
      const row = d[i];
      if (row !== undefined) row[j] = best;
    }
  }
  return at(s.length, t.length);
}

/** Deterministic PRNG (mulberry32), so a failing pair is reproducible. */
function random(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let x = Math.imul(state ^ (state >>> 15), 1 | state);
    x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
}

/** Up to three random edits (insert, delete, substitute, swap) over a three-letter alphabet. */
function mutate(next: () => number, s: string): string {
  const chars = Array.from(s);
  const letter = (): string => "abü"[Math.floor(next() * 3)] ?? "a";
  for (let n = Math.floor(next() * 4); n > 0; n--) {
    const at = Math.floor(next() * (chars.length + 1));
    const kind = Math.floor(next() * 4);
    if (kind === 0) chars.splice(at, 0, letter());
    else if (kind === 1) chars.splice(at, 1);
    else if (kind === 2) chars.splice(at, 1, letter());
    else if (at + 1 < chars.length) chars.splice(at, 2, chars[at + 1] ?? "", chars[at] ?? "");
  }
  return chars.join("");
}

describe("bounded typo distance (§5.3)", () => {
  it("equals the full OSA distance up to max and answers max + 1 beyond it", () => {
    const next = random(20261105);
    let within = 0;
    for (let n = 0; n < 3000; n++) {
      const a = Array.from({ length: Math.floor(next() * 12) }, () => "abü"[Math.floor(next() * 3)]).join("");
      const b = mutate(next, a);
      const full = fullOsa(a, b);
      for (const max of [1, 2]) {
        expect(osaDistance(a, b, max), `${a} / ${b} max ${String(max)}`).toBe(full <= max ? full : max + 1);
      }
      if (full <= 2) within++;
    }
    expect(within).toBeGreaterThan(1000);
  });

  it("skips the matrix when the lengths alone differ by more than max", () => {
    expect(osaDistance("a".repeat(3000), "a".repeat(3003), 2)).toBe(3);
    expect(osaDistance("abcd", "", 2)).toBe(3);
    expect(osaDistance("", "ab", 2)).toBe(2);
  });

  it("resolves against 50 max-length candidates (three max-length aliases each) in bounded distance work", () => {
    const f = graphFixture();
    const token = (i: number): string => `vertrieb${String.fromCharCode(97 + (i % 26))}`;
    const longName = (variant: number): string =>
      Array.from({ length: 20 }, (_, i) => token(i + variant)).join(" ").slice(0, 200);
    for (let e = 0; e < 50; e++) {
      const aliases = Array.from({ length: 3 }, (_, k) => longName(e + k + 1));
      seedEntity(f.db, { name: longName(e), aliases, type: "organisation" });
    }
    const q = `${longName(0).slice(0, 198)}xy`;
    expect(Array.from(normalize(q)).length).toBe(200);
    // osaDistance takes the minimum for each cell of its band, at most twice: 200 strings × 200 rows × 5 cells.
    const BAND_LIMIT = 200 * 200 * 5 * 2;
    let candidates = 0;
    const cells = countCalls([[Math, "min"]], () => {
      candidates = resolveEntity(f.deps, { q }).candidates.length;
    });
    expect(candidates).toBeGreaterThan(0);
    expect(cells).toBeGreaterThan(0);
    expect(cells).toBeLessThanOrEqual(BAND_LIMIT);
  });
});

describe("normalized length bound on names, aliases and q", () => {
  it("rejects a name, an alias or q whose normalized form exceeds 200 characters", () => {
    expect(Array.from(EXPANDING).length).toBeLessThanOrEqual(200);
    expect(Array.from(normalize(EXPANDING)).length).toBeGreaterThan(200);
    const base = { scope: "acme", type: "organisation", parent_id: null };
    const name = CreateInput.safeParse({ ...base, name: EXPANDING });
    expect(name.error?.issues.map((i) => [i.path, i.message])).toEqual([[["name"], expect.stringMatching(TOO_LONG)]]);
    const alias = CreateInput.safeParse({ ...base, name: "Acme", aliases: ["AC", EXPANDING] });
    expect(alias.error?.issues.map((i) => i.path)).toEqual([["aliases", 1]]);
    expect(ResolveInput.safeParse({ scope: "acme", q: EXPANDING }).error?.issues[0]?.message).toMatch(TOO_LONG);
    expect(UpdateInput.safeParse({ id: "acme-e0001", name: EXPANDING, reason: "r" }).success).toBe(false);
    expect(UpdateInput.safeParse({ id: "acme-e0001", aliases_add: [EXPANDING], reason: "r" }).success).toBe(false);
  });

  it("keeps the raw bound and accepts 200 characters that stay 200 when normalized", () => {
    const base = { scope: "acme", type: "organisation", parent_id: null };
    expect(CreateInput.safeParse({ ...base, name: "ä".repeat(100) }).success).toBe(true);
    expect(CreateInput.safeParse({ ...base, name: "a".repeat(200) }).success).toBe(true);
    const raw = CreateInput.safeParse({ ...base, name: "a".repeat(201) });
    expect(raw.error?.issues.map((i) => i.code)).toEqual(["too_big"]);
    expect(UpdateInput.safeParse({ id: "acme-e0001", aliases_remove: [EXPANDING], reason: "r" }).success).toBe(true);
  });
});

describe("normalized length bound over HTTP and MCP", () => {
  const fixtures: AppFixture[] = [];
  const clients: Client[] = [];
  afterEach(async () => {
    for (const c of clients.splice(0)) await c.close();
    for (const f of fixtures.splice(0)) f.close();
  });

  async function app(): Promise<AppFixture> {
    const f = await accessApp(["acme"], { config: { limits: { requests_per_minute: 1000 } } });
    fixtures.push(f);
    f.person("anna@example.org", ["acme"], ["read", "propose"]);
    return f;
  }

  it("answers 400 validation-failed on create and resolve over HTTP", async () => {
    const f = await app();
    const headers = { "cf-access-jwt-assertion": await f.sign({ email: "anna@example.org" }, { aud: AUD.api }) };
    const create = await f.app.request("/v1/entities", {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({ scope: "acme", type: "organisation", name: "Acme", aliases: [EXPANDING], parent_id: null }),
    });
    expect(create.status).toBe(400);
    const created = await body(create);
    expect(created.error).toBe("validation-failed");
    expect(JSON.stringify(created.issues)).toMatch(TOO_LONG);
    const resolve = await f.app.request(`/v1/entities/resolve?scope=acme&q=${encodeURIComponent(EXPANDING)}`, { headers });
    expect(resolve.status).toBe(400);
    const resolved = await body(resolve);
    expect(resolved.error).toBe("validation-failed");
    expect(JSON.stringify(resolved.issues)).toMatch(TOO_LONG);
  });

  it("refuses entity_create, entity_update and entity_resolve over MCP", async () => {
    const f = await app();
    const mcp = await mcpClient(f.app, { "cf-access-jwt-assertion": await f.sign({ email: "anna@example.org" }, { aud: AUD.mcp }) });
    clients.push(mcp);
    const calls: [string, Record<string, unknown>][] = [
      ["entity_create", { scope: "acme", type: "organisation", name: EXPANDING, parent_id: null }],
      ["entity_update", { id: "acme-e0001", aliases_add: [EXPANDING], reason: "short name" }],
      ["entity_resolve", { scope: "acme", q: EXPANDING }],
    ];
    for (const [name, args] of calls) {
      const result = await callTool(mcp, name, args);
      expect(result.isError, name).toBe(true);
      expect(JSON.stringify(result.content), name).toMatch(TOO_LONG);
    }
  });
});

describe("names without a letter or digit", () => {
  const MESSAGE = "has no letters or digits";
  const CREATE = { scope: "acme", type: "organisation", parent_id: null };
  const UPDATE = { id: "acme-e0001", reason: "short name" };

  it.each([["a variation selector", "\ufe0f"], ["punctuation", "--"], ["a sign", "&"]])("%s alone is refused, in a name and an alias", (_, name) => {
    for (const result of [
      CreateInput.safeParse({ ...CREATE, name }),
      CreateInput.safeParse({ ...CREATE, name: "Acme", aliases: [name] }),
      UpdateInput.safeParse({ ...UPDATE, name }),
      UpdateInput.safeParse({ ...UPDATE, aliases_add: [name] }),
    ]) {
      expect(result.success).toBe(false);
      expect(result.error?.issues.map((i) => i.message)).toEqual([MESSAGE]);
    }
  });

  it("aliases_remove and q stay open: an old alias of that kind must stay removable, and q answers by itself", () => {
    expect(UpdateInput.safeParse({ ...UPDATE, aliases_remove: ["\u034f"] }).success).toBe(true);
    expect(ResolveInput.safeParse({ scope: "acme", q: "\u034f" }).success).toBe(true);
  });
});

describe("invisible format characters in names", () => {
  const FORMAT = ["\u00ad", "\u061c", "\u2060", "\u206a", "\u202a", "\u202e", "\u2066", "\u2069", "\u200b", "\u200f", "\ufeff", "\ufff9", "\u{e0041}"];
  it.each([["a line feed", "Acme\nZweite Zeile"], ["a backspace", "Ac\u0008me"], ["a next line", "Ac\u0085me"], ["a tab", "Ac\tme"], ["a line separator", "Acme\u2028Zweite"], ["a paragraph separator", "Acme\u2029Zweite"]])("%s is refused in a name", (_, name) => {
    expect(CreateInput.safeParse({ ...CREATE, name }).success).toBe(false);
  });

  const NEIGHBOURS = ["\ufe0f", "\u2010"];
  const hex = (ch: string): string => `U+${(ch.codePointAt(0) ?? 0).toString(16).toUpperCase()}`;
  const MESSAGE = /control or invisible characters/;
  const CREATE = { scope: "acme", type: "organisation", parent_id: null };
  const UPDATE = { id: "acme-e0001", reason: "short name" };

  describe.each(FORMAT.map((ch) => [hex(ch), ch] as const))("%s", (_, ch) => {
    const NAMES = [`Ac${ch}me`, `${ch}Acme`, `Acme${ch}`];

    it("is refused in a name and an alias on create and update, with a fixed message", () => {
      for (const name of NAMES) {
        const refused = [
          CreateInput.safeParse({ ...CREATE, name }),
          CreateInput.safeParse({ ...CREATE, name: "Acme", aliases: [name] }),
          UpdateInput.safeParse({ ...UPDATE, name }),
          UpdateInput.safeParse({ ...UPDATE, aliases_add: [name] }),
        ];
        for (const result of refused) {
          expect(result.success, JSON.stringify(name)).toBe(false);
          expect(result.error?.issues.map((i) => i.message).join(), JSON.stringify(name)).toMatch(MESSAGE);
          expect(result.error?.message, JSON.stringify(name)).not.toContain("Acme");
        }
      }
    });

    it("stays open in aliases_remove and q", () => {
      expect(UpdateInput.safeParse({ ...UPDATE, aliases_remove: [`Ac${ch}me`] }).success).toBe(true);
      expect(ResolveInput.safeParse({ scope: "acme", q: `Ac${ch}me` }).success).toBe(true);
    });
  });

  it.each(NEIGHBOURS.map((ch) => [hex(ch), ch] as const))("the neighbour %s passes", (_, ch) => {
    expect(CreateInput.safeParse({ ...CREATE, name: `Ac${ch}me` }).success).toBe(true);
  });

  it("the raw and normalized bounds keep their own answers", () => {
    expect(CreateInput.safeParse({ ...CREATE, name: " " }).error?.issues.map((i) => i.code)).toEqual(["too_small"]);
    expect(CreateInput.safeParse({ ...CREATE, name: EXPANDING }).error?.issues.map((i) => i.message).join()).toMatch(TOO_LONG);
  });

  describe("over HTTP and MCP", () => {
    const fixtures: AppFixture[] = [];
    const clients: Client[] = [];
    afterEach(async () => {
      for (const c of clients.splice(0)) await c.close();
      for (const f of fixtures.splice(0)) f.close();
    });

    async function app(): Promise<AppFixture> {
      const f = await accessApp(["acme"], { config: { limits: { requests_per_minute: 1000 } } });
      fixtures.push(f);
      f.person("anna@example.org", ["acme"], ["read", "propose"]);
      return f;
    }

    async function mcp(f: AppFixture): Promise<Client> {
      const client = await mcpClient(f.app, { "cf-access-jwt-assertion": await f.sign({ email: "anna@example.org" }, { aud: AUD.mcp }) });
      clients.push(client);
      return client;
    }

    it("POST /v1/entities answers validation-failed with the fixed message, without the value", async () => {
      const f = await app();
      const headers = { "cf-access-jwt-assertion": await f.sign({ email: "anna@example.org" }, { aud: AUD.api }), "content-type": "application/json" };
      for (const fields of [{ name: "Geheim\u202eName" }, { name: "Acme", aliases: ["Geheim\u202eName"] }]) {
        const response = await f.app.request("/v1/entities", { method: "POST", headers, body: JSON.stringify({ ...CREATE, ...fields }) });
        expect(response.status).toBe(400);
        const answer = await response.text();
        expect(JSON.parse(answer)).toMatchObject({ error: "validation-failed" });
        expect(answer).toMatch(MESSAGE);
        expect(answer).not.toContain("Geheim");
      }
      expect(f.stores.scopes.open("acme").prepare("SELECT count(*) AS n FROM entity").get()).toEqual({ n: 0 });
    });

    it("entity_create and entity_update refuse a name and an alias", async () => {
      const f = await app();
      const client = await mcp(f);
      const calls: [string, Record<string, unknown>][] = [
        ["entity_create", { ...CREATE, name: "Ac\u202eme" }],
        ["entity_create", { ...CREATE, name: "Acme", aliases: ["Ac\u202eme"] }],
        ["entity_update", { ...UPDATE, name: "Ac\u202eme" }],
        ["entity_update", { ...UPDATE, aliases_add: ["Ac\u200bme"] }],
      ];
      for (const [name, args] of calls) {
        const result = await callTool(client, name, args);
        expect(result.isError, name).toBe(true);
        expect(JSON.stringify(result.content), name).toMatch(MESSAGE);
      }
    });

    it("a stored alias with U+200B stays removable with aliases_remove", async () => {
      const f = await app();
      const db = f.stores.scopes.open("acme");
      const id = seedEntity(db, { name: "Acme", type: "organisation", aliases: ["Ac\u200bme Nord"], status: "active" });
      const result = await callTool(await mcp(f), "entity_update", { id, aliases_remove: ["Ac\u200bme Nord"], reason: "unused" });
      expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
      const { aliases } = db.prepare("SELECT aliases FROM entity_version WHERE id = ? ORDER BY version DESC LIMIT 1").get(id) as { aliases: string };
      expect(JSON.parse(aliases)).toEqual([]);
    });
  });
});
