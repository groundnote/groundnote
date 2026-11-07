/** Calendar days in the instance zone (section 7.5, 8). Instants are UTC, days are `YYYY-MM-DD`. */

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const MS_PER_DAY = 86_400_000;

export function isCalendarDay(value: string): boolean {
  if (!DAY.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

const dayFormats = new Map<string, Intl.DateTimeFormat>();

/** Building a formatter costs milliseconds, and a write asks for the day several times. */
function dayFormat(zone: string): Intl.DateTimeFormat {
  const known = dayFormats.get(zone);
  if (known !== undefined) return known;
  const format = new Intl.DateTimeFormat("en-CA", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit" });
  dayFormats.set(zone, format);
  return format;
}

/** The calendar day of an instant in an IANA zone. */
export function dayInZone(instant: Date, zone: string): string {
  if (Number.isNaN(instant.getTime())) throw new RangeError("invalid instant");
  const parts = dayFormat(zone).formatToParts(instant);
  const part = (type: Intl.DateTimeFormatPartTypes): string => {
    const value = parts.find((p) => p.type === type)?.value;
    if (value === undefined) throw new RangeError(`no ${type} for ${instant.toISOString()}`);
    return value;
  };
  return `${part("year")}-${part("month")}-${part("day")}`;
}

/** Today in the zone, from the injected clock. */
export function todayIn(zone: string, now: Date): string {
  return dayInZone(now, zone);
}

/** Whole calendar days from `from` to `to` (negative if `to` is earlier). */
export function daysBetween(from: string, to: string): number {
  if (!isCalendarDay(from) || !isCalendarDay(to)) throw new RangeError(`invalid day: ${from} / ${to}`);
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / MS_PER_DAY);
}

/** Calendar days in the zone between an ISO instant and now. */
export function ageDays(instant: string, now: Date, zone: string): number {
  return daysBetween(dayInZone(new Date(instant), zone), todayIn(zone, now));
}

/** Offset in a recording as `m:ss`, or `h:mm:ss` from one hour on. */
export function formatOffset(seconds: number): string {
  if (!Number.isInteger(seconds) || seconds < 0) throw new RangeError(`invalid offset: ${String(seconds)}`);
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = String(seconds % 60).padStart(2, "0");
  return h > 0 ? `${String(h)}:${String(m).padStart(2, "0")}:${s}` : `${String(m)}:${s}`;
}

const MS_PER_HOUR = 3_600_000;

/**
 * The first instant (UTC) of a calendar day in an IANA zone, by bisection over the 30 hours in
 * which it lies for every zone (offsets are within −12 h … +14 h). Daylight saving days have 23
 * or 25 hours; the bound is found either way.
 */
export function startOfDayInZone(day: string, zone: string): Date {
  if (!isCalendarDay(day)) throw new RangeError(`invalid day: ${day}`);
  let before = Date.parse(`${day}T00:00:00Z`) - 15 * MS_PER_HOUR;
  let atOrAfter = before + 30 * MS_PER_HOUR;
  while (atOrAfter - before > 1) {
    const mid = Math.floor((before + atOrAfter) / 2);
    if (dayInZone(new Date(mid), zone) < day) before = mid;
    else atOrAfter = mid;
  }
  return new Date(atOrAfter);
}

/** `[start, end)` of a calendar day in a zone, as UTC instants. */
export function dayBoundsInZone(day: string, zone: string): { start: Date; end: Date } {
  const next = new Date(Date.parse(`${day}T00:00:00Z`) + MS_PER_DAY).toISOString().slice(0, 10);
  return { start: startOfDayInZone(day, zone), end: startOfDayInZone(next, zone) };
}
