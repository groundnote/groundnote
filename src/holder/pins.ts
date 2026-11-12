import { z } from "zod";
import { ScopeName } from "../config/scope-name.js";
import { Instant } from "../domain/schemas.js";
import { chainFork, effectiveChain, epochSha256, parseSignedStatement, pinDecision, verifyNextEpoch, verifyPinConfirm, type SealedContext, type VerifiedEpoch, type VerifiedPinConfirm } from "../sealed/chain.js";
import type { PinStore } from "../sealed/pin-store.js";
import type { HolderId, RecipientSet } from "../sealed/statements.js";
import type { OpenedState } from "./state.js";

/**
 * Pins on the always-on holder (docs/architecture.md §16.5, §16.14 4d-2, P4): per scope and tier the D424 pin store in
 * `state_dir`, fed from `GET /keyholder/v1/chains`. Every epoch goes through `verifyNextEpoch` against the own pins and
 * `pinDecision` with this holder: a recovery signer's epoch is pinned at once, an online signer's only with an
 * interactive holder's `SealedPinConfirm`, a bootstrap only through `keyholder first-use`. A fork is the alarm
 * `sealed-chain-fork` with the pin unchanged. Scope binding comes from `verifyNextEpoch` (`sealed-wrong-scope`).
 */

const ChannelConfirm = z.object({ holder: z.string(), statement: z.string(), signature: z.string(), received_at: Instant }).strict();
const ChannelEpoch = z
  .object({
    tier: z.enum(["strict", "standard"]),
    epoch: z.number().int().min(1),
    statement: z.string(),
    signature: z.string(),
    received_at: Instant,
    voided_by: z.number().int().min(1).nullable(),
    confirmations: z.array(ChannelConfirm),
  })
  .strict();
export type ChannelEpoch = z.infer<typeof ChannelEpoch>;
export const ChainsAnswer = z.object({ scopes: z.array(z.object({ scope: ScopeName, epochs: z.array(ChannelEpoch) }).strict()) }).strict();
export type ChainsAnswer = z.infer<typeof ChainsAnswer>;

export interface PinAlarm {
  code: string;
  scope: string;
  tier?: RecipientSet["tier"];
  epoch?: number;
}

export interface PinReport {
  pinned: { scope: string; tier: RecipientSet["tier"]; epoch: number; ground: string }[];
  alarms: PinAlarm[];
  /** A bootstrap (a strict rebase on base 0) in a served scope: `keyholder first-use` decides it. */
  first_use: string[];
  /**
   * Scopes of the answer the holder does not serve, and repeats of a scope: skipped unread, so a host cannot turn
   * invented scopes into alarms (S1 of the 4d-2 review). A new scope starts with `keyholder first-use`.
   */
  ignored: number;
}

interface Candidate {
  raw: ChannelEpoch;
  bytes: Buffer;
  set: RecipientSet;
}

class Alarm extends Error {
  constructor(readonly alarm: PinAlarm) {
    super(alarm.code);
  }
}

function candidatesOf(scope: string, epochs: readonly ChannelEpoch[]): Candidate[] {
  return epochs.map((raw) => {
    const bytes = Buffer.from(raw.statement, "utf8");
    const parsed = parseSignedStatement("groundnote-sealed-set", bytes);
    if (!parsed.ok) throw new Alarm({ code: parsed.code, scope, tier: raw.tier, epoch: raw.epoch });
    if (parsed.statement.tier !== raw.tier || parsed.statement.epoch !== raw.epoch) throw new Alarm({ code: "sealed-statement-invalid", scope, tier: raw.tier, epoch: raw.epoch });
    return { raw, bytes, set: parsed.statement };
  });
}

/** The counting epochs of one chain after the pin; a fork against any pinned epoch is an alarm before anything is pinned. */
function chainAfterPin(scope: string, store: PinStore, tier: RecipientSet["tier"], all: readonly Candidate[]): Candidate[] {
  const own = all.filter((c) => c.set.tier === tier).sort((a, b) => a.set.epoch - b.set.epoch);
  const history = store.history(tier);
  for (const c of own) if (history.some((pin) => chainFork(pin, c.set, epochSha256(c.bytes)))) throw new Alarm({ code: "sealed-chain-fork", scope, tier, epoch: c.set.epoch });
  const chain = effectiveChain(own.map((c) => ({ ...c, sha256: epochSha256(c.bytes) })));
  if (!chain.ok) throw new Alarm({ code: chain.code, scope, tier });
  const at = history.at(-1)?.set.epoch ?? 0;
  return chain.epochs.filter((entry) => entry.set.epoch > at && entry.voidedBy === null);
}

/**
 * The confirmations worth a signature check (R4 of the 4d-2 review): only from an interactive holder of the set that
 * confirms `epoch`, and at most the first one of each; the rest is dropped unread, so a host cannot spend an
 * `ssh-keygen` per invented confirmation.
 */
export function confirmCandidates(epoch: Pick<VerifiedEpoch, "confirmers">, raw: Pick<ChannelEpoch, "confirmations">): ChannelEpoch["confirmations"] {
  const interactive = new Set(epoch.confirmers.recipients.filter((recipient) => recipient.kind === "interactive").map((recipient) => recipient.holder));
  const taken = new Set<string>();
  return raw.confirmations.filter((confirm) => {
    if (!interactive.has(confirm.holder) || taken.has(confirm.holder)) return false;
    taken.add(confirm.holder);
    return true;
  });
}

async function confirmOf(ctx: SealedContext, epoch: VerifiedEpoch, raw: ChannelEpoch): Promise<VerifiedPinConfirm | undefined> {
  for (const confirm of confirmCandidates(epoch, raw)) {
    const checked = await verifyPinConfirm(ctx, epoch, { bytes: Buffer.from(confirm.statement, "utf8"), signature: confirm.signature });
    if (checked.ok) return checked.confirm;
  }
  return undefined;
}

type Step = "next" | "waits" | "first-use";

interface Walk {
  ctx: SealedContext;
  holder: HolderId;
  scope: string;
  state: OpenedState;
  /** Opened anew at every look: a store opened before its directory existed would never see the first pin. */
  store: () => PinStore;
  report: PinReport;
  /**
   * Only `keyholder first-use` passes it: the comparison of a bootstrap with `--expect` (16.14 4d-2, as 2c-1), which
   * throws on a mismatch; without it a bootstrap waits for first use.
   */
  firstUse: ((set: RecipientSet) => void) | undefined;
  /** The run's end: checked before every step, so SIGTERM never waits for a long chain (R2). */
  signal: AbortSignal | undefined;
}

async function step(walk: Walk, candidate: Candidate): Promise<Step> {
  walk.signal?.throwIfAborted();
  const at = { scope: walk.scope, tier: candidate.set.tier, epoch: candidate.set.epoch };
  const verified = await verifyNextEpoch(walk.ctx, walk.store().pinned(), { bytes: candidate.bytes, signature: candidate.raw.signature });
  if (!verified.ok) throw new Alarm({ code: verified.code, ...at });
  const epoch = verified.epoch;
  const confirm = await confirmOf(walk.ctx, epoch, candidate.raw);
  let personConfirmed = false;
  if (epoch.bootstrap && walk.firstUse !== undefined) {
    walk.firstUse(epoch.set);
    personConfirmed = true;
  }
  const decision = pinDecision(epoch, walk.holder, { personConfirmed, ...(confirm === undefined ? {} : { confirm }) });
  if (decision.action === "refuse") throw new Alarm({ code: decision.code, ...at });
  if (decision.action === "wait-for-confirm") return "waits";
  if (decision.action === "ask-person") {
    if (decision.ground === "first-use") walk.report.first_use.push(walk.scope);
    return decision.ground === "first-use" ? "first-use" : "waits";
  }
  const pinned = await walk.state.pin(walk.scope, epoch);
  if (!pinned.ok) throw new Alarm({ code: pinned.code, ...at });
  walk.report.pinned.push({ ...at, ground: decision.ground });
  return "next";
}

const strictEpochOf = (candidate: Candidate): number => (candidate.set.tier === "standard" ? candidate.set.strict_epoch : candidate.set.epoch);

/**
 * Strict and standard in the order of the operator's `sealed chain pin` (2c-1): a standard epoch verifies only while
 * the strict epoch it names is the pinned one, so it goes first while it names that one; a standard epoch that waits
 * holds strict too, a strict one that waits lets standard go on for the pinned strict epoch.
 */
async function walkScope(walk: Walk, candidates: readonly Candidate[]): Promise<void> {
  const strict = chainAfterPin(walk.scope, walk.store(), "strict", candidates);
  const standard = chainAfterPin(walk.scope, walk.store(), "standard", candidates);
  for (;;) {
    const nextStandard = standard[0];
    const useStandard = nextStandard !== undefined && (strict.length === 0 || strictEpochOf(nextStandard) === walk.store().pinned().strict?.set.epoch);
    const next = useStandard ? standard.shift() : strict.shift();
    if (next === undefined) return;
    if ((await step(walk, next)) === "next") continue;
    if (next.set.tier === "standard") return;
    for (const candidate of standard) {
      if (strictEpochOf(candidate) > (walk.store().pinned().strict?.set.epoch ?? 0)) return;
      if ((await step(walk, candidate)) !== "next") return;
    }
    return;
  }
}

/** Applies one `chains` answer to the pins of `state_dir`; an alarm stops its scope only, the pins stay as they were. */
export async function applyChains(input: {
  ctx: Omit<SealedContext, "scope">;
  holder: HolderId;
  state: OpenedState;
  answer: ChainsAnswer;
  firstUse?: { scope: string; compare: (set: RecipientSet) => void };
  signal?: AbortSignal;
}): Promise<PinReport> {
  const report: PinReport = { pinned: [], alarms: [], first_use: [], ignored: 0 };
  const open = new Set(input.state.servedScopes());
  if (input.firstUse !== undefined) open.add(input.firstUse.scope);
  for (const { scope, epochs } of input.answer.scopes) {
    if (!open.delete(scope)) {
      report.ignored += 1;
      continue;
    }
    const firstUse = input.firstUse?.scope === scope ? input.firstUse.compare : undefined;
    const walk: Walk = { ctx: { ...input.ctx, scope }, holder: input.holder, scope, state: input.state, store: () => input.state.pinStore(scope), report, firstUse, signal: input.signal };
    try {
      await walkScope(walk, candidatesOf(scope, epochs));
    } catch (error) {
      if (!(error instanceof Alarm)) throw error;
      report.alarms.push(error.alarm);
    }
  }
  return report;
}
