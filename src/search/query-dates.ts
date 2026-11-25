import { dayInZone, isCalendarDay } from "../domain/time.js";

/**
 * Section 7.4 "date of the query": a day or month the query names (German or English), as calendar days `[from, to)`.
 * A statement whose source is dated inside such a window ranks higher: "the balance on 16 October" asks for the mail of
 * that day, not for the like ones of the other days, which the words alone cannot tell apart.
 */
export interface DayWindow {
  from: string;
  to: string;
}

/** Multiplies the fused value of a candidate whose source date lies in a window the query names. */
export const QUERY_DATE_FACTOR = 1.25;

const MONTHS: Readonly<Record<string, number>> = {
  januar: 1, january: 1, jan: 1,
  februar: 2, february: 2, feb: 2,
  märz: 3, maerz: 3, march: 3, mär: 3, mar: 3,
  april: 4, apr: 4,
  mai: 5, may: 5,
  juni: 6, june: 6, jun: 6,
  juli: 7, july: 7, jul: 7,
  august: 8, aug: 8,
  september: 9, sept: 9, sep: 9,
  oktober: 10, october: 10, okt: 10, oct: 10,
  november: 11, nov: 11,
  dezember: 12, december: 12, dez: 12, dec: 12,
};
const NAMES = Object.keys(MONTHS)
  .sort((a, b) => b.length - a.length)
  .join("|");
const DAY_MONTH = new RegExp(`(?<![\\p{L}\\p{N}])(\\d{1,2})\\.?\\s+(${NAMES})\\.?(?:\\s+(\\d{4}))?(?![\\p{L}\\p{N}])`, "gu");
const MONTH_DAY = new RegExp(`(?<![\\p{L}\\p{N}])(${NAMES})\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?,?(?:\\s+(\\d{4}))?(?![\\p{L}\\p{N}])`, "gu");
const NUMERIC = /(?<![\p{L}\p{N}.])(\d{1,2})\.(\d{1,2})\.(\d{4}|\d{2})?(?![\p{L}\p{N}])/gu;
const ISO = /(?<![\p{L}\p{N}])(\d{4})-(\d{2})-(\d{2})(?![\p{L}\p{N}])/gu;
/** A month alone needs its full name: `mai`, `jun`, `jul` are words of their own too short to trust as abbreviations. */
const MONTH_ALONE = new RegExp(`(?<![\\p{L}\\p{N}])(${NAMES})(?:\\s+(\\d{4}))?(?![\\p{L}\\p{N}])`, "gu");

const pad = (n: number): string => String(n).padStart(2, "0");
const iso = (y: number, m: number, d: number): string => `${String(y)}-${pad(m)}-${pad(d)}`;

function nextDay(day: string): string {
  return new Date(Date.parse(`${day}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
}

/** Without a year: the latest such day not after `today`. */
function dayWindow(d: number, m: number, year: number | null, today: string): DayWindow | null {
  const thisYear = Number(today.slice(0, 4));
  const y = year ?? (iso(thisYear, m, d) <= today ? thisYear : thisYear - 1);
  const day = iso(y, m, d);
  return isCalendarDay(day) ? { from: day, to: nextDay(day) } : null;
}

function monthWindow(m: number, year: number | null, today: string): DayWindow {
  const thisYear = Number(today.slice(0, 4));
  const y = year ?? (iso(thisYear, m, 1) <= today ? thisYear : thisYear - 1);
  return { from: iso(y, m, 1), to: m === 12 ? iso(y + 1, 1, 1) : iso(y, m + 1, 1) };
}

const yearOf = (text: string | undefined): number | null => {
  if (text === undefined || text === "") return null;
  return text.length === 2 ? 2000 + Number(text) : Number(text);
};

/**
 * The windows a query names, `today` being the target day of the search (`as_of` or today in the zone). Days win over
 * months: a query that names a day is not widened by a month it names too.
 */
export function queryWindows(text: string | undefined, today: string): DayWindow[] {
  if (text === undefined) return [];
  const t = text.toLowerCase();
  const days: DayWindow[] = [];
  const add = (w: DayWindow | null): void => {
    if (w !== null) days.push(w);
  };
  for (const m of t.matchAll(DAY_MONTH)) add(dayWindow(Number(m[1]), MONTHS[m[2] ?? ""] ?? 0, yearOf(m[3]), today));
  for (const m of t.matchAll(MONTH_DAY)) add(dayWindow(Number(m[2]), MONTHS[m[1] ?? ""] ?? 0, yearOf(m[3]), today));
  for (const m of t.matchAll(NUMERIC)) {
    const month = Number(m[2]);
    if (month >= 1 && month <= 12) add(dayWindow(Number(m[1]), month, yearOf(m[3]), today));
  }
  for (const m of t.matchAll(ISO)) add(dayWindow(Number(m[3]), Number(m[2]), Number(m[1]), today));
  if (days.length > 0) return days;
  const months: DayWindow[] = [];
  for (const m of t.matchAll(MONTH_ALONE)) {
    const name = m[1] ?? "";
    if (name.length < 4) continue;
    months.push(monthWindow(MONTHS[name] ?? 0, yearOf(m[2]), today));
  }
  return months;
}

/** The weight of a candidate: {@link QUERY_DATE_FACTOR} when its source date (`said_at`) falls in a window, else 1. */
export function dateWeight(saidAt: string, zone: string, windows: readonly DayWindow[]): number {
  if (windows.length === 0) return 1;
  const day = dayInZone(new Date(saidAt), zone);
  return windows.some((w) => day >= w.from && day < w.to) ? QUERY_DATE_FACTOR : 1;
}
