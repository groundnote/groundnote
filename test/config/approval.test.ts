import { describe, expect, it } from "vitest";
import { effectivePolicy, MANDATORY_EXCEPTIONS, MODES, SENSITIVE_CLASSES, STRUCTURE_EXCEPTIONS } from "../../src/config/approval.js";
import { StartupError } from "../../src/config/errors.js";
import { parseConfig } from "../../src/config/file.js";
import { validConfig } from "../support/config.js";

function withApproval(approval: unknown): Record<string, unknown> {
  return { ...validConfig(), approval };
}

function refusalOf(json: unknown): StartupError {
  try {
    parseConfig(json);
  } catch (error) {
    if (error instanceof StartupError) return error;
    throw error;
  }
  throw new Error("expected parseConfig to refuse");
}

describe("approval config", () => {
  it("without the block every scope runs manual and every class goes to review", () => {
    const config = parseConfig(validConfig());
    expect(config.approval).toBeUndefined();
    for (const scope of ["acme", "beta", "unlisted"]) {
      const policy = effectivePolicy(config, scope);
      expect(policy.mode).toBe("manual");
      expect(Object.values(policy.classes)).toEqual(SENSITIVE_CLASSES.map(() => "review"));
    }
  });

  it.each([-1, 1.5, 100_001])("refuses %s as the limit of a grant", (limit) => {
    expect(() => parseConfig(withApproval({ mode: "classified", max_auto_structure_per_grant_per_day: limit }))).toThrow();
  });

  it("fills the defaults 20 / 1000 / 25 and the fixed switches", () => {
    const approval = parseConfig(withApproval({ mode: "classified" })).approval;
    expect(approval).toEqual({
      mode: "classified",
      scopes: {},
      max_auto_per_day: 20,
      max_auto_structure_per_day: 200,
      max_auto_structure_per_grant_per_day: 50,
      amount_threshold_eur: 1000,
      subtree_max_nodes: 25,
      internal_senders: [],
      authserv_ids: [],
      model_classifier: false,
      digest: null,
      proposal_ttl_days: 14,
    });
  });

  it("takes proposal_ttl_days from 1 to 365 or null for never, and refuses the rest (D393)", () => {
    expect(parseConfig(withApproval({ mode: "manual", proposal_ttl_days: 1 })).approval?.proposal_ttl_days).toBe(1);
    expect(parseConfig(withApproval({ mode: "manual", proposal_ttl_days: 365 })).approval?.proposal_ttl_days).toBe(365);
    expect(parseConfig(withApproval({ mode: "manual", proposal_ttl_days: null })).approval?.proposal_ttl_days).toBeNull();
    for (const bad of [0, 366, 1.5, "14"]) expect(() => parseConfig(withApproval({ mode: "manual", proposal_ttl_days: bad })), String(bad)).toThrow(StartupError);
    expect(parseConfig(validConfig()).approval).toBeUndefined();
  });

  it("requires mode inside the block and accepts each of the three modes", () => {
    expect(refusalOf(withApproval({})).message).toContain("approval.mode");
    for (const mode of MODES) expect(parseConfig(withApproval({ mode })).approval?.mode).toBe(mode);
  });

  it("resolves the scope mode before the block mode and class verdicts per mode", () => {
    const config = parseConfig(
      withApproval({
        mode: "autonomous",
        scopes: {
          acme: { mode: "classified", classes: { pricing: "auto" } },
          beta: { mode: "autonomous", classes: { legal: "review" } },
        },
      }),
    );
    expect(effectivePolicy(config, "acme")).toEqual({
      mode: "classified",
      classes: { "personal-data": "review", legal: "review", pricing: "auto", access: "review" },
    });
    expect(effectivePolicy(config, "beta")).toEqual({
      mode: "autonomous",
      classes: { "personal-data": "auto", legal: "review", pricing: "auto", access: "auto" },
    });
    expect(effectivePolicy(config, "other").mode).toBe("autonomous");
    expect(effectivePolicy(config, "toString").mode).toBe("autonomous");
  });

  it("accepts lowercase domains and addresses as internal senders with a trusted authserv-id", () => {
    const approval = parseConfig(
      withApproval({ mode: "classified", internal_senders: ["example.org", "anna@example.com"], authserv_ids: ["mx.example.org"] }),
    ).approval;
    expect(approval?.internal_senders).toEqual(["example.org", "anna@example.com"]);
    for (const sender of ["Example.org", "anna@Example.org", "localhost", "a@b"]) {
      expect(refusalOf(withApproval({ mode: "classified", internal_senders: [sender], authserv_ids: ["mx.example.org"] })).reason).toBe(
        "config-invalid",
      );
    }
  });

  describe("validator rows of §3", () => {
    it.each([
      ["approval-scope-unknown", { mode: "classified", scopes: { gamma: { mode: "manual" } } }, "approval.scopes.gamma"],
      ["approval-class-unknown", { mode: "classified", scopes: { acme: { mode: "classified", classes: { weather: "auto" } } } }, "approval.scopes.acme.classes.weather"],
      ["approval-classes-in-manual", { mode: "classified", scopes: { acme: { mode: "manual", classes: { legal: "review" } } } }, "approval.scopes.acme.classes"],
      ["approval-sender-duplicate", { mode: "classified", internal_senders: ["example.org", "example.org"], authserv_ids: ["mx.example.org"] }, "approval.internal_senders"],
      ["internal-senders-without-authserv-id", { mode: "classified", internal_senders: ["example.org"] }, "approval.authserv_ids"],
    ])("%s", (message, approval, path) => {
      const refusal = refusalOf(withApproval(approval));
      expect(refusal.reason).toBe("config-invalid");
      expect(refusal.message).toContain(`${path}: ${message}`);
    });

    it("AT7: every mandatory exception as a classes key is refused, with auto and with review", () => {
      for (const exception of MANDATORY_EXCEPTIONS) {
        for (const verdict of ["auto", "review"]) {
          const refusal = refusalOf(
            withApproval({ mode: "autonomous", scopes: { acme: { mode: "autonomous", classes: { [exception]: verdict } } } }),
          );
          expect(refusal.message, `${exception}=${verdict}`).toContain(
            `approval.scopes.acme.classes.${exception}: mandatory-exception-not-configurable`,
          );
        }
      }
    });

    it("refuses model_classifier true and a digest object as Zod literal failures", () => {
      expect(refusalOf(withApproval({ mode: "classified", model_classifier: true })).message).toContain("approval.model_classifier");
      expect(refusalOf(withApproval({ mode: "classified", digest: {} })).message).toContain("approval.digest");
    });

    it("refuses unknown keys in the block and in a scope policy", () => {
      expect(refusalOf(withApproval({ mode: "classified", exceptions: [] })).message).toContain("exceptions");
      expect(refusalOf(withApproval({ mode: "classified", scopes: { acme: { mode: "classified", limit: 3 } } })).message).toContain("limit");
    });

    it("refuses out-of-range limits", () => {
      for (const extra of [{ max_auto_per_day: -1 }, { max_auto_per_day: 1.5 }, { subtree_max_nodes: 0 }, { amount_threshold_eur: -1 }]) {
        expect(refusalOf(withApproval({ mode: "classified", ...extra })).reason).toBe("config-invalid");
      }
      expect(parseConfig(withApproval({ mode: "classified", max_auto_per_day: 0 })).approval?.max_auto_per_day).toBe(0);
    });
  });

  it("refuses every structure exception as a class key (docs/structure-adoption.md §3)", () => {
    for (const exception of STRUCTURE_EXCEPTIONS) {
      for (const verdict of ["auto", "review"]) {
        expect(() => parseConfig(withApproval({ mode: "autonomous", scopes: { acme: { mode: "autonomous", classes: { [exception]: verdict } } } })), exception).toThrow(StartupError);
      }
    }
  });
});
