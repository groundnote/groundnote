import { randomBytes } from "node:crypto";

/** The stamp without the scope prefix, with the seconds-only form of an export a person placed there. */
const STAMP = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(?:\.\d{3})?Z(?:-[0-9a-f]{8})?\.tar\.gz(?:\.age)?(?:\.sha256)?$/;

/**
 * `<scope>-export-20261105T023000.123Z-1a2b3c4d.tar.gz.age`: sortable, no characters a file system or shell treats
 * specially, and distinct for two probes in the same millisecond (the archive is never overwritten, 11.2).
 */
export function archiveFileName(scope: string, at: Date): string {
  return `${scope}-export-${at.toISOString().replaceAll("-", "").replaceAll(":", "")}-${randomBytes(4).toString("hex")}.tar.gz.age`;
}

/**
 * Whether `name` is an archive of `scope` or its `.sha256`, whatever its stamp says. The ending counts: a scope may be
 * named `<scope>-export-x`, so the prefix alone would also match its live `.sqlite` file through a swapped folder.
 */
export function isArchiveName(name: string, scope: string): boolean {
  return name.startsWith(`${scope}-export-`) && /\.tar\.gz(?:\.age)?(?:\.sha256)?$/.test(name);
}

/**
 * Carries the prefix of `scope` without an archive ending: a renamed copy (`.tar.gz.bak`, `.tar`) may hold what a redaction
 * removed, and may as well be a live file through a swapped folder. So it is never deleted, and it keeps a purge open.
 */
export function isArchiveStray(name: string, scope: string): boolean {
  return name.startsWith(`${scope}-export-`) && !isArchiveName(name, scope);
}

/** The second an archive of `scope` was written, or its `.sha256`; `null` when the name is not one (docs/redaction.md 4.4). */
export function archiveSecond(name: string, scope: string): number | null {
  const prefix = `${scope}-export-`;
  if (!name.startsWith(prefix)) return null;
  const match = STAMP.exec(name.slice(prefix.length));
  if (match === null) return null;
  const [, year, month, day, hour, minute, second] = match;
  const at = Date.parse(`${year ?? ""}-${month ?? ""}-${day ?? ""}T${hour ?? ""}:${minute ?? ""}:${second ?? ""}Z`);
  return Number.isNaN(at) ? null : at / 1000;
}
