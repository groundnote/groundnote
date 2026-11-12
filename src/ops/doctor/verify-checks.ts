import { z } from "zod";
import type { Finding } from "../schemas.js";
import { fail, NO_HOST, ok, skip, warn } from "./checks.js";
import { shownCode } from "./service-checks.js";

/**
 * `sealed-unverified`, `sealed-verify-failed`, `sealed-blob-partly-readable` (architecture.md §16.6, §16.14 4e-1) and `sealed-dates-unbound` (4e-1b),
 * from `GET /ops/sealed/:scope/verification`. Like `sealed-recipients` they read what the host stored: a root host can
 * forge them; the holder's own alarm is what protects.
 */

export const WARN_AFTER_MS = 24 * 60 * 60_000;
export const FAIL_AFTER_MS = 7 * 24 * 60 * 60_000;
/** At most this many refs are named per line; the rest are counted. */
const SHOWN = 5;

const Ref = z.string().regex(/^groundnote:sealed\/[a-z][a-z0-9-]{1,39}\/s\d{4,}@[1-9]\d*$/);
const HolderId = z.string().regex(/^h-[a-z0-9]{8}$/);
const Instant = z.iso.datetime();

/** The answer of `GET /ops/sealed/:scope/verification`. */
export const VerificationAnswer = z
  .object({
    scope: z.string(),
    unverified: z.array(z.object({ ref: Ref, since: Instant }).strict()),
    failed: z.array(z.object({ ref: Ref, holder: HolderId, verify_kind: z.enum(["structural", "full"]), checked_at: Instant }).strict()),
    partly_readable: z.array(z.object({ ref: Ref, readable: z.array(HolderId), unreadable: z.array(HolderId) }).strict()),
    dates_unbound: z.array(z.object({ ref: Ref }).strict()),
    dates_stated: z.number().int().min(0),
  })
  .strict();
export type VerificationAnswer = z.infer<typeof VerificationAnswer>;

/** An answer this CLI cannot read: CLI and service differ in version. */
export const VERIFICATION_UNKNOWN_SHAPE = "verification-answer-unknown";

export type VerificationFetch = { scope: string } & ({ ok: true; answer: VerificationAnswer } | { ok: false; code: string });

export interface VerificationFacts {
  host: boolean;
  now: Date;
  /** False without a readable groundnote.json or without its `sealed` block. */
  sealed: boolean;
  /** Null when the service did not answer `GET /ops/status`. */
  scopes: VerificationFetch[] | null;
}

function listed(refs: readonly string[]): string {
  const shown = refs.slice(0, SHOWN).join(", ");
  return refs.length > SHOWN ? `${shown} and ${String(refs.length - SHOWN)} more` : shown;
}

function scopesOr(facts: VerificationFacts, id: Parameters<typeof skip>[0]): VerificationFetch[] | Finding {
  if (!facts.host) return skip(id, NO_HOST);
  if (!facts.sealed) return skip(id, "no sealed block in groundnote.json (or groundnote.json unreadable)");
  if (facts.scopes === null) return skip(id, "the service did not answer (see ops-socket)");
  return facts.scopes;
}

const REFUSED_REMEDY = "see the service log (`scope-locked`: the scope cannot be served until restart), or run the CLI of the service's version";

/** A scope without a report is never counted as clean by any of the three findings. */
function refusedLines(scopes: readonly VerificationFetch[]): string[] {
  return scopes.flatMap((item) => (item.ok ? [] : [`${item.scope}: the service gave no verification report (${shownCode(item.code)})`]));
}

/** A `standard` blob without a `full` attestation with `ok`: warn from 24 h, fail from 7 days after its version was stored. */
export function checkSealedUnverified(facts: VerificationFacts): Finding {
  const id = "sealed-unverified";
  const scopes = scopesOr(facts, id);
  if (!Array.isArray(scopes)) return scopes;
  const refused = refusedLines(scopes);
  const blobs = scopes.flatMap((item) => (item.ok ? item.answer.unverified : []));
  const age = (since: string): number => facts.now.getTime() - Date.parse(since);
  const overdue = blobs.filter((blob) => age(blob.since) >= FAIL_AFTER_MS).map((blob) => blob.ref);
  const late = blobs.filter((blob) => age(blob.since) >= WARN_AFTER_MS && age(blob.since) < FAIL_AFTER_MS).map((blob) => blob.ref);
  const remedy =
    "the always-on holder fully verifies every new standard blob within minutes: check that `groundnote keyholder run` runs on its machine and reaches the channel (`groundnote keyholder list` shows its last contact); nothing outside Groundnote is scrubbed before a full attestation";
  const lines = [
    ...(overdue.length === 0 ? [] : [`${String(overdue.length)} standard blobs without a full attestation for 7 days or more: ${listed(overdue)}`]),
    ...(late.length === 0 ? [] : [`${String(late.length)} standard blobs without a full attestation for 24 hours or more: ${listed(late)}`]),
    ...refused,
  ];
  if (overdue.length > 0) return fail(id, lines.join("; "), remedy);
  if (lines.length > 0) return warn(id, lines.join("; "), refused.length > 0 && late.length === 0 ? REFUSED_REMEDY : remedy);
  return ok(id, `${String(blobs.length)} standard blobs wait for their first full verification, none for 24 hours`);
}

/** Any attestation without `ok`: the holder could not open the blob, or its envelope differs from what the host stores (16.6). */
export function checkSealedVerifyFailed(facts: VerificationFacts): Finding {
  const id = "sealed-verify-failed";
  const scopes = scopesOr(facts, id);
  if (!Array.isArray(scopes)) return scopes;
  const failed = scopes.flatMap((item) => (item.ok ? item.answer.failed : []));
  const refused = refusedLines(scopes);
  if (failed.length === 0) return refused.length === 0 ? ok(id, "no attestation reports a failed verification") : warn(id, refused.join("; "), REFUSED_REMEDY);
  const named = failed.map((row) => `${row.ref} (${row.verify_kind}, holder ${row.holder}, ${row.checked_at})`);
  return fail(
    id,
    [`${String(failed.length)} attestations report a failed verification: ${listed(named)}`, ...refused].join("; "),
    "treat it as an alarm: the blob cannot be opened by that holder or its envelope differs from what the host stores; read the holder's events, scrub no original of it, and seal the value again from its source",
  );
}

/** A blob that one holder opened fully and another could not (P7); in PR 4 only the always-on holder verifies. */
export function checkSealedPartlyReadable(facts: VerificationFacts): Finding {
  const id = "sealed-blob-partly-readable";
  const scopes = scopesOr(facts, id);
  if (!Array.isArray(scopes)) return scopes;
  const partly = scopes.flatMap((item) => (item.ok ? item.answer.partly_readable : []));
  const refused = refusedLines(scopes);
  if (partly.length === 0) return refused.length === 0 ? ok(id, "no blob is readable by some holders only") : warn(id, refused.join("; "), REFUSED_REMEDY);
  const named = partly.map((blob) => `${blob.ref} (readable: ${blob.readable.join(", ")}; not: ${blob.unreadable.join(", ")})`);
  return fail(
    id,
    [`${String(partly.length)} blobs are readable by some holders only: ${listed(named)}`, ...refused].join("; "),
    "the holders that cannot open it would not release it: seal the value again from its source so that every holder of the chain can open it, and read the events of the holders that failed",
  );
}

/**
 * A client's version with a day but no signed `SealedDates` (16.14 4e-1b): sealed before 4e-1b, or a row the host lost.
 * Versions the host sealed carry their days as the host's word until PR 6; they are counted, never a finding.
 */
export function checkSealedDatesUnbound(facts: VerificationFacts): Finding {
  const id = "sealed-dates-unbound";
  const scopes = scopesOr(facts, id);
  if (!Array.isArray(scopes)) return scopes;
  const unbound = scopes.flatMap((item) => (item.ok ? item.answer.dates_unbound.map((version) => version.ref) : []));
  const stated = scopes.reduce((sum, item) => sum + (item.ok ? item.answer.dates_stated : 0), 0);
  const refused = refusedLines(scopes);
  const statedLine = `${String(stated)} dated versions the host sealed state their days unsigned until PR 6`;
  if (unbound.length === 0) return refused.length === 0 ? ok(id, `every dated version of sealed create carries signed days; ${statedLine}`) : warn(id, refused.join("; "), REFUSED_REMEDY);
  return warn(
    id,
    [`${String(unbound.length)} versions of sealed create carry a day without a signature: ${listed(unbound)}`, ...refused].join("; "),
    "their days are the host's word: seal the value again with groundnote sealed create --valid-until/--document-date --key, which signs the days",
  );
}

export function checkSealedVerification(facts: VerificationFacts): Finding[] {
  return [checkSealedUnverified(facts), checkSealedVerifyFailed(facts), checkSealedPartlyReadable(facts), checkSealedDatesUnbound(facts)];
}
