import { describe, expect, it } from "vitest";
import type { SourceVersion } from "../../../src/domain/source-read.js";
import { SEGMENT_MAX_CHARS, segmentsOf, WINDOW_OVERLAP, WINDOW_OVERLAP_MAX_CHARS, windowsOf } from "../../../src/extraction/segments.js";

const base: SourceVersion = {
  id: "mail:<m1@example.org>",
  kind: "mail",
  version: 1,
  title: "Preisliste",
  occurred_at: "2026-03-12T09:00:00Z",
  sender: "carla@example.org",
  thread: "mail:<m1@example.org>",
  link: null,
  excerpt: "Hallo Anna,\n\nanbei die Preisliste.\n\n\nViele Grüße\nCarla",
  fulltext_sha256: "a".repeat(64),
  fetched_at: "2026-03-12T10:00:00Z",
  changes: null,
  segments: [],
  attachments: [],
  participants: [],
};

describe("segmentsOf", () => {
  it("cuts a mail into paragraphs spoken by the sender, untimed", () => {
    expect(segmentsOf(base)).toEqual([
      { n: 1, speaker: "carla@example.org", start_s: 0, timed: false, text: "Hallo Anna," },
      { n: 2, speaker: "carla@example.org", start_s: 0, timed: false, text: "anbei die Preisliste." },
      { n: 3, speaker: "carla@example.org", start_s: 0, timed: false, text: "Viele Grüße\nCarla" },
    ]);
  });

  it("keeps meeting segments with their times and splits one over the pack limit at a space", () => {
    const long = `${"wort ".repeat(SEGMENT_MAX_CHARS / 5)}ende`;
    const meeting = { ...base, kind: "jamie" as const, excerpt: null, segments: [{ n: 1, start_s: 30, speaker: "Anna", text: long }] };
    const out = segmentsOf(meeting);
    expect(out).toHaveLength(2);
    expect(out.every((s) => s.text.length <= SEGMENT_MAX_CHARS && s.timed && s.start_s === 30)).toBe(true);
    expect(out.map((s) => s.n)).toEqual([1, 2]);
  });

  it("gives nothing for a source without text", () => {
    expect(segmentsOf({ ...base, excerpt: null })).toEqual([]);
  });
});

describe("windowsOf", () => {
  const segments = Array.from({ length: 10 }, (_, i) => ({ n: i + 1, speaker: null, start_s: i, timed: true, text: "x".repeat(100) }));

  it("is one window for a short source", () => {
    expect(windowsOf(segments)).toEqual([{ index: 1, count: 1, first: 1, last: 10 }]);
  });

  it("overlaps windows by WINDOW_OVERLAP segments and covers every segment", () => {
    const windows = windowsOf(segments, 400);
    expect(windows[0]).toEqual({ index: 1, count: windows.length, first: 1, last: 4 });
    expect(windows[1]?.first).toBe(5 - WINDOW_OVERLAP);
    expect(windows.at(-1)?.last).toBe(10);
  });

  it("repeats at most WINDOW_OVERLAP_MAX_CHARS, so a long segment is not read twice (D436)", () => {
    const mid = Array.from({ length: 8 }, (_, i) => ({ n: i + 1, speaker: null, start_s: i, timed: true, text: "z".repeat(1500) }));
    expect(windowsOf(mid, 6000).map((w) => [w.first, w.last])).toEqual([
      [1, 4],
      [4, 7],
      [7, 8],
    ]);
    const long = Array.from({ length: 4 }, (_, i) => ({ n: i + 1, speaker: null, start_s: i, timed: true, text: "z".repeat(WINDOW_OVERLAP_MAX_CHARS + 1) }));
    expect(windowsOf(long, 2 * (WINDOW_OVERLAP_MAX_CHARS + 1)).map((w) => [w.first, w.last])).toEqual([
      [1, 2],
      [3, 4],
    ]);
  });

  it("still advances when one segment is longer than a window", () => {
    const big = [{ n: 1, speaker: null, start_s: 0, timed: true, text: "y".repeat(900) }, ...segments.slice(1)];
    expect(windowsOf(big, 400).map((w) => w.first)).toContain(2);
  });
});
