import { describe, expect, it } from "vitest";
import {
  attachmentRef,
  parseRuleRef,
  RULE_REF,
  ruleId,
  ruleRef,
  scopeOfRuleId,
  sourceRef,
} from "../../src/domain/ids.js";
import { MailId } from "../../src/domain/schemas.js";
import { ENDPOINT, parseEndpoint } from "../../src/graph/ids.js";

describe("ids and refs", () => {
  it("pads rule ids to four digits and keeps longer numbers", () => {
    expect(ruleId("acme", 1)).toBe("acme-0001");
    expect(ruleId("my-scope", 12345)).toBe("my-scope-12345");
    expect(() => ruleId("Acme", 1)).toThrow(RangeError);
    expect(() => ruleId("acme", 0)).toThrow(RangeError);
  });

  it("derives the scope by dropping the trailing number", () => {
    expect(scopeOfRuleId("my-scope-0001")).toBe("my-scope");
    expect(scopeOfRuleId("acme-001")).toBeNull();
    expect(scopeOfRuleId("acme")).toBeNull();
  });

  it("formats and parses rule refs", () => {
    expect(ruleRef("acme-0001")).toBe("rule/acme-0001");
    expect(ruleRef("acme-0001", 2)).toBe("rule/acme-0001@2");
    expect(parseRuleRef("rule/acme-0001@2")).toEqual({ id: "acme-0001", scope: "acme", version: 2 });
    expect(parseRuleRef("rule/acme-0001")).toEqual({ id: "acme-0001", scope: "acme", version: null });
    expect(parseRuleRef("rule/acme-0001@0")).toBeNull();
    expect(RULE_REF.test("rule/acme-0001@0")).toBe(false);
    expect(sourceRef("mail:<a@b>")).toBe("source/mail:<a@b>");
    expect(attachmentRef("mail:<a@b>", 2)).toBe("attachment/mail:<a@b>#2");
  });
});

describe("graph endpoints (src/graph/ids.ts)", () => {
  it("takes the mail part of a source or attachment endpoint exactly as MailId", () => {
    for (const id of ["mail:<a@example.org>", `mail:<${"a".repeat(996)}>`]) {
      expect(MailId.safeParse(id).success, id.slice(0, 20)).toBe(true);
      expect(ENDPOINT.test(`source/${id}`)).toBe(true);
      expect(ENDPOINT.test(`attachment/${id}#1`)).toBe(true);
    }
    for (const id of [`mail:<${"a".repeat(997)}>`, "mail:<a b>", "mail:<a b>", "mail:<a b>", "mail:<a‮b>", "mail:<a=é>", "mail:<>"]) {
      expect(MailId.safeParse(id).success, id.slice(0, 20)).toBe(false);
      expect(ENDPOINT.test(`source/${id}`), id.slice(0, 20)).toBe(false);
      expect(parseEndpoint(`attachment/${id}#1`)).toBeNull();
    }
  });
});
