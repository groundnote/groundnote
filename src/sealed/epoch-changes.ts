import { sshFingerprint } from "./ssh-signature.js";
import type { RecipientSet } from "./statements.js";

/**
 * What an epoch changes against the epoch it builds on (architecture.md §16.5, D424), for `sealed chain show`, `pin` and
 * `verify`: new and removed holders and recipients, a holder's changed kind, new and changed signing keys, added and
 * dropped kind floors. A new
 * recipient and a new or changed signing key carry the value a person types from the holder's device before an online
 * signer's epoch is pinned, since the host drafted the epoch and its signer may not have seen the keys.
 */

export interface TypedValue {
  /** Names the value in the prompt: kind, holder and what it is. */
  label: string;
  shape: "ssh" | "hex";
  /** The full `SshFingerprint` or hex fingerprint. */
  value: string;
}

export interface EpochChange {
  text: string;
  typed?: TypedValue;
}

const floorsOf = (set: RecipientSet | null): string[] => (set?.tier === "strict" ? Object.keys(set.kind_floors).sort() : []);

/** Changes of `after` against `before` (null at a bootstrap: everything is new). */
export function epochChanges(before: RecipientSet | null, after: RecipientSet): EpochChange[] {
  const changes: EpochChange[] = [];
  const old = before?.recipients ?? [];
  const holders = new Set(old.map((r) => r.holder));
  for (const r of after.recipients) {
    const was = old.find((o) => o.holder === r.holder);
    if (!holders.has(r.holder)) changes.push({ text: `new holder ${r.holder} (${r.kind})` });
    if (was !== undefined && was.kind !== r.kind) changes.push({ text: `changed kind of ${r.holder} ${was.kind} -> ${r.kind}` });
    if (!old.some((o) => o.fingerprint === r.fingerprint)) {
      changes.push({ text: `new recipient ${r.kind} ${r.holder} ${r.fingerprint}`, typed: { label: `the ${r.kind} recipient of ${r.holder}`, shape: "hex", value: r.fingerprint } });
    }
    if (r.kind === "recovery") continue;
    const key = sshFingerprint(r.signing_key);
    const wasKey = was === undefined || was.kind === "recovery" ? undefined : sshFingerprint(was.signing_key);
    if (wasKey === key) continue;
    const text = wasKey === undefined ? `new signing key of ${r.holder} ${key}` : `changed signing key of ${r.holder} ${wasKey} -> ${key}`;
    changes.push({ text, typed: { label: `the signing key of ${r.kind} holder ${r.holder}`, shape: "ssh", value: key } });
  }
  for (const o of old) if (!after.recipients.some((r) => r.fingerprint === o.fingerprint)) changes.push({ text: `removed recipient ${o.kind} ${o.holder} ${o.fingerprint}` });
  if (after.tier === "strict" && before?.tier === "strict") {
    const was = floorsOf(before);
    const now = floorsOf(after);
    for (const kind of now) if (!was.includes(kind)) changes.push({ text: `added kind floor ${kind} (strict)` });
    for (const kind of was) if (!now.includes(kind)) changes.push({ text: `dropped kind floor ${kind}: no longer kept strict` });
  }
  return changes;
}
