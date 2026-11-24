import { describe, expect, it } from "vitest";
import { ApprovalConfig, effectivePolicy } from "../../../src/config/approval.js";
import { classifyFacts, DUE_PATTERN, type Classification, type SourceFacts } from "../../../src/decision/policy/classify.js";
import { resolveWithLimit } from "../../../src/decision/policy/intake.js";
import { NO_BRAKE_READ, NO_CONFLICT_READ, resolve, type GroundAnswer } from "../../../src/decision/policy/resolve.js";
import { RULESET } from "../../../src/decision/policy/ruleset.js";
import { ProposalRequest } from "../../../src/domain/proposal-schemas.js";
import { hasOpenConflict } from "../../../src/trust/grounds.js";
import { oneKeyScope } from "../../trust/conflicts-fixtures.js";
import { addRule, searchScopes } from "../../search/support.js";
import { NOW } from "../../support/db.js";

/* Rows 2b (open conflict) and 4a (commitment with a due date) of resolve() (#404, docs/approval-modes.md §2). Test data is invented. */

const NEUTRAL: Classification = {
  ruleset: RULESET,
  classes: [],
  exceptions: [],
  patterns: [],
  detector: [],
  sender: "internal",
  senderBasis: "sender-internal",
  error: null,
};
const DUE: Classification = { ...NEUTRAL, patterns: [DUE_PATTERN] };
const SELF: GroundAnswer = { holds: true, ground: "operator-self" };
const CONFLICTED = (): boolean => true;

const policy = (mode: string, extra: Record<string, unknown> = {}) => effectivePolicy({ approval: ApprovalConfig.parse({ mode, ...extra }) }, "acme");

describe("row 2b: an open conflict holds an adoption by mode or class", () => {
  it.each(["autonomous", "classified"])("holds in mode %s with reason contradiction and basis open-conflict", (mode) => {
    expect(resolve(NEUTRAL, policy(mode), false, null, CONFLICTED, NO_BRAKE_READ)).toEqual({ outcome: "review", reasons: ["contradiction"], basis: "open-conflict", mode });
  });

  it("comes before mode manual, a class set to review and the daily limit", () => {
    expect(resolve(NEUTRAL, policy("manual"), true, null, CONFLICTED, NO_BRAKE_READ)).toMatchObject({ basis: "open-conflict", reasons: ["contradiction"] });
    const pricing: Classification = { ...NEUTRAL, classes: ["pricing"] };
    expect(resolve(pricing, policy("autonomous", { scopes: { acme: { mode: "autonomous", classes: { pricing: "review" } } } }), false, null, CONFLICTED, NO_BRAKE_READ)).toMatchObject({ basis: "open-conflict" });
  });

  it("leaves a mandatory exception (row 2) and a trust ground (row 2a) as they are, and never asks there", () => {
    const asked: string[] = [];
    const question = (): boolean => {
      asked.push("asked");
      return true;
    };
    const excepted: Classification = { ...NEUTRAL, exceptions: ["payment"] };
    expect(resolve(excepted, policy("autonomous"), false, null, question, NO_BRAKE_READ)).toMatchObject({ basis: "exception:payment", reasons: ["payment"] });
    expect(resolve(NEUTRAL, policy("autonomous"), false, SELF, question, NO_BRAKE_READ)).toMatchObject({ outcome: "auto", basis: "trust-operator-self" });
    expect(asked).toEqual([]);
  });

  it("adopts as before without a conflict, and reports the failing ground beside the hold", () => {
    expect(resolve(NEUTRAL, policy("autonomous"), false, null, NO_CONFLICT_READ, NO_BRAKE_READ)).toMatchObject({ outcome: "auto", basis: "mode-autonomous" });
    expect(resolve(NEUTRAL, policy("autonomous"), false, { holds: false, basis: "self-conflict" }, CONFLICTED, NO_BRAKE_READ)).toEqual({
      outcome: "review",
      reasons: ["contradiction"],
      basis: "open-conflict",
      mode: "autonomous",
      trustBases: ["self-conflict"],
    });
  });

  it("reads the conflict like the ground operator-self: an opposing proposal on the same key holds, a lone proposal does not", () => {
    const db = oneKeyScope(1);
    const proposed = "acme-0002";
    expect(hasOpenConflict(db, proposed)).toBe(true);
    const context = { approval: ApprovalConfig.parse({ mode: "autonomous", max_auto_per_day: 20 }), zone: "Europe/Berlin", now: NOW, onLimit: () => undefined, onBrake: () => undefined, ground: null, agentEmails: new Set<string>() };
    expect(resolveWithLimit(db, NEUTRAL, "acme", proposed, context)).toMatchObject({ outcome: "review", reasons: ["contradiction"], basis: "open-conflict" });

    const { acme } = searchScopes();
    const lone = addRule(acme, { status: "proposed", kind: "fact", details: { subject: "entity/acme-e0001", key: "headcount", value: "7" } });
    expect(hasOpenConflict(acme, lone)).toBe(false);
    expect(resolveWithLimit(acme, NEUTRAL, "acme", lone, context)).toMatchObject({ outcome: "auto", basis: "mode-autonomous" });
  });
});

describe("row 4a: a commitment with a due date holds an adoption by mode or class", () => {
  it.each(["autonomous", "classified"])("holds in mode %s with reason mode and basis mode-hold:due", (mode) => {
    expect(resolve(DUE, policy(mode), false, null, NO_CONFLICT_READ, NO_BRAKE_READ)).toEqual({ outcome: "review", reasons: ["mode"], basis: "mode-hold:due", mode });
  });

  it("comes after mode manual and a class set to review, and before the daily limit", () => {
    expect(resolve(DUE, policy("manual"), false, null, NO_CONFLICT_READ, NO_BRAKE_READ)).toMatchObject({ basis: "mode-manual" });
    const pricing: Classification = { ...DUE, classes: ["pricing"] };
    expect(resolve(pricing, policy("autonomous", { scopes: { acme: { mode: "autonomous", classes: { pricing: "review" } } } }), false, null, NO_CONFLICT_READ, NO_BRAKE_READ)).toMatchObject({ basis: "class-review:pricing" });
    expect(resolve(DUE, policy("autonomous"), true, null, NO_CONFLICT_READ, NO_BRAKE_READ)).toMatchObject({ basis: "mode-hold:due" });
  });

  it("is no mandatory exception: a trust ground still adopts the operator's own deadline", () => {
    expect(resolve(DUE, policy("manual"), false, SELF, NO_CONFLICT_READ, NO_BRAKE_READ)).toMatchObject({ outcome: "auto", basis: "trust-operator-self", trust: "operator-self" });
  });
});

describe("classify() names a commitment with a due date (due@P)", () => {
  const source: SourceFacts = {
    sender: { kind: "mail", feeder: "service:1", auth: { from: "a@example.org", authenticationResults: ["mx.example.org; dmarc=pass header.from=example.org"] } },
    texts: [],
    hasUnreadableAttachment: false,
  };
  const request = (kind: string, details: unknown): ProposalRequest =>
    ProposalRequest.parse({
      scope: "acme",
      kind,
      statement: "Bernd schickt die Preisliste.",
      source: { kind: "mail", id: "mail:<abc@example.org>", quote: "Bernd schickt die Preisliste.", link: null },
      said_at: "2026-03-12T09:00:00Z",
      speaker: null,
      relations: [],
      keywords: [],
      valid_from: "2026-03-12",
      supersedes: null,
      details,
    }) as ProposalRequest;
  const commitment = (due: string) => ({ debtor: "entity/acme-e0001", creditor: null, due, due_basis: "stated" });
  const approval = ApprovalConfig.parse({ mode: "autonomous", internal_senders: ["example.org"], authserv_ids: ["mx.example.org"] });

  it("stores due@P for a commitment with a date, and never raises a mandatory exception for it", () => {
    const classification = classifyFacts(request("commitment", commitment("2026-12-01")), source, [], approval);
    expect(classification.patterns).toContain(DUE_PATTERN);
    expect(classification.exceptions).toEqual([]);
  });

  it("stores none for a commitment without a due date and for a rule", () => {
    expect(classifyFacts(request("commitment", commitment("none")), source, [], approval).patterns).not.toContain(DUE_PATTERN);
    expect(classifyFacts(request("rule", undefined), source, [], approval).patterns).not.toContain(DUE_PATTERN);
  });
});

describe("row 4b: the engaged sample brake holds an adoption by mode or class (D458)", () => {
  const BRAKED = (): boolean => true;

  it.each(["autonomous", "classified"])("holds in mode %s with reason mode and basis sample-brake", (mode) => {
    expect(resolve(NEUTRAL, policy(mode), false, null, NO_CONFLICT_READ, BRAKED)).toEqual({ outcome: "review", reasons: ["mode"], basis: "sample-brake", mode });
  });

  it("comes after rows 2b, 3, 4 and 4a and before the daily limit", () => {
    expect(resolve(NEUTRAL, policy("autonomous"), false, null, CONFLICTED, BRAKED)).toMatchObject({ basis: "open-conflict" });
    expect(resolve(NEUTRAL, policy("manual"), false, null, NO_CONFLICT_READ, BRAKED)).toMatchObject({ basis: "mode-manual" });
    const pricing: Classification = { ...NEUTRAL, classes: ["pricing"] };
    expect(resolve(pricing, policy("autonomous", { scopes: { acme: { mode: "autonomous", classes: { pricing: "review" } } } }), false, null, NO_CONFLICT_READ, BRAKED)).toMatchObject({
      basis: "class-review:pricing",
    });
    expect(resolve(DUE, policy("autonomous"), false, null, NO_CONFLICT_READ, BRAKED)).toMatchObject({ basis: "mode-hold:due" });
    expect(resolve(NEUTRAL, policy("autonomous"), true, null, NO_CONFLICT_READ, BRAKED)).toMatchObject({ basis: "sample-brake" });
  });

  it("never touches a mandatory exception or a trust ground (row 2a), and is not asked there", () => {
    const asked: string[] = [];
    const question = (): boolean => {
      asked.push("asked");
      return true;
    };
    expect(resolve({ ...NEUTRAL, exceptions: ["quality-gate"] }, policy("autonomous"), false, null, NO_CONFLICT_READ, question)).toMatchObject({ basis: "exception:quality-gate" });
    expect(resolve(NEUTRAL, policy("autonomous"), false, SELF, NO_CONFLICT_READ, question)).toMatchObject({ outcome: "auto", basis: "trust-operator-self" });
    expect(asked).toEqual([]);
  });
});
