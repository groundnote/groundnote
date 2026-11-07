import { describe, expect, it } from "vitest";
import { ageDays, dayInZone, daysBetween, formatOffset, isCalendarDay, todayIn } from "../../src/domain/time.js";

const ZONE = "Europe/Berlin";

describe("time in the instance zone", () => {
  it("checks calendar days", () => {
    expect(isCalendarDay("2026-02-28")).toBe(true);
    expect(isCalendarDay("2026-02-29")).toBe(false);
    expect(isCalendarDay("2028-02-29")).toBe(true);
    expect(isCalendarDay("2026-2-28")).toBe(false);
  });

  it("takes the day in the zone, across both DST offsets", () => {
    expect(dayInZone(new Date("2026-01-15T23:30:00Z"), ZONE)).toBe("2026-01-16");
    expect(dayInZone(new Date("2026-01-15T22:59:00Z"), ZONE)).toBe("2026-01-15");
    expect(dayInZone(new Date("2026-07-15T22:30:00Z"), ZONE)).toBe("2026-07-16");
    expect(dayInZone(new Date("2026-07-15T21:59:00Z"), ZONE)).toBe("2026-07-15");
    expect(todayIn("UTC", new Date("2026-07-15T22:30:00Z"))).toBe("2026-07-15");
    expect(() => dayInZone(new Date("nope"), ZONE)).toThrow(RangeError);
  });

  it("counts calendar days, not 24-hour periods, over a DST switch", () => {
    expect(daysBetween("2026-03-28", "2026-03-30")).toBe(2);
    expect(daysBetween("2026-03-30", "2026-03-28")).toBe(-2);
    expect(ageDays("2026-03-28T23:30:00Z", new Date("2026-03-29T21:30:00Z"), ZONE)).toBe(0);
    expect(ageDays("2026-03-30T08:00:00Z", new Date("2026-11-05T12:00:00Z"), ZONE)).toBe(220);
  });

  it("formats recording offsets", () => {
    expect(formatOffset(0)).toBe("0:00");
    expect(formatOffset(125)).toBe("2:05");
    expect(formatOffset(3725)).toBe("1:02:05");
    expect(() => formatOffset(-1)).toThrow(RangeError);
  });
});
