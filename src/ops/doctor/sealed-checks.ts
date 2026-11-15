import type { SealedConfig } from "../../config/sealed.js";
import { baseOf, effectiveChain, epochSha256, parseSignedStatement, verifyNextEpoch, type ChainEntry, type PinnedChains, type PinnedEpoch, type SealedContext, type Tier } from "../../sealed/chain.js";
import { resolveSshKeygen } from "../../sealed/ssh-signature.js";
import type { RecipientSet, StrictRecipientSet } from "../../sealed/statements.js";
import type { ChainAnswer } from "../cli-sealed.js";
import type { Finding } from "../schemas.js";
import { fail, NO_HOST, ok, skip, warn, worst } from "./checks.js";
import { shownCode } from "./service-checks.js";

/**
 * `sealed-recipients` (architecture.md §16.3, §16.5, D426): the `sealed` block of `groundnote.json` against the signed
 * chains the service stores. Every chain is checked again from epoch 1 with the pure functions of `chain.ts` and the
 * host's `ssh-keygen`. This guards against a wrong config or a damaged store, not against whoever controls the host: a
 * root host can forge this check, only the pins on the holders and on the operator's machine protect (D424).
 */

const ID = "sealed-recipients";

/**
 * A 2xx answer of `GET /ops/sealed/:scope/chain` that doctor cannot read: CLI and service differ in version. Its own
 * code, since `failure()` gives `unexpected-response` to an error answer without an error body, which a crash causes.
 */
export const UNKNOWN_SHAPE = "chain-answer-unknown";

/** What `GET /ops/sealed/:scope/chain` gave: the chain, or the error code of the service (or `UNKNOWN_SHAPE`). */
export type ChainFetch = { ok: true; answer: ChainAnswer } | { ok: false; code: string };

/** One scope of `sealed.scopes` with its configured tier and what the service gave for it. */
export interface SealedScopeChain {
  scope: string;
  tier: Tier;
  chain: ChainFetch;
}

export interface SealedRecipientsFacts {
  host: boolean;
  /** The parsed config; undefined when groundnote.json is unreadable. Its `instance` binds every statement, never the answer's. */
  config: { instance: string; sealed?: SealedConfig | undefined } | undefined;
  /** The `ssh-keygen` to check with; `gather` passes `IMAGE_SSH_KEYGEN`, the only path the service uses (D420, D421). */
  keygen: string;
  /** Null when the service did not answer `GET /ops/status`. */
  chains: SealedScopeChain[] | null;
  /** `GET /ops/keyholders`, the only reader of `key_holder` (D425); null when the chains are null. */
  holders: HoldersFetch | null;
}

/** An answer of `GET /ops/keyholders` that doctor cannot read; its own code, like `UNKNOWN_SHAPE` for the chain. */
export const HOLDERS_UNKNOWN_SHAPE = "keyholder-answer-unknown";

/** The registered key holders as `keyholder list` gives them, or the error code of the service (or `HOLDERS_UNKNOWN_SHAPE`). */
export type HoldersFetch = { ok: true; holders: { id: string; kind: string; status: "active" | "revoked" }[] } | { ok: false; code: string };

interface Line {
  status: "warn" | "fail";
  message: string;
  remedy: string;
}

export type Verified = ChainEntry<PinnedEpoch> & { statement: string; signature: string };

function keygenUsable(path: string): boolean {
  try {
    resolveSshKeygen(path);
    return true;
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("sealed-ssh-keygen-missing")) return false;
    throw error;
  }
}

/** One chain as stored, parsed and with what voids it (D423); a text naming the problem when it is not consistent. */
export function chainOf(answer: ChainAnswer, tier: Tier): { ok: true; epochs: Verified[] } | { ok: false; problem: string } {
  const rows = answer.epochs.filter((e) => e.tier === tier).sort((a, b) => a.epoch - b.epoch);
  const parsed: (PinnedEpoch & { statement: string; signature: string })[] = [];
  for (const row of rows) {
    const set = parseSignedStatement("groundnote-sealed-set", Buffer.from(row.statement, "utf8"));
    if (!set.ok) return { ok: false, problem: `${tier} epoch ${String(row.epoch)} does not parse (${set.code})` };
    if (set.statement.tier !== tier || set.statement.epoch !== row.epoch) {
      return { ok: false, problem: `${tier} epoch ${String(row.epoch)} holds a signed ${set.statement.tier} epoch ${String(set.statement.epoch)}` };
    }
    parsed.push({ set: set.statement, sha256: epochSha256(row.statement), statement: row.statement, signature: row.signature });
  }
  const chain = effectiveChain(parsed);
  if (!chain.ok) return { ok: false, problem: `the ${tier} chain is not consistent (${chain.code})` };
  return { ok: true, epochs: chain.epochs };
}

function pinnedOf(entry: Verified | undefined): PinnedEpoch | undefined {
  return entry === undefined ? undefined : { set: entry.set, sha256: entry.sha256 };
}

/** What an epoch was checked against at its insert: its own chain at its base, for standard the strict epoch it names. */
function pinnedFor(set: RecipientSet, strict: readonly Verified[], standard: readonly Verified[]): PinnedChains {
  const own = pinnedOf((set.tier === "strict" ? strict : standard)[baseOf(set) - 1]);
  const named = set.tier === "standard" ? pinnedOf(strict[set.strict_epoch - 1]) : undefined;
  const pinned: PinnedChains = {};
  for (const epoch of [own, named]) {
    if (epoch === undefined) continue;
    if (epoch.set.tier === "strict") pinned.strict = { set: epoch.set, sha256: epoch.sha256 };
    else pinned.standard = { set: epoch.set, sha256: epoch.sha256 };
  }
  return pinned;
}

/**
 * Whether an epoch still counts, as `voided()` in `chain-store.ts` (D423): not when a rebase voided it or, for standard,
 * the strict epoch it was checked against. The host takes no confirmation for such an epoch and gives it no pin evidence.
 */
export function counts(entry: Verified, strict: readonly Verified[]): boolean {
  if (entry.voidedBy !== null) return false;
  return entry.set.tier === "strict" || strict[entry.set.strict_epoch - 1]?.voidedBy === null;
}

/** Every epoch that counts, strict first, against what it builds on; one that does not count is skipped. */
async function recheck(ctx: SealedContext, strict: readonly Verified[], standard: readonly Verified[]): Promise<string | null> {
  for (const entry of [...strict, ...standard]) {
    if (!counts(entry, strict)) continue;
    const verified = await verifyNextEpoch(ctx, pinnedFor(entry.set, strict, standard), { bytes: Buffer.from(entry.statement, "utf8"), signature: entry.signature });
    if (!verified.ok) return `${entry.set.tier} epoch ${String(entry.set.epoch)} fails the check from epoch 1 (${verified.code})`;
  }
  return null;
}

function floorLines(scope: string, sealed: SealedConfig, head: StrictRecipientSet): Line[] {
  const configured = Object.entries(sealed.kinds).filter(([, kind]) => kind.min_tier === "strict").map(([name]) => name);
  const signed = Object.keys(head.kind_floors);
  const missing = configured.filter((kind) => !signed.includes(kind));
  const extra = signed.filter((kind) => !configured.includes(kind));
  if (missing.length === 0 && extra.length === 0) return [];
  const parts = [...(missing.length === 0 ? [] : [`min_tier strict without a floor: ${missing.join(", ")}`]), ...(extra.length === 0 ? [] : [`floor without min_tier strict: ${extra.join(", ")}`])];
  return [
    {
      status: "fail",
      message: `${scope}: kind_floors of strict epoch ${String(head.epoch)} differ from sealed.kinds (${parts.join("; ")})`,
      remedy: `draft, sign and submit a new strict epoch of ${scope} (\`groundnote sealed chain draft ${scope} --tier strict\` takes kind_floors from min_tier), or set min_tier back to what the chain signs`,
    },
  ];
}

/** `stored`: the scope file holds standard epochs; `hasStandard`: one of them counts. */
function tierLines(scope: string, tier: Tier, stored: boolean, hasStandard: boolean): Line[] {
  if (tier === "strict" && hasStandard) {
    return [{ status: "fail", message: `${scope}: tier strict, but a standard chain is stored`, remedy: `set sealed.scopes.${scope}.tier to standard; a stored chain is never removed` }];
  }
  if (tier === "standard" && stored && !hasStandard) {
    return [
      {
        status: "fail",
        message: `${scope}: tier standard, but no standard epoch counts (each is voided or names a voided strict epoch)`,
        remedy: `draft, sign and submit a standard rebase on base 0 (\`groundnote sealed chain draft ${scope} --tier standard --rebase 0\`): it builds on the newest strict epoch, which needs pin evidence, and gets its own once an interactive holder of that strict epoch confirms it; a next epoch 1 is not possible, the number is taken`,
      },
    ];
  }
  if (tier === "standard" && !hasStandard) {
    return [
      {
        status: "fail",
        message: `${scope}: tier standard, but no standard chain is stored`,
        remedy: `draft, sign and submit standard epoch 1 of ${scope} with an always-on holder (\`groundnote sealed chain draft ${scope} --tier standard\`), or set the tier to strict`,
      },
    ];
  }
  return [];
}

function headLines(scope: string, answer: ChainAnswer, tiers: readonly Tier[]): Line[] {
  return tiers
    .filter((tier) => answer.sealing_head[tier] === null)
    .map((tier) => ({
      status: "warn" as const,
      message: `${scope}: no ${tier} epoch has pin evidence, so nothing can be sealed to the ${tier} chain`,
      remedy: `let the interactive holder compare the fingerprints of the newest ${tier} epoch of ${scope} and confirm it in its window (SealedPinConfirm); \`groundnote sealed chain show ${scope}\` names who confirmed`,
    }));
}

/** The fix for a chain the service did not give, by its code; the code is shown only in its allowed form. */
function noChainRemedy(scope: string, code: string): string {
  switch (code) {
    case "sealed-off":
    case "sealed-scope-off":
      return `the service runs without ${scope} in its sealed block: restart it with this groundnote.json`;
    case "scope-unknown":
      return `create the scope with \`groundnote scope create ${scope}\``;
    case "internal":
      return `the service could not read the chains of ${scope}, its scope file may be damaged: read the service log, then restore the scope from the newest good backup (\`groundnote restore\`)`;
    case UNKNOWN_SHAPE:
      return "the service answers in a form this CLI does not read: run the CLI of the service's version (see version)";
    case "unexpected-response":
      return `the service failed on the chain of ${scope} without an error body: read the service log for the cause, then run doctor again`;
    default:
      return `see \`groundnote sealed chain show ${scope}\` and the service log`;
  }
}

async function scopeLines(facts: SealedRecipientsFacts, instance: string, sealed: SealedConfig, item: SealedScopeChain, keygenOk: boolean): Promise<Line[]> {
  const { scope, tier, chain } = item;
  if (!chain.ok) return [{ status: "fail", message: `${scope}: the service gave no chain (${shownCode(chain.code)})`, remedy: noChainRemedy(scope, chain.code) }];
  const { answer } = chain;
  if (answer.instance !== instance) {
    return [
      {
        status: "fail",
        message: `${scope}: the service answers for instance ${answer.instance}, groundnote.json names ${instance}`,
        remedy: "run doctor with the groundnote.json of the service it asks (GROUNDNOTE_CONFIG, GROUNDNOTE_DATA_DIR), or set `instance` back to the name the chains were signed for",
      },
    ];
  }
  if (answer.tier !== tier) {
    return [{ status: "fail", message: `${scope}: the service runs tier ${answer.tier}, groundnote.json says ${tier}`, remedy: "restart the service with this groundnote.json" }];
  }
  const strict = chainOf(answer, "strict");
  const standard = chainOf(answer, "standard");
  const broken = [strict, standard].flatMap((c) => (c.ok ? [] : [c.problem]));
  // The host checked every epoch at its insert, so a failing one means the scope file changed since. A rebase may not
  // void an epoch a holder took (`sealed-void-pinned`, D423); then only the restore is left.
  const rebase = `the scope file changed after the insert: compare the chain with \`groundnote sealed chain verify\` on the operator's machine; leave a wrong epoch that no holder took behind by a rebase (\`groundnote sealed chain draft ${scope} --tier <tier> --rebase <base>\`); one a holder took (\`sealed-void-pinned\`) only a restore of the scope from the newest good backup removes (\`groundnote restore\`)`;
  if (!strict.ok || !standard.ok) return broken.map((problem) => ({ status: "fail", message: `${scope}: ${problem}`, remedy: rebase }));
  const strictHead = strict.epochs.findLast((e) => e.voidedBy === null)?.set;
  const hasStandard = standard.epochs.some((e) => counts(e, strict.epochs));
  if (strictHead?.tier !== "strict") {
    return [{ status: "fail", message: `${scope}: sealed, but no strict chain is stored`, remedy: `draft, sign and submit strict epoch 1 of ${scope} (\`groundnote sealed chain draft ${scope} --tier strict\`, then \`sealed chain submit\`)` }];
  }
  const lines = [...tierLines(scope, tier, standard.epochs.length > 0, hasStandard), ...floorLines(scope, sealed, strictHead)];
  if (keygenOk) {
    const problem = await recheck({ keygen: facts.keygen, instance, scope }, strict.epochs, standard.epochs);
    if (problem !== null) lines.push({ status: "fail", message: `${scope}: ${problem}`, remedy: rebase });
  }
  return [...lines, ...headLines(scope, answer, hasStandard ? ["strict", "standard"] : ["strict"])];
}

/**
 * The holders the epoch at the sealing head of each chain names in this scope: that is what is sealed to. An epoch that
 * waits for its confirmation does not count yet, neither for a holder it adds nor for one it drops; a chain without a
 * sealing head does not count either, it has its own warning. Null when the service gave no consistent chain to read
 * them from, or a sealing head that names no stored epoch.
 */
function namedHolders(item: SealedScopeChain): string[] | null {
  if (!item.chain.ok) return null;
  const { answer } = item.chain;
  const named: string[] = [];
  for (const tier of ["strict", "standard"] as const) {
    const chain = chainOf(answer, tier);
    if (!chain.ok) return null;
    const head = answer.sealing_head[tier];
    if (head === null) continue;
    const entry = chain.epochs.find((e) => e.set.epoch === head);
    if (entry === undefined) return null;
    named.push(...entry.set.recipients.map((r) => r.holder));
  }
  return named;
}

/** At most this many holders are named one by one; the rest are counted, so a long list cannot flood the report. */
const SHOWN_HOLDERS = 20;

function holderRefused(code: string): Line {
  const remedy = code === HOLDERS_UNKNOWN_SHAPE ? "the service answers the key holder list in a form this CLI does not read: run the CLI of the service's version (see version)" : "see `groundnote keyholder list` and the service log";
  return { status: "warn", message: `the service gave no key holder list (${shownCode(code)})`, remedy };
}

/**
 * A holder registered and not revoked that the epoch at the sealing head of no chain of any scope names: nothing new is
 * sealed to it, and it can still sign in. Only when every scope gave a consistent chain, else a holder might stand in the
 * one that did not.
 */
function holderLines(holders: HoldersFetch | null, chains: readonly SealedScopeChain[]): Line[] {
  if (holders === null) return [];
  if (!holders.ok) return [holderRefused(holders.code)];
  const named = chains.map(namedHolders);
  if (named.some((list) => list === null)) return [];
  const seen = new Set(named.flatMap((list) => list ?? []));
  const unnamed = holders.holders.filter((holder) => holder.status === "active" && !seen.has(holder.id));
  const lines: Line[] = unnamed.slice(0, SHOWN_HOLDERS).map((holder) => {
    const id = shownCode(holder.id);
    return {
      status: "warn",
      message: `key holder ${id} is registered, but the sealing head of no sealed chain names it`,
      remedy: `add ${id} to the recipients of the next epoch of its scope (\`groundnote sealed chain draft <scope> --tier <tier> --from <recipients.json>\`), or revoke it with \`groundnote keyholder disable ${id}\``,
    };
  });
  const rest = unnamed.length - SHOWN_HOLDERS;
  if (rest > 0) lines.push({ status: "warn", message: `… and ${String(rest)} more key holders that the sealing head of no sealed chain names`, remedy: "see `groundnote keyholder list`, then add or disable each as above" });
  return lines;
}

/** One finding over every scope of `sealed.scopes`: the worst line decides, every red line names its own fix. */
export async function checkSealedRecipients(facts: SealedRecipientsFacts): Promise<Finding> {
  if (!facts.host) return skip(ID, NO_HOST);
  if (facts.config === undefined) return skip(ID, "groundnote.json unreadable (see config-file)");
  const sealed = facts.config.sealed;
  if (sealed === undefined) return skip(ID, "no sealed block in groundnote.json");
  const keygenOk = keygenUsable(facts.keygen);
  const lines: Line[] = keygenOk
    ? []
    : [{ status: "fail", message: `no executable ssh-keygen at ${facts.keygen}; no chain can be checked`, remedy: `install OpenSSH so that ${facts.keygen} is an executable file; the service does not start with the sealed block without it` }];
  if (facts.chains === null) {
    if (lines.length > 0) return fail(ID, lines.map((l) => l.message).join("; "), lines.map((l) => l.remedy).join("; "));
    return skip(ID, "the service did not answer (see ops-socket)");
  }
  for (const item of facts.chains) lines.push(...(await scopeLines(facts, facts.config.instance, sealed, item, keygenOk)));
  lines.push(...holderLines(facts.holders, facts.chains));
  const status = worst(lines.map((l) => l.status));
  if (status === "skip") return ok(ID, `${String(facts.chains.length)} sealed scopes match their signed chains`);
  const message = lines.map((l) => l.message).join("; ");
  const remedy = lines.map((l) => l.remedy).join("; ");
  return status === "fail" ? fail(ID, message, remedy) : warn(ID, message, remedy);
}
