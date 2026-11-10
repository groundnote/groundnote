import { readFileSync } from "node:fs";
import { z } from "zod";
import { ScopeName } from "../config/scope-name.js";
import { checkPrivate, PinStoreError } from "../sealed/pin-store.js";
import { sshFingerprint } from "../sealed/ssh-signature.js";
import type { RecipientSet } from "../sealed/statements.js";
import { Sha256, SshFingerprint } from "../sealed/statements.js";
import { CommandError, type CommandIo } from "./cli-io.js";

/**
 * The first-use comparison of `sealed chain pin` (architecture.md §16.5, D424): at a bootstrap every signer and every
 * recipient of the epoch is compared against values from outside the host, from an expectation file (`--expect`) or
 * typed. The host's root knows the public recovery key, so comparing recovery alone would pin a chain with its own online
 * signer and holders. Both sides are compared as sets: a value of the export nobody expected and an expected value the
 * export lacks are both a mismatch.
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
}).strict();

/** One value to compare: `what` names role or kind, `value` is a full fingerprint or, typed, its start. */
export interface Entry {
  what: string;
  value: string;
}

export type Expectation = readonly Entry[];

const GROUPS = [
  { what: "online signer", signer: true, source: "from your own key (ssh-keygen -lf, Secretive)" },
  { what: "recovery signer", signer: true, source: "from paper" },
  { what: "interactive recipient", signer: false, source: "from age-plugin-se on that device" },
  { what: "always-on recipient", signer: false, source: "from age-plugin-se on that device" },
  { what: "recovery recipient", signer: false, source: "from paper" },
] as const;

/** Reads `--expect`: a regular file of the own user, closed to group and others, of this instance and scope. */
export function readExpectation(path: string, instance: string, scope: string): Expectation {
  try {
    checkPrivate(path, "file");
  } catch (error) {
    if (error instanceof PinStoreError) throw new CommandError("sealed-expect-permissions", error.message);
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
  ];
}

/** What the export holds: every signer by `SshFingerprint`, every recipient by its hex fingerprint. */
function exported(set: RecipientSet): Entry[] {
  const signers = set.tier === "strict" ? set.signers.map((s) => ({ what: `${s.role} signer`, value: sshFingerprint(s.key) })) : [];
  return [...signers, ...set.recipients.map((r) => ({ what: `${r.kind} recipient`, value: r.fingerprint }))];
}

/** Typed values: per role and kind one line each, an empty line ends the group. Echoed, these are no secrets. */
export async function typeExpectation(ask: (prompt: string) => Promise<string>): Promise<Expectation> {
  const typed: Entry[] = [];
  for (const group of GROUPS) {
    const chars = group.signer ? `${String(SIGNER_CHARS)} characters after ${SIGNER_PREFIX}` : `${String(RECIPIENT_CHARS)} hex characters`;
    for (let n = 1; ; n++) {
      const line = await ask(`${group.what} ${String(n)}: first ${chars} of its fingerprint, ${group.source} (empty line: no more): `);
      if (line === "") break;
      typed.push({ what: group.what, value: group.signer ? `${SIGNER_PREFIX}${line}` : line.toLowerCase() });
    }
  }
  return typed;
}

/** A typed start counts only at its full length, so a short one never matches by accident. */
function covers(expected: Entry, actual: Entry): boolean {
  const least = expected.what.endsWith("signer") ? SIGNER_PREFIX.length + SIGNER_CHARS : RECIPIENT_CHARS;
  return expected.what === actual.what && expected.value.length >= least && actual.value.startsWith(expected.value);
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
