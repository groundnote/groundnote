import { describe, expect, it } from "vitest";
import { DirectListen, directListenParts, DirectUrl } from "../../src/sealed/direct.js";

// The addresses of the direct path (architecture.md §16.9, §16.14 4h): a holder listens on, and the signer tool reaches
// it at, a private interface only. Every address is invented.

const messages = (schema: typeof DirectListen, value: string): string[] => {
  const parsed = schema.safeParse(value);
  return parsed.success ? [] : parsed.error.issues.map((issue) => issue.message);
};

describe("direct.listen and the holder's url are private interface addresses", () => {
  it("takes loopback, RFC 1918, 100.64.0.0/10, fc00::/7 and ::1, an IPv4 mapped into IPv6 as that IPv4", () => {
    for (const value of ["127.0.0.1:8450", "10.1.2.3:8450", "172.16.0.1:8450", "172.31.255.254:8450", "192.168.1.20:8450", "100.64.0.1:8450", "100.127.255.254:8450", "[fd12:3456::1]:8450", "[fc00::1]:8450", "[::1]:8450", "[::ffff:10.0.0.7]:8450"]) {
      expect(messages(DirectListen, value), value).toEqual([]);
      expect(messages(DirectUrl, `http://${value}`), value).toEqual([]);
    }
    expect(directListenParts("[::ffff:10.0.0.7]:8450")).toEqual({ host: "10.0.0.7", port: 8450 });
    expect(directListenParts("[fd12:3456::1]:8450")).toEqual({ host: "fd12:3456::1", port: 8450 });
  });

  it("refuses public addresses, wildcards and the mapped form of a public IPv4 as not private", () => {
    for (const value of ["8.8.8.8:8450", "0.0.0.0:8450", "[::]:8450", "172.32.0.1:8450", "100.128.0.1:8450", "192.169.0.1:8450", "[2001:db8::1]:8450", "[fe80::1]:8450", "[::ffff:8.8.8.8]:8450"]) {
      expect(messages(DirectListen, value), value).toEqual(["must be a private interface address"]);
      expect(messages(DirectUrl, `http://${value}`), value).toEqual(["must be a private interface address"]);
    }
    expect(() => directListenParts("8.8.8.8:8450")).toThrow("not checked by its schema");
  });

  it("refuses what is no <ip>:<port> by its form alone", () => {
    for (const value of ["localhost:8450", "10.0.0.1", "10.0.0.1:0", "[fd00::1%en0]:8450"]) expect(messages(DirectListen, value), value).toEqual(["must be <ip>:<port> of one interface"]);
    expect(messages(DirectUrl, "http://10.0.0.1:8450/direct")).toEqual(["must be http://<ip>:<port> without path"]);
  });
});
