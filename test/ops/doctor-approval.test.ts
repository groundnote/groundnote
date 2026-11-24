import { describe, expect, it } from "vitest";
import { ApprovalConfig } from "../../src/config/approval.js";
import { checkAutoSample, checkInternalParticipants, checkOperatorMailboxes, checkProposalExpiry, checkSampleBrake } from "../../src/ops/doctor/approval-checks.js";
import type { OpsStatus } from "../../src/ops/schemas.js";

const ADDRESS = "chef@example.org";
const approval = (input: unknown): ApprovalConfig => ApprovalConfig.parse(input);

describe("doctor: operator-mailboxes (architecture.md §17.9 S2, option B)", () => {
  it("shows the declaration and the scopes that use it; skips without a mailbox or a readable config", () => {
    const declared = { address: ADDRESS, senders: "person-only" };
    const found = checkOperatorMailboxes({ approval: approval({ mode: "manual", operator_mailboxes: [declared], scopes: { acme: { mode: "manual", trust: ["operator-self"] }, beta: { mode: "manual" } } }) });
    expect(found).toMatchObject({ id: "operator-mailboxes", status: "ok" });
    expect(found.message).toBe(`declared person-only: ${ADDRESS} (operator-self in acme); an agent, app, delegate or rule that sends from one breaks the declaration`);
    expect(checkOperatorMailboxes({ approval: approval({ mode: "manual", operator_mailboxes: [declared] }) }).message).toContain("(no scope uses operator-self)");
    expect(checkOperatorMailboxes({ approval: approval({ mode: "manual" }) }).status).toBe("skip");
    expect(checkOperatorMailboxes({}).status).toBe("skip");
    expect(checkOperatorMailboxes(undefined).status).toBe("skip");
  });
});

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

describe("doctor: approval-expiry (D393)", () => {
  const status = (scopes: { scope: string; proposals_expiring?: number | null }[]) => ({ scopes }) as unknown as OpsStatus;

  it("warns with how many proposals expire at the next tick, per scope", () => {
    const found = checkProposalExpiry(status([{ scope: "acme", proposals_expiring: 12 }, { scope: "beta", proposals_expiring: 0 }]));
    expect(found).toMatchObject({ id: "approval-expiry", status: "warn" });
    expect(found.message).toContain("12 proposals expire at the next tick (acme 12, beta 0)");
    expect(found.remedy).toContain("proposal_ttl_days: null");
  });

  it("is ok when nothing expires at the next tick", () => {
    expect(checkProposalExpiry(status([{ scope: "acme", proposals_expiring: 0 }]))).toMatchObject({ id: "approval-expiry", status: "ok" });
  });

  it("skips without expiry and without an answer of the service", () => {
    expect(checkProposalExpiry(status([{ scope: "acme", proposals_expiring: null }, { scope: "beta" }])).status).toBe("skip");
    expect(checkProposalExpiry(undefined).status).toBe("skip");
  });
});

describe("approval-sample and approval-brake (D458)", () => {
  const status = (scopes: { scope: string; auto_sample?: { open_overdue: number; brake: { engaged: boolean; judged: number; wrong: number } } }[]) => ({ scopes }) as unknown as OpsStatus;
  const quiet = { open_overdue: 0, brake: { engaged: false, judged: 4, wrong: 1 } };

  it("warns while an item is open longer than 14 days, never fails for silence", () => {
    expect(checkAutoSample(status([{ scope: "acme", auto_sample: quiet }]))).toMatchObject({ id: "approval-sample", status: "ok" });
    const found = checkAutoSample(status([{ scope: "acme", auto_sample: { ...quiet, open_overdue: 3 } }, { scope: "beta", auto_sample: quiet }]));
    expect(found).toMatchObject({ id: "approval-sample", status: "warn" });
    expect(found.message).toBe("sample items open longer than 14 days: acme 3");
    expect(checkAutoSample(status([{ scope: "acme" }]))).toMatchObject({ status: "skip" });
    expect(checkAutoSample(undefined)).toMatchObject({ status: "skip" });
  });

  it("fails while a brake is engaged and names the release", () => {
    expect(checkSampleBrake(status([{ scope: "acme", auto_sample: quiet }]))).toMatchObject({ id: "approval-brake", status: "ok" });
    const found = checkSampleBrake(status([{ scope: "acme", auto_sample: { open_overdue: 0, brake: { engaged: true, judged: 5, wrong: 2 } } }]));
    expect(found).toMatchObject({ id: "approval-brake", status: "fail" });
    expect(found.message).toContain("acme (2 of 5 wrong)");
    expect(found.remedy).toContain("groundnote approval brake release");
  });
});
