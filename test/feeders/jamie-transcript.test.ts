import fc from "fast-check";
import { NO_SOURCE_LIMITS } from "../../src/domain/source-schemas.js";
import { describe, expect, it } from "vitest";
import { normalizeQuote } from "../../src/domain/quote-check.js";
import { buildJamieRequest, isFinished, isTranscriptBlank, JamieMeeting, linkOf, MAX_SEGMENT_CHARS, parseTranscript, splitLongBlock } from "../../src/feeders/jamie-transcript.js";
import { meetingAnswer, recording } from "../support/feeders.js";

const block = (name: string, stamp: string, text: string): string => `${name}\n\n###### ${stamp}\n\n${text}`;

function meeting(changes: Record<string, unknown> = {}): JamieMeeting {
  return JamieMeeting.parse((JSON.parse(meetingAnswer(changes)) as { result: { data: { json: unknown } } }).result.data.json);
}

const stamp = (s: number): string => {
  const [hh, mm, ss] = [Math.floor(s / 3600), Math.floor(s / 60) % 60, s % 60].map((n) => String(n).padStart(2, "0"));
  return s >= 3600 ? `${hh ?? ""}:${mm ?? ""}:${ss ?? ""}` : `${mm ?? ""}:${ss ?? ""}`;
};

const withHours = (s: number): string => `${String(Math.floor(s / 3600)).padStart(2, "0")}:${stamp(s % 3600).slice(-5)}`;

describe("parseTranscript", () => {
  it("reads mm:ss, hh:mm:ss and the mixed form", () => {
    const text = [block("A", "00:05 - 00:40", "eins"), block("B", "59:50 - 1:00:10", "zwei"), block("A", "01:00:11 - 01:00:40", "drei")].join("\n\n");
    expect(parseTranscript(text)).toEqual({
      ok: true,
      segments: [
        { start_s: 5, speaker: "A", text: "eins" },
        { start_s: 3590, speaker: "B", text: "zwei" },
        { start_s: 3611, speaker: "A", text: "drei" },
      ],
    });
  });

  it("keeps a label with a company as it is", () => {
    const parsed = parseTranscript(block("Bert Muster - Firma Muster", "00:01 - 00:02", "Text"));
    expect(parsed).toEqual({ ok: true, segments: [{ start_s: 1, speaker: "Bert Muster - Firma Muster", text: "Text" }] });
  });

  it("turns CRLF into LF", () => {
    expect(parseTranscript(block("A", "00:01 - 00:02", "Text").replaceAll("\n", "\r\n")).ok).toBe(true);
  });

  it("keeps blank lines inside a text", () => {
    expect(parseTranscript(`${block("A", "00:01 - 00:02", "eins\n\nzwei")}\n\n${block("B", "00:03 - 00:04", "drei")}`)).toMatchObject({ ok: true, segments: [{ text: "eins\n\nzwei" }, { text: "drei" }] });
  });

  it.each([
    ["text before the first block", `Vorab\n\n${block("A", "00:01 - 00:02", "x")}`, "transcript-block"],
    ["the docs' format, without time lines", "**Sarah**\nHi", "transcript-block"],
    ["no blank line after the name", "A\n###### 00:01 - 00:02\n\nx", "transcript-block"],
    ["no blank line after the time", "A\n\n###### 00:01 - 00:02\nx", "transcript-block"],
    ["no name line", "\n\n###### 00:01 - 00:02\n\nx\n\n\n\n###### 00:03 - 00:04\n\ny", "transcript-block"],
    ["minutes out of range", block("A", "00:60 - 01:00", "x"), "transcript-time"],
    ["seconds of the end out of range", block("A", "00:10 - 00:99", "x"), "transcript-time"],
    ["a start before the previous one", `${block("A", "00:10 - 00:20", "x")}\n\n${block("B", "00:05 - 00:06", "y")}`, "transcript-order"],
    ["a name over 200", block("n".repeat(201), "00:01 - 00:02", "x"), "transcript-speaker"],
    ["a last block without text", "A\n\n###### 00:01 - 00:02", "transcript-empty-block"],
    ["an inner block without text", `A\n\n###### 00:01 - 00:02\n\n${block("B", "00:03 - 00:04", "y")}`, "transcript-empty-block"],
  ])("fails on %s, with a code only", (_name, text, code) => {
    expect(parseTranscript(text)).toEqual({ ok: false, code });
  });

  it("one bad block in 2000 gives nothing", () => {
    const blocks = Array.from({ length: 2000 }, (_, i) => block(`S${String(i % 3)}`, `${stamp(i)} - ${stamp(i + 1)}`, `Satz ${String(i)}`));
    expect(parseTranscript(blocks.join("\n\n"))).toMatchObject({ ok: true, segments: { length: 2000 } });
    blocks[1234] = block("S0", "00:61 - 00:62", "kaputt");
    expect(parseTranscript(blocks.join("\n\n"))).toEqual({ ok: false, code: "transcript-time" });
  });

  it("round trip: what is rendered parses back to the same segments", () => {
    const word = fc.string({ minLength: 1, maxLength: 12, unit: fc.constantFrom("a", "ä", "Z", "9", "-", ".", "𝒳") });
    const text = fc.array(word, { minLength: 1, maxLength: 8 }).chain((words) => fc.constantFrom(" ", "\n", "\n\n").map((gap) => words.join(gap)));
    const name = fc.array(word, { minLength: 1, maxLength: 3 }).map((words) => words.join(" "));
    const input = fc.array(fc.record({ gap: fc.nat(4000), speaker: name, text, hours: fc.boolean() }), { minLength: 1, maxLength: 12 });
    fc.assert(
      fc.property(input, (blocks) => {
        let start = 0;
        const expected = blocks.map((b) => {
          start += b.gap;
          return { start_s: start, speaker: b.speaker, text: b.text };
        });
        const rendered = expected.map((s, i) => block(s.speaker, `${blocks[i]?.hours === true ? withHours(s.start_s) : stamp(s.start_s)} - ${stamp(s.start_s + 1)}`, s.text));
        expect(parseTranscript(rendered.join("\n\n"))).toEqual({ ok: true, segments: expected });
      }),
    );
  });

  it("splits a long block with the same start and speaker", () => {
    const words = Array.from({ length: 4000 }, (_, i) => `wort${String(i)}`).join(" ");
    const parsed = parseTranscript(block("A", "00:07 - 00:08", words));
    if (!parsed.ok) throw new Error(parsed.code);
    expect(parsed.segments.length).toBeGreaterThan(1);
    for (const segment of parsed.segments) {
      expect(segment.start_s).toBe(7);
      expect(segment.speaker).toBe("A");
      expect(segment.text.length).toBeLessThanOrEqual(MAX_SEGMENT_CHARS);
    }
    expect(parsed.segments.map((s) => s.text).join(" ")).toBe(words);
  });
});

describe("splitLongBlock", () => {
  it("keeps a block at the limit whole", () => {
    expect(splitLongBlock("a b", 3)).toEqual(["a b"]);
  });

  it("cuts one word at the limit, and no character is lost", () => {
    expect(splitLongBlock("abcdefg", 3)).toEqual(["abc", "def", "g"]);
    expect(splitLongBlock("ab𝒳de", 3)).toEqual(["ab", "𝒳d", "e"]);
  });

  it("a run of whitespace over the limit leaves no empty part", () => {
    expect(splitLongBlock(`ab${" ".repeat(10)}cd`, 4)).toEqual(["ab", "cd"]);
  });

  it("a word over the limit costs neither the transcript nor a character", () => {
    const word = "w".repeat(MAX_SEGMENT_CHARS + 1);
    const parsed = parseTranscript(block("A", "00:01 - 00:02", word));
    if (!parsed.ok) throw new Error(parsed.code);
    expect(parsed.segments.map((s) => s.text).join("")).toBe(word);
    expect(parsed.segments.every((s) => s.text.length <= MAX_SEGMENT_CHARS && s.start_s === 1 && s.speaker === "A")).toBe(true);
  });

  it("property: the normalized join is unchanged, every part within the limit", () => {
    const gap = fc.constantFrom(" ", "  ", "\n", "\t", " ", "\n\n");
    const word = fc.string({ minLength: 1, maxLength: 9, unit: fc.constantFrom("a", "ß", "𝒳", ".", "ä") });
    const text = fc.array(fc.tuple(word, gap), { minLength: 1, maxLength: 60 }).map((pairs) => pairs.map(([w, g]) => `${w}${g}`).join("").trim());
    fc.assert(
      fc.property(text, fc.integer({ min: 20, max: 60 }), (input, limit) => {
        const parts = splitLongBlock(input, limit);
        for (const part of parts) {
          expect(part.length).toBeLessThanOrEqual(limit);
          expect(part).not.toBe("");
        }
        expect(normalizeQuote(parts.join(" "))).toBe(normalizeQuote(input));
      }),
    );
  });
});

describe("buildJamieRequest", () => {
  const target = { scope: "acme", linkTemplate: undefined, limits: NO_SOURCE_LIMITS };

  it("builds the request of §9.4 from the recording", () => {
    const built = buildJamieRequest(meeting(), target);
    if (!built.ok) throw new Error(built.code);
    expect(built.request.source).toEqual({
      kind: "jamie",
      id: "jamie:7000000000000000001",
      title: "Abstimmung Schwarze Haken",
      occurred_at: "2026-11-05T09:00:00.000Z",
      sender: "anna.beispiel@example.org",
      link: null,
    });
    expect(built.request.participants).toEqual([
      { name: "Anna Beispiel", address: "anna.beispiel@example.org" },
      { name: "Bert Muster - Firma Muster", address: "bert.muster@example.com" },
    ]);
    expect(built.request.segments?.map((s) => s.speaker)).toEqual(["Anna Beispiel", "Bert Muster - Firma Muster"]);
  });

  it("gives occurred_at in UTC for an offset", () => {
    const built = buildJamieRequest(meeting({ startTime: "2026-11-05T10:00:00+01:00" }), target);
    expect(built).toMatchObject({ ok: true, request: { source: { occurred_at: "2026-11-05T09:00:00.000Z" } } });
  });

  it("takes generatedTitle without a title, and has no title without both", () => {
    expect(buildJamieRequest(meeting({ title: "  " }), target)).toMatchObject({ ok: true, request: { source: { title: "Lieferzeiten der schwarzen Haken" } } });
    expect(buildJamieRequest(meeting({ title: "", generatedTitle: null }), target)).toEqual({ ok: false, code: "meeting-no-title" });
  });

  it("cuts a title to 500 without half a surrogate pair", () => {
    const built = buildJamieRequest(meeting({ title: `${"x".repeat(499)}𝒳y` }), target);
    expect(built).toMatchObject({ ok: true, request: { source: { title: "x".repeat(499) } } });
  });

  it("a participant address that does not pass stays null, and an invitee who did not speak stays out", () => {
    const built = buildJamieRequest(meeting({ participants: [{ id: "1", name: "Ohne", email: "kein-adresse" }, { id: "2", name: "Leer", email: null }], event: { attendees: [{ name: "Eingeladen", email: "x@example.org" }] } }), target);
    expect(built).toMatchObject({ ok: true, request: { participants: [{ name: "Leer", address: null }, { name: "Ohne", address: null }] } });
  });

  it.each<[string, unknown]>([
    ["no calendar entry", { id: null, attendees: [] }],
    ["another address invited", { attendees: [{ name: "Anna Beispiel", email: "anna.anders@example.org" }] }],
    ["an invitee without an address", { attendees: [{ name: "Anna Beispiel", email: null }] }],
    ["invitees who declined", { attendees: [{ email: "anna.beispiel@example.org", responseStatus: "declined" }, { email: "bert.muster@example.com", responseStatus: "declined" }] }],
    ["an event without attendees", {}],
    ["no event at all", null],
  ])("a speaker's address counts only from the invitation (feeders.md §9.4): %s", (_name, event) => {
    const built = buildJamieRequest(meeting({ event }), target);
    if (!built.ok) throw new Error(built.code);
    expect(built.request.participants).toEqual([
      { name: "Anna Beispiel", address: null },
      { name: "Bert Muster - Firma Muster", address: null },
    ]);
  });

  it("a meeting body without an event key parses and gives no address", () => {
    const body = JSON.parse(JSON.stringify({ ...meeting(), event: undefined })) as unknown;
    expect(body).not.toHaveProperty("event");
    const built = buildJamieRequest(JamieMeeting.parse(body), target);
    if (!built.ok) throw new Error(built.code);
    expect(built.request.participants?.every((p) => p.address === null)).toBe(true);
  });

  it("the invitation is matched by the exact address, only A to Z lowered on both sides", () => {
    const fold = buildJamieRequest(meeting({ participants: [{ name: "Kim", email: "kim@example.org" }], event: { attendees: [{ email: "\u212Aim@example.org" }] } }), target);
    expect(fold).toMatchObject({ ok: true, request: { participants: [{ name: "Kim", address: null }] } });
    const upper = buildJamieRequest(meeting({ participants: [{ name: "Kim", email: "kim@example.org" }], event: { attendees: [{ email: "KIM@EXAMPLE.ORG" }] } }), target);
    expect(upper).toMatchObject({ ok: true, request: { participants: [{ name: "Kim", address: "kim@example.org" }] } });
  });

  it("a link only from the feeder's template, the id encoded; else null", () => {
    expect(linkOf("a b/c", "https://jamie.example.org/m/{id}")).toBe("https://jamie.example.org/m/a%20b%2Fc");
    expect(linkOf("x", undefined)).toBeNull();
    const built = buildJamieRequest(meeting(), { scope: "acme", linkTemplate: "https://jamie.example.org/m/{id}", limits: NO_SOURCE_LIMITS });
    expect(built).toMatchObject({ ok: true, request: { source: { link: "https://jamie.example.org/m/7000000000000000001" } } });
  });

  it("passes on the transcript code, and refuses what SourceRequest refuses", () => {
    expect(buildJamieRequest(meeting({ transcript: "kaputt" }), target)).toEqual({ ok: false, code: "transcript-block" });
    expect(buildJamieRequest(meeting({ id: "not/allowed" }), target)).toEqual({ ok: false, code: "source-invalid" });
  });

  it("tells finished and blank apart", () => {
    expect(isFinished(meeting())).toBe(true);
    expect(isFinished(meeting({ summary: null }))).toBe(false);
    expect(isFinished(meeting({ summary: { markdown: " \n" } }))).toBe(false);
    expect(isTranscriptBlank(meeting({ transcript: null }))).toBe(true);
    expect(isTranscriptBlank(meeting({ transcript: " \n" }))).toBe(true);
    expect(isTranscriptBlank(meeting())).toBe(false);
  });

  it("drops every field of the answer it does not need", () => {
    expect(JSON.stringify(meeting())).not.toContain("html");
    expect(recording("jamie-meeting.json")).toContain("html");
  });
});

describe("buildJamieRequest: one bad participant", () => {
  const built = (participants: unknown[]): { participants: unknown; dropped: number } => {
    const attendees = ["anna@example.org", "kim@example.org"].map((email) => ({ email }));
    const result = buildJamieRequest(meeting({ participants, event: { attendees } }), { scope: "acme", linkTemplate: undefined, limits: NO_SOURCE_LIMITS });
    if (!result.ok) throw new Error(result.code);
    return { participants: result.request.participants, dropped: result.dropped };
  };

  it("one without a name or over 200 characters is left out alone, and counted", () => {
    expect(built([{ name: "Anna", email: "anna@example.org" }, { email: "ohne@example.org" }, { name: null, email: "null@example.org" }, { name: "", email: "leer@example.org" }, { name: "n".repeat(201), email: "lang@example.org" }])).toEqual({
      participants: [{ name: "Anna", address: "anna@example.org" }],
      dropped: 4,
    });
  });

  it("a name that fits after its control characters became spaces stays", () => {
    expect(built([{ name: "An\u0007na", email: null }]).dropped).toBe(0);
  });

  it("KELVIN SIGN is not folded onto a listed address: only A to Z are lowered", () => {
    expect(built([{ name: "Kim", email: "\u212Aim@example.org" }]).participants).toEqual([{ name: "Kim", address: null }]);
    expect(built([{ name: "Kim", email: "KIM@Example.org" }]).participants).toEqual([{ name: "Kim", address: "kim@example.org" }]);
  });
});
