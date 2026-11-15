import { z } from "zod";
import type { SealedConfig } from "../../config/sealed.js";
import { canonicalJson, parseSignedStatement, type PinnedChains } from "../../sealed/chain.js";
import type { ReportRead } from "../../sealed/integrity-report.js";
import { compareIntegrity } from "../../sealed/manifest.js";
import { headEpochs } from "../../sealed/manifest-store.js";
import { sshFingerprint } from "../../sealed/ssh-signature.js";
import { ManifestSignature, type ManifestEpoch } from "../../sealed/statements.js";
import type { Finding } from "../schemas.js";
import { fail, NO_HOST, ok, skip, warn, worst } from "./checks.js";
import { chainOf, counts, type SealedScopeChain, type Verified } from "./sealed-checks.js";
import { shownCode } from "./service-checks.js";

/**
 * `sealed-manifest` (architecture.md §16.16, 4f-1c-2): the newest stored integrity manifest against the report the service
 * would serve and against the stored heads, the signers no manifest can count, and the holders the channel still serves
 * the report to although no current head names them. Like `sealed-recipients` it guards against a mistake in the setup,
 * not against a host taken over: only the holders' own check protects (4f-1e). Message and remedy reach the terminal
 * through `visible()` of `doctor/run.ts`; no value of the report or the manifest enters them, only the names of fields.
 */

const ID = "sealed-manifest";

const NAMESPACE = "groundnote-sealed-manifest";

/** How a new manifest is made: the signer tool of 4f-1d, draft and submit on the host, verify and sign on the signer's machine. */
const RESIGN = "draft a new manifest on the host (`groundnote sealed manifest draft`), check it on the signer's own machine (`groundnote sealed manifest verify`), sign it there for every scope with a strict head (`ssh-keygen -Y sign -n groundnote-sealed-manifest`) and submit it on the host (`groundnote sealed manifest submit`, architecture.md §16.16); without an own last signed manifest its seq is only the host's word: check the full content";

/** `GET /ops/sealed/manifest`: the newest stored manifest with its signatures, or null before the first. */
export const ManifestAnswer = z
  .object({
    manifest: z
      .object({ seq: z.number().int().positive(), statement: z.string(), statement_sha256: z.string(), submitted_at: z.string(), signatures: z.array(ManifestSignature) })
      .strict()
      .nullable(),
  })
  .strict();
export type ManifestAnswer = z.infer<typeof ManifestAnswer>;

/** An answer of `GET /ops/sealed/manifest` that doctor cannot read; its own code, like `UNKNOWN_SHAPE` for the chain. */
export const MANIFEST_UNKNOWN_SHAPE = "manifest-answer-unknown";

export type ManifestFetch = { ok: true; answer: ManifestAnswer } | { ok: false; code: string };

/** The registered holders with the fingerprint of their `auth_key`, revoked ones included, as `keyholder list` gives them. */
export type ManifestHolders = { ok: true; holders: readonly { id: string; status: "active" | "revoked"; auth_key_fingerprint: string }[] } | { ok: false; code: string } | null;

export interface SealedManifestFacts {
  host: boolean;
  /** The parsed config; undefined when groundnote.json is unreadable. */
  config: { instance: string; sealed?: SealedConfig | undefined } | undefined;
  /** Null when the service did not answer `GET /ops/status`. */
  chains: SealedScopeChain[] | null;
  /** `GET /ops/sealed/manifest`; null when it was not asked (the chains were not). */
  manifest: ManifestFetch | null;
  holders: ManifestHolders;
  /** The reader's answer for `sealed.integrity.report_dir`; null when that key is not set. */
  read: ReportRead | null;
}

interface Line {
  status: "warn" | "fail";
  message: string;
  remedy: string;
}

interface ScopeChains {
  scope: string;
  strict: Verified[];
  standard: Verified[];
  head: { strict: Verified | undefined; standard: Verified | undefined };
}

/** Every chain parsed with its sealing head; null when one is missing, of another instance or not consistent (`sealed-recipients` names it). */
function usableChains(instance: string, chains: readonly SealedScopeChain[]): ScopeChains[] | null {
  const out: ScopeChains[] = [];
  for (const item of chains) {
    if (!item.chain.ok || item.chain.answer.instance !== instance) return null;
    const { answer } = item.chain;
    const strict = chainOf(answer, "strict");
    const standard = chainOf(answer, "standard");
    if (!strict.ok || !standard.ok) return null;
    const at = (epochs: Verified[], epoch: number | null): Verified | undefined | null => (epoch === null ? undefined : (epochs.find((e) => e.set.epoch === epoch) ?? null));
    const head = { strict: at(strict.epochs, answer.sealing_head.strict), standard: at(standard.epochs, answer.sealing_head.standard) };
    if (head.strict === null || head.standard === null) return null;
    out.push({ scope: item.scope, strict: strict.epochs, standard: standard.epochs, head: { strict: head.strict, standard: head.standard } });
  }
  return out;
}

/** Per scope its sealing heads, as `manifestHeads()` of the ops routes reads them with `sealingHead()`. */
function headsOf(scopes: readonly ScopeChains[]): Map<string, PinnedChains> {
  const heads = new Map<string, PinnedChains>();
  for (const { scope, head } of scopes) {
    const pinned: PinnedChains = {};
    if (head.strict?.set.tier === "strict") pinned.strict = { set: head.strict.set, sha256: head.strict.sha256 };
    if (head.standard?.set.tier === "standard") pinned.standard = { set: head.standard.set, sha256: head.standard.sha256 };
    heads.set(scope, pinned);
  }
  return heads;
}

/** The scopes whose entries of `epochs` differ between the manifest and the stored heads, sorted. */
function movedScopes(signed: readonly ManifestEpoch[], stored: readonly ManifestEpoch[]): string[] {
  const of = (entries: readonly ManifestEpoch[], scope: string): string => canonicalJson(entries.filter((entry) => entry.scope === scope));
  const scopes = [...new Set([...signed, ...stored].map((entry) => entry.scope))].sort();
  return scopes.filter((scope) => of(signed, scope) !== of(stored, scope));
}

function refusedRemedy(code: string): string {
  if (code === MANIFEST_UNKNOWN_SHAPE) return "the service answers the manifest in a form this CLI does not read: run the CLI of the service's version (see version)";
  return "read the service log for the cause of `GET /ops/sealed/manifest`, then run doctor again";
}

/** The newest manifest against the stored heads (when every chain is usable) and the report (when one was read). */
function manifestLines(fetch: ManifestFetch, scopes: readonly ScopeChains[] | null, read: ReportRead | null): { lines: Line[]; seq: number | null } {
  if (!fetch.ok) return { lines: [{ status: "fail", message: `the service gave no integrity manifest (${shownCode(fetch.code)})`, remedy: refusedRemedy(fetch.code) }], seq: null };
  const stored = fetch.answer.manifest;
  if (stored === null) {
    return { lines: [{ status: "warn", message: "sealed.channel is set, but no integrity manifest is stored, so the gate of every holder stays closed", remedy: RESIGN }], seq: null };
  }
  const seq = String(stored.seq);
  const parsed = parseSignedStatement(NAMESPACE, Buffer.from(stored.statement, "utf8"));
  if (!parsed.ok) {
    return { lines: [{ status: "fail", message: `the newest manifest (seq ${seq}) does not parse (${parsed.code})`, remedy: "the ops database changed after the submit: read the service log, then restore it from the newest good backup (`groundnote restore`)" }], seq: stored.seq };
  }
  const manifest = parsed.statement;
  const lines: Line[] = [];
  if (scopes !== null) {
    const moved = movedScopes(manifest.epochs, headEpochs(headsOf(scopes)));
    if (moved.length > 0) {
      lines.push({ status: "fail", message: `the newest manifest (seq ${seq}) names other epochs than the stored heads of ${moved.join(", ")}, so no holder accepts it`, remedy: `${RESIGN}; \`groundnote sealed chain show <scope>\` names the stored heads` });
    }
  }
  if (read?.ok === true) {
    const compared = compareIntegrity(read.report, manifest);
    if (!compared.ok) {
      lines.push({
        status: "fail",
        message: `the report differs from the newest manifest (seq ${seq}) in ${compared.fields.join(", ")}, so every holder stops at its next check`,
        remedy: `find the change on the host (docs/guide/host-integrity.md names what each field covers); one you did not make is what the holders stop for, take it back or treat the host as taken over; for one you made, ${RESIGN}`,
      });
    }
  }
  return { lines, seq: stored.seq };
}

/** Without a report there is nothing to compare; without Docker on the host there is never one (b7). */
function reportLines(read: ReportRead | null): Line[] {
  if (read?.ok === true) return [];
  const why = read === null ? "sealed.integrity.report_dir is not set" : `reason ${read.reason}`;
  return [
    {
      status: "warn",
      message: `no integrity report to compare the manifest with (${why}, see sealed-integrity-report); without Docker on the host there is none, 4f-1 is not available and the gate of every holder stays closed`,
      remedy: "fix the report as sealed-integrity-report says; the reporter reads the container by `docker inspect`, so the host needs Docker (docs/guide/host-integrity.md)",
    },
  ];
}

function addTo(map: Map<string, string[]>, key: string, value: string): void {
  map.set(key, [...(map.get(key) ?? []), value]);
}

/**
 * Every signer of a stored strict head whose key is also a holder's, as the `auth_key` of any registered holder (revoked
 * ones included) or the `signing_key` of a recipient of a stored head: `verifyManifestScope` counts no such key, so
 * that signer can sign no manifest (R5 of the review of 4f-1a). Standard epochs have no signers of their own.
 */
function signerLines(scopes: readonly ScopeChains[], holders: ManifestHolders): Line[] {
  const keys = new Map<string, string[]>();
  if (holders?.ok === true) for (const holder of holders.holders) addTo(keys, holder.auth_key_fingerprint, `auth_key of key holder ${shownCode(holder.id)}`);
  for (const { head } of scopes) {
    for (const entry of [head.strict, head.standard]) {
      for (const recipient of entry?.set.recipients ?? []) if ("signing_key" in recipient) addTo(keys, sshFingerprint(recipient.signing_key), `signing_key of key holder ${recipient.holder}`);
    }
  }
  const lines: Line[] = [];
  for (const { scope, head } of scopes) {
    if (head.strict?.set.tier !== "strict") continue;
    const epoch = String(head.strict.set.epoch);
    for (const signer of head.strict.set.signers) {
      const fingerprint = sshFingerprint(signer.key);
      const also = [...new Set(keys.get(fingerprint) ?? [])];
      if (also.length === 0) continue;
      lines.push({
        status: "warn",
        message: `${scope}: ${signer.role} signer ${fingerprint} of strict epoch ${epoch} is also the ${also.join(" and the ")}, so no manifest counts its signature`,
        remedy: `give that signer a key of its own in a new strict epoch of ${scope} (\`groundnote sealed chain draft ${scope} --tier strict\`); a key that is also a holder's never signs a manifest`,
      });
    }
  }
  return lines;
}

/**
 * A holder not revoked that a stored epoch names (so the channel route serves it the report, `GET /keyholder/v1/integrity`)
 * while every epoch naming it is superseded: voided, or below the sealing head of its chain. An epoch at or above the
 * sealing head counts as current, one waiting for its confirmation included. Decided by the coordinator, 2026-11-15
 * (S1 of the security review of 4f-1c): only the revocation stops the report.
 */
function supersededLines(scopes: readonly ScopeChains[], holders: ManifestHolders): Line[] {
  if (holders?.ok !== true) return [];
  const named = new Set<string>();
  const current = new Set<string>();
  for (const { strict, standard, head } of scopes) {
    for (const [epochs, top] of [[strict, head.strict], [standard, head.standard]] as const) {
      for (const entry of epochs) {
        const ids = entry.set.recipients.map((recipient) => recipient.holder);
        for (const id of ids) named.add(id);
        if (counts(entry, strict) && entry.set.epoch >= (top?.set.epoch ?? 0)) for (const id of ids) current.add(id);
      }
    }
  }
  return holders.holders
    .filter((holder) => holder.status === "active" && named.has(holder.id) && !current.has(holder.id))
    .map((holder) => {
      const id = shownCode(holder.id);
      return {
        status: "warn",
        message: `key holder ${id} is not revoked and only superseded epochs name it, no current head: the channel still serves it the host's integrity report`,
        remedy: `revoke it with \`groundnote keyholder disable ${id}\`; taking it out of the sets does not stop the report, only the revocation does`,
      };
    });
}

/** One finding: the worst line decides, every red or yellow line names its own fix. */
export function checkSealedManifest(facts: SealedManifestFacts): Finding {
  if (!facts.host) return skip(ID, NO_HOST);
  if (facts.config === undefined) return skip(ID, "groundnote.json unreadable (see config-file)");
  if (facts.config.sealed?.channel === undefined) return skip(ID, "no sealed.channel in groundnote.json, so no holder asks for the manifest");
  if (facts.chains === null || facts.manifest === null) return skip(ID, "the service did not answer (see ops-socket)");
  const scopes = usableChains(facts.config.instance, facts.chains);
  const { lines, seq } = manifestLines(facts.manifest, scopes, facts.read);
  lines.push(...reportLines(facts.read));
  if (scopes !== null) lines.push(...signerLines(scopes, facts.holders), ...supersededLines(scopes, facts.holders));
  const status = worst(lines.map((l) => l.status));
  if (status === "skip") {
    const heads = scopes === null ? "; its epochs are not compared while a chain is unusable (see sealed-recipients)" : " and the stored heads";
    return ok(ID, `the newest manifest (seq ${String(seq)}) matches the report${heads}`);
  }
  const message = lines.map((l) => l.message).join("; ");
  const remedy = lines.map((l) => l.remedy).join("; ");
  return status === "fail" ? fail(ID, message, remedy) : warn(ID, message, remedy);
}
