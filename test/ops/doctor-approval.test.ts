import { describe, expect, it } from "vitest";
import { ApprovalConfig } from "../../src/config/approval.js";
import { checkInternalParticipants } from "../../src/ops/doctor/approval-checks.js";

const ADDRESS = "chef@example.org";
const approval = (input: unknown): ApprovalConfig => ApprovalConfig.parse(input);

describe("doctor: approval-participants (threat model FE6)", () => {
  it("warns for autonomous with internal_participants, also when the mode comes from the block", () => {
    for (const config of [
      approval({ mode: "classified", scopes: { acme: { mode: "autonomous", internal_participants: [ADDRESS] } } }),
      approval({ mode: "autonomous", scopes: { acme: { mode: "autonomous", internal_participants: [ADDRESS] } } }),
    ]) {
      const found = checkInternalParticipants({ approval: config });
      expect(found).toMatchObject({ id: "approval-participants", status: "warn" });
      expect(found.message).toContain("acme (personal-data, legal, pricing)");
      expect(found.remedy).toContain("internal_participants");
    }
  });

  it("warns for classified with one class on auto and names only that class", () => {
    const found = checkInternalParticipants({ approval: approval({ mode: "classified", scopes: { acme: { mode: "classified", classes: { legal: "auto" }, internal_participants: [ADDRESS] } } }) });
    expect(found.status).toBe("warn");
    expect(found.message).toContain("acme (legal)");
  });

  it("does not warn when autonomous sets all three classes to review", () => {
    const classes = { "personal-data": "review", legal: "review", pricing: "review" };
    expect(checkInternalParticipants({ approval: approval({ mode: "autonomous", scopes: { acme: { mode: "autonomous", classes, internal_participants: [ADDRESS] } } }) }).status).toBe("ok");
  });

  it("does not warn for classified without an auto class, or for manual", () => {
    for (const mode of ["classified", "manual"]) {
      expect(checkInternalParticipants({ approval: approval({ mode, scopes: { acme: { mode, internal_participants: [ADDRESS] } } }) }).status).toBe("ok");
    }
  });

  it("names every scope at risk and leaves the others out", () => {
    const found = checkInternalParticipants({
      approval: approval({
        mode: "classified",
        scopes: { a: { mode: "autonomous", internal_participants: [ADDRESS] }, b: { mode: "classified", classes: { pricing: "auto" }, internal_participants: [ADDRESS] }, c: { mode: "classified", internal_participants: [ADDRESS] } },
      }),
    });
    expect(found.message).toContain("a (personal-data, legal, pricing)");
    expect(found.message).toContain("b (pricing)");
    expect(found.message).not.toContain("c (");
  });

  it("skips without a list of participants, without the block and with no readable config", () => {
    expect(checkInternalParticipants({ approval: approval({ mode: "autonomous", scopes: { acme: { mode: "autonomous" } } }) }).status).toBe("skip");
    expect(checkInternalParticipants({ approval: undefined }).status).toBe("skip");
    expect(checkInternalParticipants(undefined).status).toBe("skip");
  });
});
