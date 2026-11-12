import { describe, expect, it } from "vitest";
import { canonicalJson, parseSignedStatement } from "../../src/sealed/chain.js";
import { blobStrictEpoch, datesEpochCovers, datesMatch, type DatedVersion } from "../../src/sealed/dates.js";
import { SEALED_STATEMENTS, SealedDates } from "../../src/sealed/statements.js";
import { chainKeys, standardSet, strictSet } from "../support/sealed-chain.js";

// `SealedDates` and its pure comparison (architecture.md §16.5, §16.14 4e-1b). Every value is invented.

const HASH = "a".repeat(64);
const DATES: SealedDates = {
  v: 1, instance: "inst-a", scope: "acme", sid: "s0001", n: 1, blob_sha256: HASH, strict_epoch: 2,
  valid_until: "2027-01-31", document_date: null, at: "2026-11-12T10:00:00.000Z",
};
const VERSION: DatedVersion = { instance: "inst-a", scope: "acme", sid: "s0001", n: 1, blobSha256: HASH, validUntil: "2027-01-31", documentDate: null };

describe("SealedDates", () => {
  it("is a statement of its own namespace and needs at least one day", () => {
    expect(SEALED_STATEMENTS["groundnote-sealed-dates"]).toBe(SealedDates);
    expect(SealedDates.safeParse(DATES).success).toBe(true);
    expect(SealedDates.safeParse({ ...DATES, valid_until: null, document_date: "2026-10-01" }).success).toBe(true);
    const empty = SealedDates.safeParse({ ...DATES, valid_until: null });
    expect(empty.success).toBe(false);
    expect(empty.error?.issues.map((issue) => issue.message)).toEqual(["sealed-dates-empty"]);
  });

  it("refuses an unknown key, a missing day key, a day that names no day and strict_epoch 0", () => {
    for (const change of [{ label: "x" }, { strict_epoch: 0 }, { valid_until: "2027-02-30" }, { n: 0 }]) {
      expect(SealedDates.safeParse({ ...DATES, ...change }).success, JSON.stringify(change)).toBe(false);
    }
    const withoutKey = Object.fromEntries(Object.entries(DATES).filter(([key]) => key !== "document_date"));
    expect(SealedDates.safeParse(withoutKey).success).toBe(false);
  });

  it("parses only canonical bytes under its namespace", () => {
    expect(parseSignedStatement("groundnote-sealed-dates", Buffer.from(canonicalJson(DATES))).ok).toBe(true);
    expect(parseSignedStatement("groundnote-sealed-dates", Buffer.from(JSON.stringify(DATES, null, 1)))).toEqual({ ok: false, code: "sealed-statement-not-canonical" });
    expect(parseSignedStatement("groundnote-sealed-attest", Buffer.from(canonicalJson(DATES)))).toEqual({ ok: false, code: "sealed-statement-invalid" });
  });
});

describe("datesMatch", () => {
  it("holds for the version it names", () => {
    expect(datesMatch(DATES, VERSION)).toBe(true);
  });

  const changes: [string, Partial<DatedVersion>][] = [
    ["instance", { instance: "inst-b" }],
    ["scope", { scope: "beta" }],
    ["sid", { sid: "s0002" }],
    ["n", { n: 2 }],
    ["blob_sha256", { blobSha256: "b".repeat(64) }],
    ["valid_until", { validUntil: "2027-02-01" }],
    ["valid_until absent", { validUntil: null }],
    ["document_date added", { documentDate: "2026-10-01" }],
  ];
  for (const [field, change] of changes) {
    it(`fails for another ${field}`, () => {
      expect(datesMatch(DATES, { ...VERSION, ...change })).toBe(false);
    });
  }
});

describe("blobStrictEpoch and datesEpochCovers (S5)", () => {
  it("takes the blob's own epoch for strict and strict_epoch for standard, and never covers a lower epoch", async () => {
    const keys = await chainKeys();
    expect(blobStrictEpoch(strictSet(keys, 3))).toBe(3);
    expect(blobStrictEpoch(standardSet(keys, 5, 2))).toBe(2);
    expect(datesEpochCovers(DATES, 2)).toBe(true);
    expect(datesEpochCovers(DATES, 1)).toBe(true);
    expect(datesEpochCovers(DATES, 3)).toBe(false);
  });
});
