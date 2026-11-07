import { describe, expect, it } from "vitest";
import { IdentityMatch, Identifier, IDENTIFIER_KINDS, MergeRecord, NewEntity, Sighting, SplitRecord, isDeterministic, normalizeIdentifierValue, type IdentifierKind } from "../../../src/contracts/identity.js";
import { schemaContract } from "../../fixtures/contracts/conformance.js";
import { fixtures, validFixture } from "../../fixtures/contracts/index.js";

schemaContract("identity/identifier", Identifier);
schemaContract("identity/sighting", Sighting);
schemaContract("identity/new-entity", NewEntity);
schemaContract("identity/identity-match", IdentityMatch);
schemaContract("identity/merge-record", MergeRecord);
schemaContract("identity/split-record", SplitRecord);

describe("IdentityMatch", () => {
  it("has an example of every person stage", () => {
    const stages = fixtures("identity/identity-match").valid.map((f) => IdentityMatch.parse(f.value).person.stage);
    expect(new Set(stages)).toEqual(new Set(["conflict", "identifier", "name", "none", "organisation-only", "pending"]));
  });
});

describe("normalizeIdentifierValue", () => {
  it.each<[IdentifierKind, string, string]>([
    ["email", "  Anna.Beispiel@Example.ORG ", "anna.beispiel@example.org"],
    ["domain", " Example.ORG", "example.org"],
    ["phone_e164", " +49 (30) 123-45/67.8 ", "+493012345678"],
    ["phone_e164", "+4930123", "+4930123"],
    ["phone_e164", "+49 (0)30 1234567", "+49301234567"],
    ["aad_object_id", " 0000-AAAA ", "0000-AAAA"],
    ["external", " Contact-77 ", "Contact-77"],
    ["notion_user", "User-1", "User-1"],
  ])("%s %j becomes %j", (kind, value, expected) => {
    expect(normalizeIdentifierValue(kind, value)).toBe(expected);
  });

  it("is idempotent for every kind", () => {
    for (const kind of IDENTIFIER_KINDS) {
      const once = normalizeIdentifierValue(kind, "  +49 (30) Mixed.Value@Example.ORG ");
      expect(normalizeIdentifierValue(kind, once)).toBe(once);
    }
  });

  it("gives what `Sighting` accepts, for every normalized kind", () => {
    const base = validFixture("identity/sighting", "authenticated-address", Sighting);
    const of = (kind: IdentifierKind, value: string): unknown => ({ ...base, kind, value: normalizeIdentifierValue(kind, value) });
    expect(Sighting.safeParse(of("email", " Anna@Example.ORG ")).success).toBe(true);
    expect(Sighting.safeParse(of("domain", " Example.ORG ")).success).toBe(true);
    expect(Sighting.safeParse(of("phone_e164", "+49 (0)30 1234567")).success).toBe(true);
  });
});

describe("isDeterministic", () => {
  const base = validFixture("identity/sighting", "authenticated-address", Sighting);
  const of = (overrides: Partial<Sighting>): Sighting => Sighting.parse({ ...base, ...overrides });

  it("takes an address only with its authentication", () => {
    expect(isDeterministic(of({}))).toBe(true);
    expect(isDeterministic(of({ authenticated: false }))).toBe(false);
  });

  it("a Jamie participant with an address comes as `email`", () => {
    expect(isDeterministic(validFixture("identity/sighting", "jamie-participant-as-address", Sighting))).toBe(true);
  });

  it.each(["aad_object_id", "notion_user", "clickup_user"] as const)("takes the directory id %s without authentication", (kind) => {
    expect(isDeterministic(of({ kind, value: "id-1", authenticated: false }))).toBe(true);
  });

  it.each([
    ["jamie_participant", null, "anna@example.org"],
    ["jamie_participant", null, "Speaker 2"],
    ["phone_e164", null, "+49301234567"],
    ["domain", null, "example.org"],
    ["external", "hubspot", "contact-77"],
  ] as const)("never takes %s %s %s, authenticated or not", (kind, system, value) => {
    expect(isDeterministic(of({ kind, system, value, authenticated: true }))).toBe(false);
    expect(isDeterministic(of({ kind, system, value, authenticated: false }))).toBe(false);
  });

  it.each(IDENTIFIER_KINDS)("never takes a role address of kind %s", (kind) => {
    const value = kind === "phone_e164" ? "+49301234567" : kind === "domain" ? "example.org" : kind === "email" ? "info@example.org" : "id-1";
    expect(isDeterministic(of({ kind, system: kind === "external" ? "hubspot" : null, value, role_address: true }))).toBe(false);
  });

  it("says the same as the role sighting of the fixtures", () => {
    expect(isDeterministic(validFixture("identity/sighting", "role-address", Sighting))).toBe(false);
  });
});
