import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { RecipientSet, SealedConfirm, SealedPinConfirm } from "../../src/sealed/statements.js";
import type { Recipient } from "../../src/sealed/statements.js";

/** An invented key line; the schema reads its shape only. */
const KEY = `ssh-ed25519 ${"A".repeat(68)}`;
const KEY2 = `ssh-ed25519 ${"B".repeat(68)}`;
const HOLDERS = ["h-aaaaaaaa", "h-bbbbbbbb", "h-cccccccc", "h-dddddddd", "h-eeeeeeee", "h-ffffffff"] as const;
const KINDS = ["always-on", "interactive", "recovery"] as const;

function entry(kind: Recipient["kind"], holder: string, i: number): Recipient {
  const base = { holder, recipient: `age1test${String(i)}`, fingerprint: "0123456789abcdef" };
  return kind === "recovery" ? { ...base, kind } : { ...base, kind, signing_key: KEY };
}

function set(tier: "strict" | "standard", recipients: Recipient[]): unknown {
  const head = { v: 1, instance: "inst-a", scope: "acme", epoch: 1, recipients, created_at: "2026-11-10T10:00:00Z" };
  return tier === "strict"
    ? { ...head, tier, signers: [{ key: KEY, role: "online" }, { key: KEY2, role: "recovery" }], kind_floors: { "tax-id": "strict" } }
    : { ...head, tier, strict_epoch: 1 };
}

describe("sealed statements", () => {
  it("chainShape: strict without always-on, standard with exactly one, both with interactive and recovery, holders unique", () => {
    fc.assert(
      fc.property(
        fc.constantFrom("strict" as const, "standard" as const),
        fc.array(fc.tuple(fc.constantFrom(...KINDS), fc.constantFrom(...HOLDERS)), { minLength: 2, maxLength: 6 }),
        (tier, picks) => {
          const recipients = picks.map(([kind, holder], i) => entry(kind, holder, i));
          const count = (kind: Recipient["kind"]): number => picks.filter(([k]) => k === kind).length;
          const unique = new Set(picks.map(([, holder]) => holder)).size === picks.length;
          const alwaysOn = tier === "strict" ? count("always-on") === 0 : count("always-on") === 1;
          const expected = unique && alwaysOn && count("interactive") >= 1 && count("recovery") >= 1;
          expect(RecipientSet.safeParse(set(tier, recipients)).success).toBe(expected);
        },
      ),
      { numRuns: 300 },
    );
  });

  it("names the refused shapes: always-on in strict, 0 or 2 in standard, a holder twice", () => {
    const issues = (value: unknown): string[] => RecipientSet.safeParse(value).error?.issues.map((issue) => issue.message) ?? [];
    const i = entry("interactive", "h-aaaaaaaa", 1);
    const r = entry("recovery", "h-bbbbbbbb", 2);
    expect(issues(set("strict", [i, r, entry("always-on", "h-cccccccc", 3)]))).toContain("sealed-chain-always-on-in-strict");
    expect(issues(set("standard", [i, r]))).toContain("sealed-chain-always-on-count");
    expect(issues(set("standard", [i, r, entry("always-on", "h-cccccccc", 3), entry("always-on", "h-dddddddd", 4)]))).toContain("sealed-chain-always-on-count");
    expect(issues(set("strict", [i, entry("recovery", "h-aaaaaaaa", 2)]))).toContain("sealed-chain-holder-twice");
  });

  it("a strict chain needs an online and a recovery signer, each key once; a standard chain carries no signers", () => {
    const base = set("strict", [entry("interactive", "h-aaaaaaaa", 1), entry("recovery", "h-bbbbbbbb", 2)]) as Record<string, unknown>;
    const withSigners = (signers: unknown): boolean => RecipientSet.safeParse({ ...base, signers }).success;
    expect(withSigners([{ key: KEY, role: "online" }, { key: KEY2, role: "recovery" }])).toBe(true);
    expect(withSigners([{ key: KEY, role: "online" }, { key: KEY2, role: "online" }])).toBe(false);
    expect(withSigners([{ key: KEY, role: "recovery" }, { key: KEY2, role: "recovery" }])).toBe(false);
    expect(withSigners([{ key: KEY, role: "online" }, { key: KEY, role: "recovery" }])).toBe(false);
    expect(withSigners([KEY, KEY2])).toBe(false);
    const standard = set("standard", [entry("interactive", "h-aaaaaaaa", 1), entry("recovery", "h-bbbbbbbb", 2), entry("always-on", "h-cccccccc", 3)]) as Record<string, unknown>;
    expect(RecipientSet.safeParse(standard).success).toBe(true);
    expect(RecipientSet.safeParse({ ...standard, signers: base.signers }).success).toBe(false);
    const withoutStrictEpoch = { ...standard };
    delete withoutStrictEpoch.strict_epoch;
    expect(RecipientSet.safeParse(withoutStrictEpoch).success).toBe(false);
  });

  it("SealedConfirm carries a label exactly for an entity subject", () => {
    const confirm = { v: 1, instance: "inst-a", scope: "acme", sid: "s0001", n: 1, blob_sha256: "a".repeat(64), at: "2026-11-10T10:00:00Z" };
    const entity = { type: "entity", ref: "entity/acme-e0001" };
    expect(SealedConfirm.safeParse({ ...confirm, subject: entity, subject_label: "Erika Beispiel" }).success).toBe(true);
    expect(SealedConfirm.safeParse({ ...confirm, subject: entity }).success).toBe(false);
    expect(SealedConfirm.safeParse({ ...confirm, subject: { type: "unresolved" }, subject_label: "Erika Beispiel" }).success).toBe(false);
  });

  it("SealedPinConfirm is strict about its keys", () => {
    const pin = { v: 1, instance: "inst-a", scope: "acme", tier: "strict", epoch: 2, set_sha256: "b".repeat(64), holder: "h-aaaaaaaa", at: "2026-11-10T10:00:00Z" };
    expect(SealedPinConfirm.safeParse(pin).success).toBe(true);
    expect(SealedPinConfirm.safeParse({ ...pin, extra: true }).success).toBe(false);
  });
});
