/**
 * SQLite's `length()` stops at a NUL, so a CHECK sees another text than the schema did and fails. On
 * a path whose answer depends on stored data, that failure tells a right guess from a wrong one (D133).
 */
export function holdsNul(value: unknown): boolean {
  if (typeof value === "string") return value.includes("\0");
  if (typeof value !== "object" || value === null) return false;
  return Object.values(value).some(holdsNul);
}
