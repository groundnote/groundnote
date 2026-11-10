import { readFileSync } from "node:fs";
import { z } from "zod";
import { ScopeName } from "../config/scope-name.js";
import { checkPrivate, PinStoreError } from "../sealed/pin-store.js";
import { sshFingerprint } from "../sealed/ssh-signature.js";
import type { RecipientSet } from "../sealed/statements.js";
import { SealedKind, Sha256, SshFingerprint } from "../sealed/statements.js";
import { CommandError, type CommandIo } from "./cli-io.js";

/**
 * The first-use comparison of `sealed chain pin` (architecture.md §16.5, D424): at a bootstrap every signer and every
 * recipient of the epoch, every holder's signing key and every kind floor is compared against values from outside the
 * host, from an expectation file (`--expect`) or typed. The host's root knows the public recovery key, so comparing
 * recovery alone would pin a chain with its own online signer and holders; a holder's signing key it swapped would let it
 * sign that holder's `SealedPinConfirm`; a floor it dropped would move a kind into the standard chain. Both sides are
 * compared as sets: a value of the export nobody expected and an expected value the export lacks are both a mismatch.
 */

export const EXPECT_FORMAT = "groundnote-sealed-expect/1";
const SIGNER_CHARS = 16;
const RECIPIENT_CHARS = 20;
const SIGNER_PREFIX = "SHA256:";

const ExpectFile = z.object({
  format: z.literal(EXPECT_FORMAT),
  instance: ScopeName,
  scope: ScopeName,
  signers: z.array(z.object({ role: z.enum(["online", "recovery"]), fingerprint: SshFingerprint }).strict()),
  recipients: z.array(z.object({ kind: z.enum(["interactive", "always-on", "recovery"]), fingerprint: Sha256 }).strict()),
  signing_keys: z.array(z.object({ kind: z.enum(["interactive", "always-on"]), fingerprint: SshFingerprint }).strict()),
  kind_floors: z.partialRecord(SealedKind, z.literal("strict")),
}).strict();

/** One value to compare: `what` names role or kind, `value` is a full fingerprint or, typed, its start. */
export interface Entry {
  what: string;
  value: string;
}

export type Expectation = readonly Entry[];

type Shape = "ssh" | "hex" | "name";
const LEAST: Record<Shape, number> = { ssh: SIGNER_PREFIX.length + SIGNER_CHARS, hex: RECIPIENT_CHARS, name: 0 };

const GROUPS: readonly { what: string; shape: Shape; source: string }[] = [
  { what: "online signer", shape: "ssh", source: "from your own key (ssh-keygen -lf, Secretive)" },
  { what: "recovery signer", shape: "ssh", source: "from paper" },
  { what: "interactive recipient", shape: "hex", source: "from age-plugin-se on that device" },
  { what: "always-on recipient", shape: "hex", source: "from age-plugin-se on that device" },
  { what: "recovery recipient", shape: "hex", source: "from paper" },
  { what: "interactive signing key", shape: "ssh", source: "from the holder's key on that device (ssh-keygen -lf, Secretive)" },
  { what: "always-on signing key", shape: "ssh", source: "from the holder's key on that device (ssh-keygen -lf)" },
  { what: "kind floor", shape: "name", source: "from your own list of kinds that stay strict" },
];

const shapeOf = (what: string): Shape => GROUPS.find((group) => group.what === what)?.shape ?? "name";

/** What the prompts ask for: a start of at least the least length, or the whole value as copied. */
export const TYPED_PROMPT: Record<"ssh" | "hex", string> = {
  ssh: `the first ${String(SIGNER_CHARS)} or more characters after ${SIGNER_PREFIX} of its fingerprint (with or without ${SIGNER_PREFIX})`,
  hex: `the first ${String(RECIPIENT_CHARS)} or more hex characters of its fingerprint`,
};

/** A typed or pasted value as the full one is written: `SHA256:` added when it was left out, hex in lower case. */
export function typedValue(shape: "ssh" | "hex", line: string): string {
  if (shape === "hex") return line.toLowerCase();
  return line.startsWith(SIGNER_PREFIX) ? line : `${SIGNER_PREFIX}${line}`;
}

/** A start counts only at its least length, so a short one never matches by accident; longer counts while it fits. */
export function typedMatches(shape: "ssh" | "hex", typed: string, full: string): boolean {
  return typed.length >= LEAST[shape] && full.startsWith(typed);
}

/** Reads `--expect`: a regular file of the own user, closed to group and others, of this instance and scope. */
export function readExpectation(path: string, instance: string, scope: string): Expectation {
  try {
    checkPrivate(path, "file");
  } catch (error) {
    if (error instanceof PinStoreError) throw new CommandError("sealed-expect-permissions", error.detail);
    if (error instanceof Error && "code" in error && error.code === "ENOENT") throw new CommandError("sealed-expect-invalid", `cannot read the expectation ${path}`);
    throw error;
  }
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    throw new CommandError("sealed-expect-invalid", `${path} is not JSON`);
  }
  const parsed = ExpectFile.safeParse(value);
  if (!parsed.success) throw new CommandError("sealed-expect-invalid", `${path} is no ${EXPECT_FORMAT}`);
  if (parsed.data.instance !== instance || parsed.data.scope !== scope) throw new CommandError("sealed-expect-invalid", `${path} is for instance ${parsed.data.instance}, scope ${parsed.data.scope}`);
  return [
    ...parsed.data.signers.map((s) => ({ what: `${s.role} signer`, value: s.fingerprint })),
    ...parsed.data.recipients.map((r) => ({ what: `${r.kind} recipient`, value: r.fingerprint })),
    ...parsed.data.signing_keys.map((k) => ({ what: `${k.kind} signing key`, value: k.fingerprint })),
    ...Object.keys(parsed.data.kind_floors).map((kind) => ({ what: "kind floor", value: kind })),
  ];
}

/** What the export holds: signers and signing keys by `SshFingerprint`, recipients by hex fingerprint, floors by kind. */
function exported(set: RecipientSet): Entry[] {
  const signers = set.tier === "strict" ? set.signers.map((s) => ({ what: `${s.role} signer`, value: sshFingerprint(s.key) })) : [];
  const floors = set.tier === "strict" ? Object.keys(set.kind_floors).map((kind) => ({ what: "kind floor", value: kind })) : [];
  const keys = set.recipients.flatMap((r) => (r.kind === "recovery" ? [] : [{ what: `${r.kind} signing key`, value: sshFingerprint(r.signing_key) }]));
  return [...signers, ...set.recipients.map((r) => ({ what: `${r.kind} recipient`, value: r.fingerprint })), ...keys, ...floors];
}

/** Typed values: per role and kind one line each, an empty line ends the group. Echoed, these are no secrets. */
export async function typeExpectation(ask: (prompt: string) => Promise<string>): Promise<Expectation> {
  const typed: Entry[] = [];
  const asked: Record<Shape, string> = { ...TYPED_PROMPT, name: "the kind's name" };
  for (const group of GROUPS) {
    for (let n = 1; ; n++) {
      const line = await ask(`${group.what} ${String(n)}: ${asked[group.shape]}, ${group.source} (empty line: no more): `);
      if (line === "") break;
      typed.push({ what: group.what, value: group.shape === "name" ? line : typedValue(group.shape, line) });
    }
  }
  return typed;
}

/** A fingerprint as its start or whole (`typedMatches`), a kind only as a whole. */
function covers(expected: Entry, actual: Entry): boolean {
  if (expected.what !== actual.what) return false;
  const shape = shapeOf(expected.what);
  if (shape === "name") return expected.value === actual.value;
  return typedMatches(shape, expected.value, actual.value);
}

/** Matches expectation and export one to one; returns what the export holds unexpected and what it lacks. */
export function compareFirstUse(set: RecipientSet, expectation: Expectation): { unexpected: Entry[]; missing: Entry[] } {
  const open = exported(set);
  const missing: Entry[] = [];
  for (const expected of expectation) {
    const at = open.findIndex((actual) => covers(expected, actual));
    if (at === -1) missing.push(expected);
    else open.splice(at, 1);
  }
  return { unexpected: open, missing };
}

export function printMismatch(io: CommandIo, result: { unexpected: Entry[]; missing: Entry[] }): void {
  for (const entry of result.unexpected) io.stderr(`  in the export, not expected: ${entry.what} ${entry.value}\n`);
  for (const entry of result.missing) io.stderr(`  expected, not in the export: ${entry.what} ${entry.value}\n`);
}
