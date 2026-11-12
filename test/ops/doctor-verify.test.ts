import { describe, expect, it } from "vitest";
import type { Finding } from "../../src/ops/schemas.js";
import { checkSealedVerification, FAIL_AFTER_MS, VerificationAnswer, WARN_AFTER_MS, type VerificationFacts } from "../../src/ops/doctor/verify-checks.js";

// Doctor `sealed-unverified`, `sealed-verify-failed`, `sealed-blob-partly-readable` (architecture.md §16.14 4e-1) with a
// fixed clock. Invented refs and holders only.

const NOW = new Date("2026-11-12T12:00:00.000Z");
const REF = "groundnote:sealed/acme/s0001@1";
const A = "h-aaaa0001";
const B = "h-bbbb0002";

function since(ageMs: number): string {
  return new Date(NOW.getTime() - ageMs).toISOString();
}

function facts(answer: Partial<VerificationAnswer>, change: Partial<VerificationFacts> = {}): VerificationFacts {
  const full = VerificationAnswer.parse({ scope: "acme", unverified: [], failed: [], partly_readable: [], dates_unbound: [], dates_stated: 0, ...answer });
  return { host: true, now: NOW, sealed: true, scopes: [{ scope: "acme", ok: true, answer: full }], ...change };
}

function statuses(findings: readonly Finding[]): Record<string, string> {
  return Object.fromEntries(findings.map((f) => [f.id, f.status]));
}

describe("doctor sealed verification (16.14 4e-1)", () => {
  it("warns from 24 hours and fails from 7 days after the version was stored", () => {
    const at = (ageMs: number): string | undefined => statuses(checkSealedVerification(facts({ unverified: [{ ref: REF, since: since(ageMs) }] })))["sealed-unverified"];
    expect(at(WARN_AFTER_MS - 1000)).toBe("ok");
    expect(at(WARN_AFTER_MS)).toBe("warn");
    expect(at(FAIL_AFTER_MS - 1000)).toBe("warn");
    expect(at(FAIL_AFTER_MS)).toBe("fail");
    const [finding] = checkSealedVerification(facts({ unverified: [{ ref: REF, since: since(FAIL_AFTER_MS) }] }));
    expect(finding?.message).toContain(REF);
    expect(finding?.remedy).toContain("keyholder run");
  });

  it("fails for a row without ok and for a blob only some holders can open (two invented holders)", () => {
    const findings = checkSealedVerification(
      facts({
        failed: [{ ref: REF, holder: B, verify_kind: "full", checked_at: "2026-11-12T11:00:00.000Z" }],
        partly_readable: [{ ref: REF, readable: [A], unreadable: [B] }],
      }),
    );
    expect(statuses(findings)).toEqual({ "sealed-unverified": "ok", "sealed-verify-failed": "fail", "sealed-blob-partly-readable": "fail", "sealed-dates-unbound": "ok" });
    expect(findings[1]?.message).toContain(`holder ${B}`);
    expect(findings[2]?.message).toContain(`readable: ${A}; not: ${B}`);
  });

  it("skips without a host, without the sealed block or without an answer, and warns for a refused scope", () => {
    const skipAll = { "sealed-unverified": "skip", "sealed-verify-failed": "skip", "sealed-blob-partly-readable": "skip", "sealed-dates-unbound": "skip" };
    expect(statuses(checkSealedVerification(facts({}, { host: false })))).toEqual(skipAll);
    expect(statuses(checkSealedVerification(facts({}, { sealed: false })))).toEqual(skipAll);
    expect(statuses(checkSealedVerification(facts({}, { scopes: null })))).toEqual(skipAll);
    const refused = checkSealedVerification(facts({}, { scopes: [{ scope: "acme", ok: false, code: "sealed-scope-off" }] }));
    expect(statuses(refused)).toEqual({ "sealed-unverified": "warn", "sealed-verify-failed": "warn", "sealed-blob-partly-readable": "warn", "sealed-dates-unbound": "warn" });
    expect(refused[0]?.message).toContain("sealed-scope-off");
  });

  it("sealed-dates-unbound (4e-1b): warns for a client version without signed days, counts host versions without a finding, green when bound", () => {
    const unbound = checkSealedVerification(facts({ dates_unbound: [{ ref: REF }], dates_stated: 2 }))[3];
    expect([unbound?.id, unbound?.status]).toEqual(["sealed-dates-unbound", "warn"]);
    expect(unbound?.message).toContain(REF);
    expect(unbound?.remedy).toContain("sealed create");
    const stated = checkSealedVerification(facts({ dates_stated: 2 }))[3];
    expect([stated?.status, stated?.message]).toEqual(["ok", expect.stringContaining("2 dated versions the host sealed")]);
    expect(statuses(checkSealedVerification(facts({})))["sealed-dates-unbound"]).toBe("ok");
  });

  it("names at most five refs and counts the rest", () => {
    const unverified = Array.from({ length: 7 }, (_, i) => ({ ref: `groundnote:sealed/acme/s000${String(i + 1)}@1`, since: since(FAIL_AFTER_MS) }));
    const [finding] = checkSealedVerification(facts({ unverified }));
    expect(finding?.message).toContain("s0005@1 and 2 more");
    expect(finding?.message).not.toContain("s0006@1");
  });
});
