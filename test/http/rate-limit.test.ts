import { afterEach, describe, expect, it } from "vitest";
import { clientAddress, RateLimiter, UNKNOWN_ADDRESS } from "../../src/http/rate-limit.js";
import { parseConfig } from "../../src/config/file.js";
import { validConfig } from "../support/config.js";
import { NOW } from "../support/db.js";
import { countCalls, MAP_ITERATOR_PROTOTYPE } from "../support/work-counters.js";
import { accessApp, keyedAccessApp, AUD, body, devApp, devEnv, type AppFixture, type FixtureOptions } from "./fixture.js";

const fixtures: AppFixture[] = [];
afterEach(() => {
  for (const f of fixtures.splice(0)) f.close();
});

const RATE_LIMITED_BODY = (seconds: number): Record<string, unknown> => ({
  error: "rate-limited",
  message: `Too many requests. Try again in ${String(seconds)} s.`,
  remedy: "Wait for retry_after_s seconds, then repeat this call once. Do not retry in a loop.",
  retry_after_s: seconds,
});

function clock(): { now: () => Date; advance(ms: number): void } {
  let at = NOW.getTime();
  return { now: () => new Date(at), advance: (ms) => (at += ms) };
}

describe("RateLimiter", () => {
  it("allows the configured burst, then answers the seconds until the next token", () => {
    const c = clock();
    const limiter = new RateLimiter(60, c.now);
    for (let i = 0; i < 60; i++) expect(limiter.take("g")).toBe(0);
    expect(limiter.take("g")).toBe(1);
    c.advance(1000);
    expect(limiter.take("g")).toBe(0);
    expect(limiter.take("g")).toBe(1);
  });

  it("refills continuously up to the limit, never above it", () => {
    const c = clock();
    const limiter = new RateLimiter(5, c.now);
    for (let i = 0; i < 5; i++) limiter.take("a");
    expect(limiter.take("a")).toBe(12);
    c.advance(10 * 60_000);
    for (let i = 0; i < 5; i++) expect(limiter.take("a")).toBe(0);
    expect(limiter.take("a")).toBeGreaterThan(0);
  });

  it("keeps keys apart and refills nothing when the clock steps back", () => {
    const c = clock();
    const limiter = new RateLimiter(1, c.now);
    expect(limiter.take("a")).toBe(0);
    expect(limiter.take("b")).toBe(0);
    c.advance(-3_600_000);
    expect(limiter.take("a")).toBe(60);
  });

  it("stays bounded when many keys appear and keeps limiting a busy key", () => {
    const c = clock();
    const limiter = new RateLimiter(1, c.now);
    expect(limiter.take("busy")).toBe(0);
    for (let i = 0; i < 9_000; i++) limiter.take(`k${String(i)}`);
    expect(limiter.take("busy")).toBe(60);
    for (let i = 9_000; i < 14_000; i++) limiter.take(`k${String(i)}`);
    expect(limiter.take("busy")).toBe(60);
    expect(limiter.take("k0")).toBe(0);
    expect(limiter.take("fresh")).toBe(0);
  });

  it("evicts in constant time per new key at the key bound", () => {
    const c = clock();
    const limiter = new RateLimiter(1, c.now);
    for (let i = 0; i < 12_000; i++) limiter.take(`k${String(i)}`);
    const NEW_KEYS = 500;
    const steps = countCalls([[MAP_ITERATOR_PROTOTYPE, "next"], [Map.prototype, "forEach"]], () => {
      for (let i = 0; i < NEW_KEYS; i++) limiter.take(`new${String(i)}`);
    });
    expect(steps).toBeGreaterThan(0);
    expect(steps).toBeLessThanOrEqual(NEW_KEYS);
  });

  it("refills over a custom window", () => {
    const c = clock();
    const limiter = new RateLimiter(6, c.now, 3_600_000);
    for (let i = 0; i < 6; i++) expect(limiter.take("g")).toBe(0);
    expect(limiter.take("g")).toBe(600);
    c.advance(600_000);
    expect(limiter.take("g")).toBe(0);
  });
});

describe("clientAddress", () => {
  const env = { incoming: { socket: { remoteAddress: "198.51.100.7" } } };
  const header = (value: string | undefined) => (name: string) => (name === "x-forwarded-for" ? value : undefined);

  it("uses the socket address and ignores X-Forwarded-For unless the proxy is trusted", () => {
    expect(clientAddress({ env, header: header("203.0.113.1") }, false)).toBe("198.51.100.7");
    expect(clientAddress({ env: { server: env }, header: header(undefined) }, false)).toBe("198.51.100.7");
  });

  it("takes the last X-Forwarded-For entry behind a trusted proxy", () => {
    expect(clientAddress({ env, header: header("203.0.113.1, 192.0.2.9") }, true)).toBe("192.0.2.9");
    expect(clientAddress({ env, header: header(undefined) }, true)).toBe("198.51.100.7");
  });

  it("counts IPv6 by its /64, whatever the spelling, from the socket and from the proxy", () => {
    const fromSocket = (remoteAddress: string): string => clientAddress({ env: { incoming: { socket: { remoteAddress } } }, header: header(undefined) }, false);
    const fromProxy = (address: string): string => clientAddress({ env, header: header(address) }, true);
    const key = "2001:db8:1:2::/64";
    for (const address of ["2001:db8:1:2::a", "2001:db8:1:2:ffff:ffff:ffff:ffff", "2001:0DB8:0001:0002:0:0:0:1", "2001:db8:1:2::192.0.2.1", "2001:db8:1:2::a%eth0"]) {
      expect(fromSocket(address)).toBe(key);
      expect(fromProxy(address)).toBe(key);
    }
    expect(fromSocket("2001:db8:1:3::a")).toBe("2001:db8:1:3::/64");
    expect(fromSocket("2001:db8::")).toBe("2001:db8:0:0::/64");
    expect(fromSocket("1:2:3:4:5:6:7::")).toBe("1:2:3:4::/64");
    expect(fromSocket("::1")).toBe("0:0:0:0::/64");
  });

  it("leaves IPv4, IPv4-mapped and what is no address as they are", () => {
    const fromProxy = (address: string): string => clientAddress({ env, header: header(address) }, true);
    for (const address of ["192.0.2.1", "::ffff:192.0.2.1", "::ffff:c000:201", "0:0:0:0:0:FFFF:192.0.2.1", "[2001:db8::1]:443", "kein-ip"]) expect(fromProxy(address)).toBe(address);
    expect(fromProxy("::ffff:192.0.2.1")).not.toBe(fromProxy("::ffff:192.0.2.2"));
  });

  it("puts requests without a socket into one shared bucket", () => {
    expect(clientAddress({ env: undefined, header: header(undefined) }, false)).toBe(UNKNOWN_ADDRESS);
    expect(clientAddress({ env: { incoming: {} }, header: header(undefined) }, false)).toBe(UNKNOWN_ADDRESS);
  });
});

async function access(options: FixtureOptions = {}): Promise<AppFixture> {
  const f = await accessApp(["acme", "beta"], options);
  fixtures.push(f);
  return f;
}

describe("per-grant limits", () => {
  it("answers 429 rate-limited with Retry-After after 60 requests a minute on /v1, per grant", async () => {
    const c = clock();
    const f = await access({ now: c.now });
    f.person("anna@example.org");
    f.person("ben@example.org");
    const anna = { "cf-access-jwt-assertion": await f.sign({ email: "anna@example.org" }) };
    const ben = { "cf-access-jwt-assertion": await f.sign({ email: "ben@example.org" }) };
    for (let i = 0; i < 60; i++) expect((await f.app.request("/v1/anything", { headers: anna })).status).toBe(404);
    const limited = await f.app.request("/v1/anything", { headers: anna });
    expect(limited.status).toBe(429);
    expect(limited.headers.get("retry-after")).toBe("1");
    expect(await body(limited)).toEqual(RATE_LIMITED_BODY(1));
    expect(f.logs.some((l) => l.includes('"code":"rate-limited"') && !l.includes("anna"))).toBe(true);
    expect((await f.app.request("/v1/anything", { headers: ben })).status).toBe(404);
    c.advance(1000);
    expect((await f.app.request("/v1/anything", { headers: anna })).status).toBe(404);
  });

  it("does not count unauthenticated requests on /v1", async () => {
    const f = await access({ config: { limits: { requests_per_minute: 1 } } });
    f.person("anna@example.org");
    for (let i = 0; i < 5; i++) expect((await f.app.request("/v1/anything")).status).toBe(401);
    const api = { "cf-access-jwt-assertion": await f.sign({ email: "anna@example.org" }) };
    expect((await f.app.request("/v1/anything", { headers: api })).status).toBe(404);
    expect((await f.app.request("/v1/anything", { headers: api })).status).toBe(429);
  });

  it("limits decisions to 60 a minute and leaves approval pages unlimited", async () => {
    const f = await access({ config: { limits: { requests_per_minute: 1 } } });
    f.person("anna@example.org", ["acme"], ["read", "decide"]);
    const headers = { "cf-access-jwt-assertion": await f.sign({ email: "anna@example.org" }, { aud: AUD.approval }) };
    for (let i = 0; i < 3; i++) expect((await f.app.request("/approval/rules/acme-0001", { headers })).status).toBe(404);
    const decide = () =>
      f.app.request("/v1/rules/acme-0001/decision", {
        method: "POST",
        headers: { ...headers, "content-type": "application/json" },
        body: "{}",
      });
    for (let i = 0; i < 60; i++) expect((await decide()).status).not.toBe(429);
    const limited = await decide();
    expect(limited.status).toBe(429);
    expect(limited.headers.get("retry-after")).toBe("1");
  });

  it("limits exports to 6 an hour per grant, apart from decisions", async () => {
    const c = clock();
    const f = await keyedAccessApp(["acme", "beta"], { now: c.now, config: { limits: { decisions_per_minute: 1 } } });
    fixtures.push(f);
    f.person("anna@example.org", ["acme"], ["read", "decide"]);
    f.person("ben@example.org", ["acme"], ["read", "decide"]);
    const as = async (email: string) => ({ "cf-access-jwt-assertion": await f.sign({ email }, { aud: AUD.approval, expiresInS: 3_600 }) });
    const anna = await as("anna@example.org");
    for (let i = 0; i < 6; i++) expect((await f.app.request("/v1/export/acme", { headers: anna })).status).toBe(200);
    const limited = await f.app.request("/v1/export/acme", { headers: anna });
    expect(limited.status).toBe(429);
    expect(limited.headers.get("retry-after")).toBe("600");
    expect(await body(limited)).toEqual(RATE_LIMITED_BODY(600));
    expect((await f.app.request("/v1/export/acme", { headers: await as("ben@example.org") })).status).toBe(200);
    c.advance(600_000);
    expect((await f.app.request("/v1/export/acme", { headers: anna })).status).toBe(200);
  });

  it("defaults the limits and rejects values outside 1..100000 or unknown keys", () => {
    expect(parseConfig(validConfig()).limits).toEqual({
      requests_per_minute: 60,
      grant_requests_per_minute: 600,
      decisions_per_minute: 60,
      login_attempts_per_minute: 5,
      exports_per_hour: 6,
      events_per_minute: 600,
      event_rejections_per_minute: 60,
      event_validations_per_minute: 30,
      event_reads_per_address: 4,
      event_read_bytes_per_address: 20 * 1024 * 1024,
      event_reads_per_feeder: 16,
      event_reads_total: 32,
      event_read_bytes_per_feeder: 40 * 1024 * 1024,
      event_read_bytes_total: 60 * 1024 * 1024,
      event_read_timeout_ms: 20_000,
      source_max_bytes: 2 * 1024 * 1024,
      segment_max_bytes: 64 * 1024,
      trusted_proxy: false,
    });
    expect(() => parseConfig({ ...validConfig(), limits: { requests_per_minute: 0 } })).toThrow(/limits\.requests_per_minute/);
    expect(() => parseConfig({ ...validConfig(), limits: { decisions_per_minute: 100_001 } })).toThrow(/limits\.decisions_per_minute/);
    expect(() => parseConfig({ ...validConfig(), limits: { exports_per_hour: 0 } })).toThrow(/limits\.exports_per_hour/);
    expect(() => parseConfig({ ...validConfig(), limits: { exports_per_hour: 10_001 } })).toThrow(/limits\.exports_per_hour/);
    expect(() => parseConfig({ ...validConfig(), limits: { burst: 1 } })).toThrow(/limits/);
  });
});

describe("dev approval login", () => {
  function dev(options: FixtureOptions = {}): { f: AppFixture; token: string } {
    const env = devEnv();
    const f = devApp(env, ["acme"], options);
    fixtures.push(f);
    return { f, token: String(env.GROUNDNOTE_DEV_APPROVAL_TOKEN) };
  }

  const login = (f: AppFixture, token: string, address: string, headers: Record<string, string> = {}) =>
    f.app.request(
      "/approval/login",
      {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", ...headers },
        body: new URLSearchParams({ token }).toString(),
      },
      { incoming: { socket: { remoteAddress: address } } },
    );

  it("allows 5 attempts a minute per socket address, then a 429 page with Retry-After", async () => {
    const c = clock();
    const { f, token } = dev({ now: c.now });
    for (let i = 0; i < 5; i++) expect((await login(f, "wrong-token", "198.51.100.7")).status).toBe(401);
    const limited = await login(f, token, "198.51.100.7");
    expect(limited.status).toBe(429);
    expect(limited.headers.get("retry-after")).toBe("12");
    expect(limited.headers.get("set-cookie")).toBeNull();
    expect(await limited.text()).toContain("rate-limited");
    expect(f.logs.join("\n")).not.toContain("198.51.100.7");
    expect((await login(f, token, "198.51.100.8")).status).toBe(303);
    c.advance(12_000);
    expect((await login(f, token, "198.51.100.7")).status).toBe(303);
  });

  it("ignores X-Forwarded-For unless trusted_proxy is set", async () => {
    const plain = dev();
    for (let i = 0; i < 5; i++) await login(plain.f, "wrong-token", "127.0.0.1", { "x-forwarded-for": `203.0.113.${String(i)}` });
    expect((await login(plain.f, plain.token, "127.0.0.1", { "x-forwarded-for": "203.0.113.99" })).status).toBe(429);

    const proxied = dev({ config: { limits: { trusted_proxy: true } } });
    for (let i = 0; i < 5; i++) await login(proxied.f, "wrong-token", "127.0.0.1", { "x-forwarded-for": "203.0.113.1" });
    expect((await login(proxied.f, proxied.token, "127.0.0.1", { "x-forwarded-for": "203.0.113.1" })).status).toBe(429);
    expect((await login(proxied.f, proxied.token, "127.0.0.1", { "x-forwarded-for": "203.0.113.2" })).status).toBe(303);
  });
});
