import { z } from "zod";
import type { FeederConfig } from "./feeders.js";

/** Approval modes A, B, C (docs/approval-modes.md §2); German `autonom`, `klassifiziert`, `standard`. */
export const MODES = ["autonomous", "classified", "manual"] as const;
export type Mode = (typeof MODES)[number];

/** Sensitive classes of the ruleset (§5.3); the only keys `approval.scopes.<s>.classes` may name. */
export const SENSITIVE_CLASSES = ["personal-data", "legal", "pricing", "access"] as const;
export type SensitiveClass = (typeof SENSITIVE_CLASSES)[number];

/** Guardrails of §5.4: apply in every mode and are never configurable (invariant 12, M4). */
export const MANDATORY_EXCEPTIONS = [
  "payment",
  "secret",
  "contradiction",
  "external-sensitive",
  "injection",
  "unchecked-quote",
  "uncertain",
  "access",
  "large-subtree",
  // docs/memory.md §11 and "Quote support": more than MAX_ENTRIES_PER_SOURCE from one source, a red
  // nightly metric of the kind or a hard one of the scope, a quote the judge did not find carrying.
  "volume",
  "quality-gate",
  "quote-support",
  // Practice test 2, Q6: a near time anchor in a rule or note, an arrangement for once (ruleset r11).
  "one-off",
] as const;
export type MandatoryException = (typeof MANDATORY_EXCEPTIONS)[number];

/** Guardrails of structure adoption (docs/structure-adoption.md §3): every mode, never configurable. */
export const STRUCTURE_EXCEPTIONS = [
  "large-subtree",
  "duplicate",
  "scope-question",
  "parent-unconfirmed",
  "earlier-pending",
  "reverted-before",
  "uncertain",
  "contradiction",
  "injection",
  "secret",
  // architecture.md §16.4, PR 3b: a rename of a sealed subject, or a same_as link with one as an end; raised by the host alone.
  "sealed-subject",
] as const;
export type StructureException = (typeof STRUCTURE_EXCEPTIONS)[number];

/**
 * Guardrail of a link (docs/memory.md, "Edges"): an end that is a proposed or waiting entry or an
 * unconfirmed entity, the counterpart of `parent-unconfirmed`. Package identity raises it in
 * `classifyLink`; the integration joins it to `STRUCTURE_EXCEPTIONS`.
 */
export const LINK_END_EXCEPTIONS = ["end-unconfirmed"] as const;
export type LinkEndException = (typeof LINK_END_EXCEPTIONS)[number];

/** Without an `approval` block a large move is no smaller (D147). */
export const DEFAULT_SUBTREE_MAX_NODES = 25;

export type ClassVerdict = "auto" | "review";

/** Lowercase ASCII domain, IDN as punycode (§3). */
export const Domain = z
  .string()
  .regex(/^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/);
/** Lowercase addr-spec with a `Domain` (§3); also `auth.from` of a mail source (§4). */
export const Address = z
  .string()
  .max(320)
  .regex(/^[a-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@[^@\s]+$/)
  .refine((address) => Domain.safeParse(address.split("@")[1]).success, { error: "invalid domain" });

/** The two grounds of architecture.md §17.3 and §17.4, switched on per scope (invariant 17.1.3). */
const TRUST_GROUNDS = ["operator-self", "two-sources"] as const;
export type TrustGround = (typeof TRUST_GROUNDS)[number];

/**
 * One of the operator's mailboxes with the operator's declaration that only a person sends from it (decided by the
 * coordinator 2026-11-19, option B): no agent, app, rule or delegate puts mail into its Sent folder. The server cannot
 * check that; the declaration is the boundary, and what breaks it is residual R1 of architecture.md §17.9 S2.
 */
const OperatorMailbox = z
  .object({
    address: Address.meta({ description: "Address of the mailbox, lower case." }),
    senders: z.literal("person-only").meta({
      description:
        "Required: your declaration that only a person sends from this mailbox, no agent or app with send rights, no delegate, no rule that moves mail to Sent.",
    }),
  })
  .strict();

const ScopePolicy = z
  .object({
    mode: z.enum(MODES).meta({ description: "Approval mode of this scope; overrides `approval.mode`." }),
    classes: z
      .record(z.string(), z.enum(["auto", "review"]))
      .optional()
      .meta({
        description:
          "Verdict per sensitive class (`personal-data`, `legal`, `pricing`, `access`); unset classes are `auto` in `autonomous`, else `review`. Not allowed in `manual`.",
      }),
    internal_participants: z
      .array(Address)
      .max(200)
      .default([])
      .meta({ description: "Exact addresses, no domains, of people whose meeting speech counts as internal (docs/feeders.md §14)." }),
    trust: z
      .array(z.enum(TRUST_GROUNDS))
      .max(2)
      .default([])
      .meta({
        description:
          "Grounds that may confirm a proposal of this scope without a person (architecture.md §17.3, §17.4): `operator-self`, `two-sources`; empty adopts nothing by a ground, in any mode.",
      }),
    auto_sample: z
      .object({
        judge: z
          .object({
            enabled: z.boolean().default(false).meta({
              description: "`true` hands this scope's weekly sample to the external sample judge (D490): statements and source windows go to the provider of `approval.auto_sample.judge`.",
            }),
          })
          .strict()
          .prefault({})
          .meta({ description: "The external sample judge for this scope (D490); off by default." }),
      })
      .strict()
      .prefault({})
      .meta({ description: "The weekly sample of this scope (D458, D490)." }),
  })
  .strict();

/**
 * Key `approval` of `groundnote.json` (§3). Scope keys and class keys are checked by
 * `checkApproval`, which needs the configured scope list.
 */
export const ApprovalConfig = z
  .object({
    mode: z.enum(MODES).meta({ description: "Approval mode of every scope without its own: `autonomous` (A), `classified` (B) or `manual` (C)." }),
    scopes: z.record(z.string(), ScopePolicy).default({}).meta({ description: "Settings per scope, keyed by a configured scope name." }),
    max_auto_per_day: z.number().int().min(0).max(10_000).default(20).meta({
      description: "Rules adopted automatically per scope and day in the instance zone; beyond it proposals wait for a person (`daily-limit`); `0` never adopts.",
    }),
    max_auto_structure_per_day: z.number().int().min(0).max(100_000).default(200).meta({
      description: "Entities and links adopted automatically per scope and day in modes A and B.",
    }),
    max_auto_structure_per_grant_per_day: z.number().int().min(0).max(100_000).default(50).meta({
      description: "Entities and links adopted automatically per grant, scope and day in modes A and B.",
    }),
    amount_threshold_eur: z.number().min(0).max(1_000_000_000).default(1000).meta({
      description: "Amount from which a proposal's money mention counts as `payment` (always waits for a person); a smaller amount counts as `pricing`.",
    }),
    subtree_max_nodes: z.number().int().min(1).max(100_000).default(DEFAULT_SUBTREE_MAX_NODES).meta({
      description: "Entities a move may carry before it waits for a person (`large-subtree`); applies without the block too.",
    }),
    internal_senders: z.array(z.union([Domain, Address])).max(200).default([]).meta({
      description: "Lower-case domains or addresses whose authenticated mail counts as internal; empty makes every mail external. Needs `authserv_ids`.",
    }),
    authserv_ids: z.array(Domain).max(10).default([]).meta({
      description: "authserv-ids of your mail servers whose topmost `Authentication-Results` header is trusted for `internal_senders`.",
    }),
    operator_mailboxes: z.array(OperatorMailbox).max(10).default([]).meta({
      description:
        "The operator's own mailboxes: mail a feeder finds in the sent folder of one of them is the signal of the trust ground `operator-self`. Each must be read by a feeder with its sent folder.",
    }),
    model_classifier: z.literal(false).default(false).meta({ description: "Reserved; only `false`: no model decides on adoption (D81)." }),
    digest: z.null().default(null).meta({ description: "Reserved; only `null`: there is no daily digest (D82)." }),
    proposal_ttl_days: z.number().int().min(1).max(365).nullable().default(14).meta({
      description: "Days an untouched proposal stays in the queues before it expires (D393); `null`: never.",
    }),
    auto_sample: z
      .object({
        size: z.number().int().min(1).max(50).default(10).meta({
          description: "Adoptions without a person drawn per scope and zone week for a person to judge (D458); the brake thresholds are fixed in code.",
        }),
        judge: z
          .object({
            provider: z.literal("anthropic").meta({ description: "Provider the external runner sends statement and window to; must be in `providers_allowed` of every scope that switches the judge on." }),
            model: z.string().min(1).max(100).meta({ description: "Model the external runner asks; named to it with every fetch (D490)." }),
          })
          .strict()
          .optional()
          .meta({ description: "The external sample judge (D490); required once a scope sets `auto_sample.judge.enabled`." }),
      })
      .strict()
      .default({ size: 10 })
      .meta({ description: "The weekly sample of adoptions without a person (docs/approval-modes.md §2 row 4b, D458)." }),
  })
  .strict();
export type ApprovalConfig = z.infer<typeof ApprovalConfig>;

const SENSITIVE: ReadonlySet<string> = new Set(SENSITIVE_CLASSES);
const MANDATORY: ReadonlySet<string> = new Set([...MANDATORY_EXCEPTIONS, ...STRUCTURE_EXCEPTIONS, ...LINK_END_EXCEPTIONS]);

/**
 * Each mailbox some feeder reads with a sent folder (architecture.md §17.3), with the owners (`feeder:<id>`) that read it
 * so: Graph `sentitems`, Gmail `SENT`, IMAP `role: "sent"`. Condition 3 of `operator-self` counts a sighting only by
 * such an owner in the current config.
 */
export function sentReaders(feeders: readonly FeederConfig[]): ReadonlyMap<string, ReadonlySet<string>> {
  const read = new Map<string, Set<string>>();
  const add = (mailbox: string, id: string): void => {
    read.set(mailbox, (read.get(mailbox) ?? new Set()).add(`feeder:${id}`));
  };
  for (const feeder of feeders) {
    if (feeder.kind === "graph") for (const box of feeder.mailboxes.filter((m) => m.folders.includes("sentitems"))) add(box.address, feeder.id);
    if (feeder.kind === "graph-delegated" && feeder.folders.includes("sentitems")) add(feeder.mailbox, feeder.id);
    if (feeder.kind === "gmail" && feeder.labels.includes("SENT")) add(feeder.mailbox, feeder.id);
    // The IMAP runner sights only when the login is the mailbox itself (src/feeders/imap/runner.ts).
    if (feeder.kind === "imap" && feeder.username.toLowerCase() === feeder.mailbox && feeder.folders.some((folder) => folder.role === "sent")) add(feeder.mailbox, feeder.id);
  }
  return read;
}

/** `memory.scopes.<s>.jev_uses` as far as the trust rows read it; structural, so this file imports nothing of memory (§14). */
interface JevUses {
  scopes: Readonly<Record<string, { jev_uses: readonly string[] } | undefined>>;
}

/**
 * The validator rows of architecture.md §17.3: an operator mailbox no feeder reads with a sent folder signals nothing, and
 * `operator-self` needs the quote-support judge in its scope, since only its `supported` binds a statement to the quote.
 */
function checkTrust(approval: ApprovalConfig, feeders: readonly FeederConfig[], memory: JevUses | undefined, ctx: z.RefinementCtx): void {
  const read = sentReaders(feeders);
  approval.operator_mailboxes.forEach((mailbox, i) => {
    if (!read.has(mailbox.address)) ctx.addIssue({ code: "custom", path: ["approval", "operator_mailboxes", i], message: "operator-mailbox-unread" });
  });
  if (new Set(approval.operator_mailboxes.map((mailbox) => mailbox.address)).size !== approval.operator_mailboxes.length) {
    ctx.addIssue({ code: "custom", path: ["approval", "operator_mailboxes"], message: "operator-mailbox-duplicate" });
  }
  for (const [scope, policy] of Object.entries(approval.scopes)) {
    const path = ["approval", "scopes", scope, "trust"];
    if (new Set(policy.trust).size !== policy.trust.length) ctx.addIssue({ code: "custom", path, message: "trust-duplicate" });
    if (policy.trust.includes("operator-self") && approval.operator_mailboxes.length === 0) {
      ctx.addIssue({ code: "custom", path, message: "trust-operator-without-mailbox" });
    }
    if (policy.trust.includes("operator-self") && memory?.scopes[scope]?.jev_uses.includes("support") !== true) {
      ctx.addIssue({ code: "custom", path, message: "trust-operator-without-support" });
    }
    // Both statements of a pair must be supported by their own quotes (decision A of the coordinator 2026-11-19).
    if (policy.trust.includes("two-sources") && memory?.scopes[scope]?.jev_uses.includes("support") !== true) {
      ctx.addIssue({ code: "custom", path, message: "trust-two-sources-without-support" });
    }
  }
}

/** The validator rows of §3; runs as `superRefine` on the whole config so it sees `scopes` and `feeders`. */
export function checkApproval(
  config: { scopes: readonly { name: string; providers_allowed: readonly string[] }[]; feeders: readonly FeederConfig[]; approval?: ApprovalConfig | undefined; memory?: JevUses | undefined },
  ctx: z.RefinementCtx,
): void {
  const approval = config.approval;
  if (approval === undefined) return;
  checkTrust(approval, config.feeders, config.memory, ctx);
  checkSampleJudge(approval, config.scopes, ctx);
  const configured = new Set(config.scopes.map((s) => s.name));
  for (const [scope, policy] of Object.entries(approval.scopes)) {
    const path = ["approval", "scopes", scope];
    if (!configured.has(scope)) {
      ctx.addIssue({ code: "custom", path, message: "approval-scope-unknown" });
    }
    if (new Set(policy.internal_participants).size !== policy.internal_participants.length) {
      ctx.addIssue({ code: "custom", path: [...path, "internal_participants"], message: "approval-participant-duplicate" });
    }
    if (policy.classes === undefined) continue;
    for (const key of Object.keys(policy.classes)) {
      if (MANDATORY.has(key)) {
        ctx.addIssue({ code: "custom", path: [...path, "classes", key], message: "mandatory-exception-not-configurable" });
      } else if (!SENSITIVE.has(key)) {
        ctx.addIssue({ code: "custom", path: [...path, "classes", key], message: "approval-class-unknown" });
      }
    }
    if (policy.mode === "manual") {
      ctx.addIssue({ code: "custom", path: [...path, "classes"], message: "approval-classes-in-manual" });
    }
  }
  if (new Set(approval.internal_senders).size !== approval.internal_senders.length) {
    ctx.addIssue({ code: "custom", path: ["approval", "internal_senders"], message: "approval-sender-duplicate" });
  }
  if (approval.internal_senders.length > 0 && approval.authserv_ids.length === 0) {
    ctx.addIssue({ code: "custom", path: ["approval", "authserv_ids"], message: "internal-senders-without-authserv-id" });
  }
}

/**
 * The start refusals of the external sample judge (D490): a scope switches it on only with `approval.auto_sample.judge`
 * set, and only where its `providers_allowed` names that provider, since statement and window go to it.
 */
function checkSampleJudge(approval: ApprovalConfig, scopes: readonly { name: string; providers_allowed: readonly string[] }[], ctx: z.RefinementCtx): void {
  const judge = approval.auto_sample.judge;
  for (const [scope, policy] of Object.entries(approval.scopes)) {
    if (!policy.auto_sample.judge.enabled) continue;
    const path = ["approval", "scopes", scope, "auto_sample", "judge", "enabled"];
    if (judge === undefined) {
      ctx.addIssue({ code: "custom", path, message: "sample-judge-needs-config" });
      continue;
    }
    if (!(scopes.find((s) => s.name === scope)?.providers_allowed.includes(judge.provider) ?? false)) {
      ctx.addIssue({ code: "custom", path, message: "sample-judge-provider-not-allowed" });
    }
  }
}

/** Whether the operator hands the scope's weekly sample to the external judge (D490); off without the block or the scope's switch. */
export function sampleJudgeOf(config: { approval?: ApprovalConfig | undefined }, scope: string): boolean {
  const approval = config.approval;
  if (approval?.auto_sample.judge === undefined || !Object.hasOwn(approval.scopes, scope)) return false;
  return approval.scopes[scope]?.auto_sample.judge.enabled ?? false;
}

export interface EffectivePolicy {
  mode: Mode;
  classes: Readonly<Record<SensitiveClass, ClassVerdict>>;
}

/**
 * Mode and class verdicts of one scope (§2): the scope's mode, else the block's, else `manual`
 * without the block; a class not set resolves to `auto` in `autonomous`, else `review`.
 * With `internalParticipantsOf`, the only reader of `approval.scopes`.
 */
export function effectivePolicy(config: { approval?: ApprovalConfig | undefined }, scope: string): EffectivePolicy {
  const approval = config.approval;
  const scoped = approval === undefined ? undefined : Object.hasOwn(approval.scopes, scope) ? approval.scopes[scope] : undefined;
  const mode: Mode = scoped?.mode ?? approval?.mode ?? "manual";
  const fallback: ClassVerdict = mode === "autonomous" ? "auto" : "review";
  const set = scoped?.classes ?? {};
  const classes = Object.fromEntries(
    SENSITIVE_CLASSES.map((c) => [c, Object.hasOwn(set, c) ? (set[c] ?? fallback) : fallback]),
  ) as Record<SensitiveClass, ClassVerdict>;
  return { mode, classes };
}

/** The grounds switched on for a scope (architecture.md §17.3, §17.4); none without an approval block or a scope entry. */
export function trustGroundsOf(approval: ApprovalConfig | undefined, scope: string): readonly TrustGround[] {
  if (approval === undefined || !Object.hasOwn(approval.scopes, scope)) return [];
  return approval.scopes[scope]?.trust ?? [];
}

/** The listed addresses a meeting's speakers are checked against (docs/feeders.md §14). */
export function internalParticipantsOf(approval: ApprovalConfig | undefined, scope: string): readonly string[] {
  if (approval === undefined || !Object.hasOwn(approval.scopes, scope)) return [];
  return approval.scopes[scope]?.internal_participants ?? [];
}
