import { beforeAll, describe, expect, it } from "vitest";
import type { SealedContext } from "../../src/sealed/chain.js";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { canonicalJson, FUTURE_SKEW_MS, parseSignedStatement } from "../../src/sealed/chain.js";
import { notInFuture, OPERATION_MAX_DAYS, operationLifetime, revocationState, verifyOperation } from "../../src/sealed/operation.js";
import { SEALED_ENROLL_NAMESPACE, sshFingerprint } from "../../src/sealed/ssh-signature.js";
import type { SealedNamespace, SealedStatementOf, StrictRecipientSet } from "../../src/sealed/statements.js";
import { SEALED_STATEMENTS, SealedOperationRef, SealedScopeName, SealedSid } from "../../src/sealed/statements.js";
import { KEYGEN, recipientEntry, signStatement, sshKey, tagRecipient, x25519Recipient } from "../helpers/sealed-keys.js";
import type { SshTestKey } from "../helpers/sealed-keys.js";

const NOW = new Date("2026-11-10T10:00:00.000Z");
const AT = NOW.toISOString();
const DAY = 24 * 60 * 60 * 1000;
const H = "a".repeat(64);
const STATE = "0123456789abcdef0123456789abcdef";
const signed = { v: 1, instance: "inst-a", scope: "acme" } as const;
const holder = "h-aaaaaaaa";
const entity = { type: "entity", ref: "entity/acme-e0001" } as const;

function at(offsetMs: number): string {
  return new Date(NOW.getTime() + offsetMs).toISOString();
}

function operation(change: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    ...signed,
    op: "op-abcdef123456",
    purpose: { code: "tax-filing", note: "Erfundener Zweck" },
    refs: [{ ref: "groundnote:sealed/acme/s0001@1", kind: "tax-id", subject: entity, subject_label: "Erika Beispiel" }],
    requesters: ["service:3"],
    sinks: ["endpoint:tax-office"],
    max_releases: 2,
    not_after: at(DAY),
    created_at: AT,
    ...change,
  };
}

/** One valid example per namespace this PR adds (16.14 4a). */
const NEW_STATEMENTS = {
  "groundnote-sealed-op": operation({ refs: [{ ref: "groundnote:sealed/acme/s0001", kind: "tax-id", subject: entity, subject_label: "Erika Beispiel", sealed_label: "E. Beispiel", named: { by: "service:3", at: AT } }] }),
  "groundnote-sealed-revoke-receipt": { ...signed, holder, revoke_sha256: H, state_id: STATE, at: AT },
  "groundnote-sealed-outcome": { ...signed, holder, release_id: "rel-abcdef123456", op: "op-abcdef123456", ref: "groundnote:sealed/acme/s0001@1", blob_sha256: H, outcome: "denied", reason: "cap", sink: "caller", decided_at: AT, state_id: STATE, journal_lines: 2, journal_sha256: "1".repeat(64), journal_prev: "0".repeat(64) },
  "groundnote-sealed-delivery": { ...signed, holder, release_id: "rel-abcdef123456", op: "op-abcdef123456", sink: "endpoint:tax-office", delivered_at: AT },
  "groundnote-sealed-reseal-start": { ...signed, holder, run: "rs-abcdef123456", tier: "standard", epoch: 2, set_sha256: H, started_at: AT },
  "groundnote-sealed-reseal-map": { ...signed, holder, run: "rs-abcdef123456", sid: "s0001", n: 1, old_sha256: H, new_sha256: "b".repeat(64), at: AT },
  "groundnote-sealed-reseal-end": { ...signed, holder, run: "rs-abcdef123456", count: 0, ended_at: AT },
  "groundnote-sealed-holder-state": { ...signed, holder, state_id: STATE, nonce: "c".repeat(64), at: AT },
  "groundnote-sealed-revocation-list": { ...signed, holder, state_id: STATE, revoke_sha256: ["0".repeat(64), H], at: AT },
} satisfies Partial<Record<SealedNamespace, unknown>>;

function parses(namespace: SealedNamespace, value: unknown): boolean {
  return SEALED_STATEMENTS[namespace].safeParse(value).success;
}

function without(value: Record<string, unknown>, key: string): Record<string, unknown> {
  return Object.fromEntries(Object.entries(value).filter(([name]) => name !== key));
}

describe("sealed statements of PR 4 (16.14 4a)", () => {
  it("every new statement survives the canonical round trip", () => {
    for (const [namespace, statement] of Object.entries(NEW_STATEMENTS) as [keyof typeof NEW_STATEMENTS, unknown][]) {
      const text = canonicalJson(statement);
      const parsed = parseSignedStatement(namespace, Buffer.from(text, "utf8"));
      expect(parsed, namespace).toMatchObject({ ok: true, text });
      if (parsed.ok) expect(canonicalJson(parsed.statement), namespace).toBe(text);
    }
  });

  it("every namespace is unique and none is the enrollment, the channel or the dropped head", () => {
    const namespaces = Object.keys(SEALED_STATEMENTS);
    for (const forbidden of [SEALED_ENROLL_NAMESPACE, "groundnote-sealed-channel", "groundnote-sealed-revocation-head"]) expect(namespaces).not.toContain(forbidden);
    expect(namespaces.filter((namespace) => !namespace.startsWith("groundnote-sealed-"))).toEqual([]);
    expect(Object.keys(NEW_STATEMENTS).filter((namespace) => !namespaces.includes(namespace))).toEqual([]);
  });

  it("refuses an outcome or delivery without holder and a receipt without state_id", () => {
    expect(parses("groundnote-sealed-outcome", without(NEW_STATEMENTS["groundnote-sealed-outcome"], "holder"))).toBe(false);
    expect(parses("groundnote-sealed-delivery", without(NEW_STATEMENTS["groundnote-sealed-delivery"], "holder"))).toBe(false);
    expect(parses("groundnote-sealed-revoke-receipt", without(NEW_STATEMENTS["groundnote-sealed-revoke-receipt"], "state_id"))).toBe(false);
  });

  it("an outcome names a reason exactly for a denial, and only one of the closed list", () => {
    const outcome = NEW_STATEMENTS["groundnote-sealed-outcome"];
    expect(parses("groundnote-sealed-outcome", { ...outcome, outcome: "released", reason: null })).toBe(true);
    expect(parses("groundnote-sealed-outcome", { ...outcome, outcome: "released" })).toBe(false);
    expect(parses("groundnote-sealed-outcome", { ...outcome, reason: null })).toBe(false);
    expect(parses("groundnote-sealed-outcome", { ...outcome, reason: "DE123" })).toBe(false);
    expect(parses("groundnote-sealed-outcome", { ...outcome, ref: "groundnote:sealed/acme/s0001" })).toBe(false);
  });

  it("a revocation list is strictly ascending", () => {
    const list = NEW_STATEMENTS["groundnote-sealed-revocation-list"];
    expect(parses("groundnote-sealed-revocation-list", { ...list, revoke_sha256: [] })).toBe(true);
    expect(parses("groundnote-sealed-revocation-list", { ...list, revoke_sha256: [H, "0".repeat(64)] })).toBe(false);
    expect(parses("groundnote-sealed-revocation-list", { ...list, revoke_sha256: [H, H] })).toBe(false);
  });

  it("bounds the sinks of an operation at 10 and a revocation list at 10 000 hashes", () => {
    const endpoints = (count: number): string[] => Array.from({ length: count }, (_, i) => `endpoint:sink-${String(i)}`);
    expect(parses("groundnote-sealed-op", operation({ sinks: endpoints(10) }))).toBe(true);
    expect(parses("groundnote-sealed-op", operation({ sinks: endpoints(11) }))).toBe(false);
    const hashes = (count: number): string[] => Array.from({ length: count }, (_, i) => i.toString(16).padStart(64, "0"));
    const list = NEW_STATEMENTS["groundnote-sealed-revocation-list"];
    expect(parses("groundnote-sealed-revocation-list", { ...list, revoke_sha256: hashes(10_000) })).toBe(true);
    expect(parses("groundnote-sealed-revocation-list", { ...list, revoke_sha256: hashes(10_001) })).toBe(false);
  });

  it("a re-seal start binds its epoch by the set hash", () => {
    expect(parses("groundnote-sealed-reseal-start", without(NEW_STATEMENTS["groundnote-sealed-reseal-start"], "set_sha256"))).toBe(false);
  });

  it("refLabels: a label only for an entity, sealed_label and named only beside subject_label", () => {
    const issues = (value: unknown): string[] => SealedOperationRef.safeParse(value).error?.issues.map((issue) => issue.message) ?? [];
    const ref = { ref: "groundnote:sealed/acme/s0001@1", kind: "tax-id" };
    const named = { by: "service:3", at: AT };
    expect(issues({ ...ref, subject: entity, subject_label: "Erika Beispiel", sealed_label: "E. Beispiel", named })).toEqual([]);
    expect(issues({ ...ref, subject: entity })).toContain("sealed-label-missing");
    expect(issues({ ...ref, subject: { type: "unresolved" }, subject_label: "Erika Beispiel" })).toContain("sealed-label-without-entity");
    expect(issues({ ...ref, subject: { type: "unresolved" }, sealed_label: "E. Beispiel" })).toContain("sealed-label-detail-without-label");
    expect(issues({ ...ref, subject: { type: "external", system: "crm", key: "k-1" }, named })).toContain("sealed-label-detail-without-label");
  });
});

describe("operationLifetime and notInFuture", () => {
  const life = (notAfter: number, createdAt = 0, maxDays?: number): string | null => {
    const result = operationLifetime({ not_after: at(notAfter), created_at: at(createdAt) }, NOW, maxDays);
    return result.ok ? null : result.code;
  };

  it("takes 7 days and refuses 7 days + 1 ms, from the clock and from created_at", () => {
    expect(OPERATION_MAX_DAYS).toBe(7);
    expect(life(7 * DAY)).toBeNull();
    expect(life(7 * DAY + 1)).toBe("sealed-operation-lifetime");
    expect(life(7 * DAY - DAY, -DAY)).toBeNull();
    expect(life(7 * DAY - DAY + 1, -DAY)).toBe("sealed-operation-lifetime");
  });

  it("lowers the bound to 3 days by the argument and never raises it above 7", () => {
    expect(life(3 * DAY, 0, 3)).toBeNull();
    expect(life(3 * DAY + 1, 0, 3)).toBe("sealed-operation-lifetime");
    expect(life(2 * DAY + 1, -DAY, 3)).toBe("sealed-operation-lifetime");
    expect(life(7 * DAY + 1, 0, 30)).toBe("sealed-operation-lifetime");
    expect(() => life(DAY, 0, 0)).toThrow(RangeError);
  });

  it("takes created_at at now + 5 min and refuses + 5 min + 1 ms", () => {
    expect(life(DAY, FUTURE_SKEW_MS)).toBeNull();
    expect(life(DAY, FUTURE_SKEW_MS + 1)).toBe("sealed-operation-lifetime");
  });

  it("notInFuture takes now + 5 min and refuses + 5 min + 1 ms", () => {
    expect(notInFuture(at(FUTURE_SKEW_MS), NOW)).toEqual({ ok: true });
    expect(notInFuture(at(FUTURE_SKEW_MS + 1), NOW)).toEqual({ ok: false, code: "sealed-statement-future" });
  });

  it("refuses an instant it cannot read, never takes it (fail-closed)", () => {
    const refused = { ok: false, code: "sealed-operation-lifetime" };
    expect(operationLifetime({ not_after: "garbage", created_at: AT }, NOW)).toEqual(refused);
    expect(operationLifetime({ not_after: at(DAY), created_at: "garbage" }, NOW)).toEqual(refused);
    expect(operationLifetime({ not_after: at(DAY), created_at: AT }, new Date(Number.NaN))).toEqual(refused);
    expect(notInFuture("garbage", NOW)).toEqual({ ok: false, code: "sealed-statement-future" });
    expect(notInFuture(AT, new Date(Number.NaN))).toEqual({ ok: false, code: "sealed-statement-future" });
  });
});

describe("revocationState", () => {
  type Revoke = SealedStatementOf<"groundnote-sealed-revoke">;
  const revoke = (action: Revoke["action"], offsetMs: number, target = "s0001", scope = "acme"): Revoke => ({ ...signed, scope, action, target, at: at(offsetMs) });
  const state = (revocations: Revoke[]): string => revocationState(revocations, SealedScopeName.parse("acme"), SealedSid.parse("s0001"));

  it("takes scope and sid only branded, so the two cannot be swapped", () => {
    const scope = SealedScopeName.parse("acme");
    const sid = SealedSid.parse("s0001");
    // @ts-expect-error -- a sid in the place of the scope does not compile
    expect(revocationState([], sid, scope)).toBe("open");
    // @ts-expect-error -- a plain string is no scope
    expect(revocationState([], "acme", sid)).toBe("open");
  });

  it("lock and unlock with equal at give lock, in either order", () => {
    expect(state([revoke("lock", 0), revoke("unlock", 0)])).toBe("locked");
    expect(state([revoke("unlock", 0), revoke("lock", 0)])).toBe("locked");
    expect(state([revoke("lock", 0), revoke("unlock", 1)])).toBe("open");
    expect(state([revoke("unlock", 1), revoke("lock", 0)])).toBe("open");
  });

  it("delete holds after a later unlock; another sid and revoke-op do not count", () => {
    expect(state([revoke("delete", 0), revoke("unlock", 1)])).toBe("deleted");
    expect(state([revoke("lock", 0, "s0002"), revoke("revoke-op", 0, "op-abcdef123456")])).toBe("open");
  });

  it("an unlock of scope B never opens the same sid locked in scope A, and B's lock or delete never binds A", () => {
    expect(state([revoke("lock", 0), revoke("unlock", 1, "s0001", "beta")])).toBe("locked");
    expect(state([revoke("lock", 0, "s0001", "beta"), revoke("delete", 0, "s0001", "beta")])).toBe("open");
  });
});

describe("verifyOperation", () => {
  const ctxA: SealedContext = { keygen: KEYGEN, instance: "inst-a", scope: "acme" };
  let signerA: SshTestKey;
  let signerB: SshTestKey;
  let strictA: StrictRecipientSet;

  beforeAll(async () => {
    signerA = sshKey("ed25519");
    signerB = sshKey("ed25519");
    const recoveryA = sshKey("ed25519");
    strictA = {
      ...signed, tier: "strict", epoch: 1, created_at: AT, kind_floors: {},
      recipients: [recipientEntry("interactive", tagRecipient(), sshKey("ed25519").publicKey), recipientEntry("recovery", await x25519Recipient())],
      signers: [{ key: signerA.publicKey, role: "online" }, { key: recoveryA.publicKey, role: "recovery" }],
    };
  });

  const codeOf = async (key: SshTestKey, statement: unknown): Promise<string | null> => {
    const result = await verifyOperation(ctxA, strictA, signStatement(key, "groundnote-sealed-op", statement));
    return result.ok ? null : result.code;
  };

  it("takes an operation of scope A signed by A's signer", async () => {
    const result = await verifyOperation(ctxA, strictA, signStatement(signerA, "groundnote-sealed-op", operation()));
    expect(result).toMatchObject({ ok: true, statement: { op: "op-abcdef123456" }, signer: { fingerprint: sshFingerprint(signerA.publicKey), role: "online" } });
  });

  const foreignRefs = [{ ref: "groundnote:sealed/beta/s0001@1", kind: "tax-id", subject: entity, subject_label: "Erika Beispiel" }];

  it("refuses an operation of scope A naming a ref of scope B", async () => {
    expect(await codeOf(signerA, operation({ refs: foreignRefs }))).toBe("sealed-operation-ref-scope");
  });

  it("checks the refs before ssh-keygen is spawned", async () => {
    const stub: SealedContext = { ...ctxA, keygen: join(tmpdir(), "sealed-no-such-ssh-keygen") };
    const foreign = signStatement(signerA, "groundnote-sealed-op", operation({ refs: foreignRefs }));
    expect(await verifyOperation(stub, strictA, foreign)).toEqual({ ok: false, code: "sealed-operation-ref-scope" });
    await expect(verifyOperation(stub, strictA, signStatement(signerA, "groundnote-sealed-op", operation()))).rejects.toThrow();
  });

  it("refuses an operation of scope A signed by B's signer", async () => {
    expect(await codeOf(signerB, operation())).toBe("sealed-operation-signer");
  });

  it("throws when the strict chain of scope B is passed for scope A, before anything is read", async () => {
    const strictB: StrictRecipientSet = { ...strictA, scope: "beta", signers: [{ key: signerB.publicKey, role: "online" }, ...strictA.signers.slice(1)] };
    await expect(verifyOperation(ctxA, strictB, signStatement(signerB, "groundnote-sealed-op", operation()))).rejects.toThrow(/another instance or scope/);
    await expect(verifyOperation(ctxA, { ...strictA, instance: "inst-b" }, signStatement(signerA, "groundnote-sealed-op", operation()))).rejects.toThrow(/another instance or scope/);
  });

  it("refuses an operation of another scope or instance than the context", async () => {
    expect(await codeOf(signerA, operation({ scope: "beta" }))).toBe("sealed-wrong-scope");
    expect(await codeOf(signerA, operation({ instance: "inst-b" }))).toBe("sealed-wrong-instance");
  });
});
