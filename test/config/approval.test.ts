import { describe, expect, it } from "vitest";
import { effectivePolicy, MANDATORY_EXCEPTIONS, MODES, sampleJudgeOf, SENSITIVE_CLASSES, STRUCTURE_EXCEPTIONS } from "../../src/config/approval.js";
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
      operator_mailboxes: [],
      model_classifier: false,
      digest: null,
      proposal_ttl_days: 14,
      auto_sample: { size: 10 },
    });
  });

  it("D458: auto_sample.size is 1 to 50, strict; the brake has no key in the config", () => {
    expect(parseConfig(withApproval({ mode: "autonomous", auto_sample: { size: 50 } })).approval?.auto_sample).toEqual({ size: 50 });
    for (const auto_sample of [{ size: 0 }, { size: 51 }, { size: 10, wrong_share: 0.5 }]) {
      expect(() => parseConfig(withApproval({ mode: "autonomous", auto_sample })), JSON.stringify(auto_sample)).toThrow();
    }
  });

  it("D490: the sample judge is off by default, needs its block, and only where the scope allows its provider", () => {
    const judge = { provider: "anthropic", model: "judge-model" };
    const scopes = [
      { name: "acme", providers_allowed: ["local", "anthropic"] },
      { name: "beta", providers_allowed: ["local"] },
    ];
    const config = (auto_sample: unknown, enabled: Record<string, boolean>): Record<string, unknown> => ({
      ...validConfig(),
      scopes,
      approval: { mode: "autonomous", auto_sample, scopes: Object.fromEntries(Object.entries(enabled).map(([scope, on]) => [scope, { mode: "autonomous", auto_sample: { judge: { enabled: on } } }])) },
    });
    const off = parseConfig({ ...validConfig(), scopes, approval: { mode: "autonomous", scopes: { acme: { mode: "autonomous" } } } });
    expect(off.approval?.scopes.acme?.auto_sample.judge.enabled).toBe(false);
    expect(off.approval?.auto_sample.judge).toBeUndefined();
    expect(sampleJudgeOf(off, "acme")).toBe(false);
    const on = parseConfig(config({ size: 30, judge }, { acme: true }));
    expect([sampleJudgeOf(on, "acme"), sampleJudgeOf(on, "beta"), sampleJudgeOf(on, "gamma")]).toEqual([true, false, false]);
    expect(refusalOf(config({ size: 30 }, { acme: true })).message).toContain("sample-judge-needs-config");
    expect(refusalOf(config({ size: 30, judge }, { beta: true })).message).toContain("sample-judge-provider-not-allowed");
    expect(parseConfig(config({ size: 30, judge }, { beta: false })).approval?.scopes.beta?.auto_sample.judge.enabled).toBe(false);
    for (const bad of [{ ...judge, provider: "openai" }, { ...judge, model: "" }, { ...judge, api_key_env: "X" }, { provider: "anthropic" }]) {
      expect(() => parseConfig(config({ size: 30, judge: bad }, {})), JSON.stringify(bad)).toThrow();
    }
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

    describe("trust grounds (architecture.md §17.3, E-008 V6)", () => {
      const TENANT = "00000000-0000-4000-8000-000000000001";
      const CLIENT = "00000000-0000-4000-8000-000000000002";
      const OPERATOR = "anna@example.org";
      const declared = (address: string) => ({ address, senders: "person-only" });
      // operator-self needs quote support in its scope (V7b, option A), and quote support the scope's reranker.
      const SUPPORTED = { scopes: [{ name: "acme", providers_allowed: ["local", "typesafe"], reranker: true }], memory: { scopes: { acme: { jev_uses: ["support"] } } } };
      const withFeeders = (feeders: unknown[], approval: Record<string, unknown>) => ({ ...validConfig(), ...SUPPORTED, feeders, approval: { mode: "manual", ...approval } });
      const readers: Record<string, unknown> = {
        graph: { id: "graph-one", kind: "graph", tenant_id: TENANT, client_id: CLIENT, mailboxes: [{ address: OPERATOR, scope: "acme", folders: ["inbox", "sentitems"] }] },
        "graph-delegated": { id: "me-mail", kind: "graph-delegated", tenant_id: TENANT, client_id: CLIENT, mailbox: OPERATOR, scope: "acme" },
        gmail: { id: "gmail-one", kind: "gmail", mailbox: OPERATOR, scope: "acme", client_id: "1234567890-abc.apps.googleusercontent.com" },
        imap: { id: "proton-one", kind: "imap", mailbox: OPERATOR, username: OPERATOR, folders: [{ path: "INBOX", scope: "acme" }, { path: "Sent", scope: "acme", role: "sent" }] },
      };
      const blind: Record<string, unknown> = {
        graph: { ...(readers.graph as object), mailboxes: [{ address: OPERATOR, scope: "acme", folders: ["inbox"] }] },
        "graph-delegated": { ...(readers["graph-delegated"] as object), folders: ["inbox"] },
        gmail: { ...(readers.gmail as object), labels: ["INBOX"] },
        imap: { ...(readers.imap as object), folders: [{ path: "INBOX", scope: "acme" }, { path: "Sent", scope: "acme" }] },
      };

      it("defaults: no operator mailbox, no ground in a scope; an IMAP folder is received", () => {
        const config = parseConfig(withFeeders([readers.imap], { scopes: { acme: { mode: "manual" } } }));
        expect(config.approval?.operator_mailboxes).toEqual([]);
        expect(config.approval?.scopes.acme?.trust).toEqual([]);
        expect(parseConfig(withFeeders([blind.imap], {})).feeders[0]).toMatchObject({ folders: [{ role: "received" }, { role: "received" }] });
      });

      it.each(Object.keys(readers))("accepts an operator mailbox a %s feeder reads with its sent folder, and both grounds", (kind) => {
        const config = parseConfig(withFeeders([readers[kind]], { operator_mailboxes: [declared(OPERATOR)], scopes: { acme: { mode: "manual", trust: ["operator-self", "two-sources"] } } }));
        expect(config.approval?.scopes.acme?.trust).toEqual(["operator-self", "two-sources"]);
      });

      it("trust-operator-without-support, trust-two-sources-without-support: each ground needs the quote-support judge in its scope (V7b option A, V9 decision A)", () => {
        const without = { ...withFeeders([readers.gmail], { operator_mailboxes: [declared(OPERATOR)], scopes: { acme: { mode: "manual", trust: ["operator-self"] } } }), memory: {} };
        expect(refusalOf(without).message).toContain("approval.scopes.acme.trust: trust-operator-without-support");
        const twoSourcesOnly = { ...withFeeders([readers.gmail], { scopes: { acme: { mode: "manual", trust: ["two-sources"] } } }), memory: {} };
        expect(refusalOf(twoSourcesOnly).message).toContain("approval.scopes.acme.trust: trust-two-sources-without-support");
      });

      it.each(Object.keys(blind))("operator-mailbox-unread: a %s feeder without the sent folder", (kind) => {
        const refusal = refusalOf(withFeeders([blind[kind]], { operator_mailboxes: [declared(OPERATOR)] }));
        expect(refusal.message).toContain("approval.operator_mailboxes.0: operator-mailbox-unread");
      });

      it("an operator mailbox needs the declaration person-only, word for word (option B, 2026-11-19), and once only", () => {
        for (const entry of [OPERATOR, { address: OPERATOR }, { address: OPERATOR, senders: "agents" }, { address: OPERATOR, senders: "person-only", note: "x" }]) {
          expect(refusalOf(withFeeders([readers.gmail], { operator_mailboxes: [entry] })).message, JSON.stringify(entry)).toContain("approval.operator_mailboxes.0");
        }
        expect(refusalOf(withFeeders([readers.gmail], { operator_mailboxes: [declared(OPERATOR), declared(OPERATOR)] })).message).toContain("approval.operator_mailboxes: operator-mailbox-duplicate");
        expect(parseConfig(withFeeders([readers.gmail], { operator_mailboxes: [declared(OPERATOR)] })).approval?.operator_mailboxes).toEqual([{ address: OPERATOR, senders: "person-only" }]);
      });

      it("feeder-sent-folder-inbox: an IMAP INBOX never has the role sent, whatever its case", () => {
        for (const inbox of ["INBOX", "Inbox", "inbox"]) {
          const feeder = { ...(readers.imap as object), folders: [{ path: inbox, scope: "acme", role: "sent" }] };
          expect(refusalOf(withFeeders([feeder], {})).message, inbox).toContain("feeders.0.folders.0.role: feeder-sent-folder-inbox");
        }
      });

      it("operator-mailbox-unread: an IMAP feeder whose login is another account sights nothing", () => {
        const assistant = { ...(readers.imap as object), username: "assistenz@example.org" };
        expect(refusalOf(withFeeders([assistant], { operator_mailboxes: [declared(OPERATOR)] })).message).toContain("approval.operator_mailboxes.0: operator-mailbox-unread");
      });

      it("operator-mailbox-unread: another mailbox than the feeder's", () => {
        expect(refusalOf(withFeeders([readers.gmail], { operator_mailboxes: [declared("chef@example.org")] })).message).toContain("approval.operator_mailboxes.0: operator-mailbox-unread");
      });

      it("trust-operator-without-mailbox, trust-duplicate, an unknown ground, a mailbox not lower case", () => {
        expect(refusalOf(withFeeders([], { scopes: { acme: { mode: "manual", trust: ["operator-self"] } } })).message).toContain("approval.scopes.acme.trust: trust-operator-without-mailbox");
        expect(refusalOf(withFeeders([], { scopes: { acme: { mode: "manual", trust: ["two-sources", "two-sources"] } } })).message).toContain("approval.scopes.acme.trust: trust-duplicate");
        expect(refusalOf(withFeeders([], { scopes: { acme: { mode: "manual", trust: ["policy"] } } })).reason).toBe("config-invalid");
        expect(refusalOf(withFeeders([readers.gmail], { operator_mailboxes: [declared("Anna@example.org")] })).reason).toBe("config-invalid");
        expect(parseConfig(withFeeders([], { scopes: { acme: { mode: "manual", trust: ["two-sources"] } } })).approval?.scopes.acme?.trust).toEqual(["two-sources"]);
      });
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
