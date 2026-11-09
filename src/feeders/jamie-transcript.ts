import { z } from "zod";
import { asciiLowerCase, checkProducedRequest, isBlankLabel, isBlankText, isParticipantName, type MAIL_NO_TEXT, Participant, type Segment, type SourceLimits, type SourceRefusal, type SourceRequest } from "../domain/source-schemas.js";

/**
 * Pure: Jamie's meeting answer, its transcript format and the request built from them
 * (docs/feeders.md §9.2 to §9.4). Zod drops every other field, so nothing else leaves the client.
 */

export const JamieMeeting = z.object({
  id: z.string().min(1),
  title: z.string().nullish(),
  generatedTitle: z.string().nullish(),
  startTime: z.iso.datetime({ offset: true }),
  locked: z.boolean().optional(),
  user: z.object({ email: z.string() }),
  summary: z.object({ markdown: z.string() }).nullable(),
  transcript: z.string().nullable(),
  participants: z.array(z.object({ name: z.string().nullish(), email: z.string().nullish() })),
  tags: z.array(z.object({ name: z.string() })),
  event: z.object({ attendees: z.array(z.object({ email: z.string().nullish(), responseStatus: z.string().nullish() })).nullish() }).nullish(),
});
export type JamieMeeting = z.infer<typeof JamieMeeting>;

/** The body of every answer of Jamie's API (§2.1). */
export const JamieEnvelope = z.object({ result: z.object({ data: z.object({ json: z.unknown() }) }) });

export type TranscriptCode =
  | "transcript-block"
  | "transcript-time"
  | "transcript-order"
  | "transcript-speaker"
  | "transcript-empty-block";

export type TranscriptResult = { ok: true; segments: Segment[] } | { ok: false; code: TranscriptCode };

export const MAX_SEGMENT_CHARS = 10_000;
const MAX_SPEAKER_CHARS = 200;
const MAX_TITLE_CHARS = 500;
const TIME_LINE = /^###### ((?:\d{1,2}:)?\d{2}:\d{2}) - ((?:\d{1,2}:)?\d{2}:\d{2})$/;

/** Not finished yet: Jamie has no status field, a summary is what says so (§2.1). */
export function isFinished(meeting: JamieMeeting): boolean {
  return (meeting.summary?.markdown.trim() ?? "") !== "";
}

export function isTranscriptBlank(meeting: JamieMeeting): boolean {
  return isBlankText(meeting.transcript ?? "");
}

/** Seconds of `[hh:]mm:ss`, or null when `mm` or `ss` leaves 00–59. */
function stampSeconds(stamp: string): number | null {
  const parts = stamp.split(":").map(Number);
  const [ss = 0, mm = 0, hh = 0] = parts.reverse();
  if (mm > 59 || ss > 59) return null;
  return hh * 3600 + mm * 60 + ss;
}

/**
 * A block over the limit of `Segment.text` splits at the last whitespace, same `start_s` and `speaker`:
 * a monologue must not cost the meeting, and the quote check joins segments with a space anyway.
 * A run without any whitespace splits at the limit: no character is lost, and only a quote across
 * that cut is not found, which fails closed.
 */
export function splitLongBlock(text: string, limit: number = MAX_SEGMENT_CHARS): string[] {
  const parts: string[] = [];
  let rest = text;
  while (rest.length > limit) {
    const window = rest.slice(0, limit + 1);
    const at = window.search(/\s\S*$/u);
    if (at <= 0) {
      const part = cut(rest, limit);
      parts.push(part);
      rest = rest.slice(part.length);
      continue;
    }
    const head = window.slice(0, at).trimEnd();
    if (head !== "") parts.push(head);
    rest = rest.slice(at).trimStart();
  }
  parts.push(rest);
  return parts;
}

interface Block {
  speaker: string | null;
  startS: number;
  text: string;
}

/** The block whose time line is `lines[at]`; the next time line, if any, closes its text. */
function readBlock(lines: readonly string[], at: number, next: number | undefined): Block | TranscriptCode {
  const speaker = lines[at - 2];
  // Only a really empty line is a bad block: `trim()` also takes U+FEFF, which is a speaker without a name.
  if (speaker === undefined || /^[^\S\ufeff]*$/u.test(speaker) || lines[at - 1] !== "") return "transcript-block";
  if (speaker.length > MAX_SPEAKER_CHARS) return "transcript-speaker";
  const stamps = TIME_LINE.exec(lines[at] ?? "");
  const [startS, endS] = [stampSeconds(stamps?.[1] ?? ""), stampSeconds(stamps?.[2] ?? "")];
  if (startS === null || endS === null) return "transcript-time";
  const end = next === undefined ? lines.length : next - 3;
  if (next !== undefined && next - 3 > at && lines[next - 3] !== "") return "transcript-block";
  if (end > at + 1 && lines[at + 1] !== "") return "transcript-block";
  const text = lines.slice(at + 2, Math.max(end, at + 2)).join("\n").trim();
  if (isBlankText(text)) return "transcript-empty-block";
  return { speaker: isBlankLabel(speaker) ? null : speaker, startS, text };
}

/** `name \n\n time \n\n text`, blocks split by a blank line. One bad block fails the whole transcript; no code carries text. */
export function parseTranscript(transcript: string): TranscriptResult {
  const lines = transcript.replaceAll("\r\n", "\n").trim().split("\n");
  const times = lines.flatMap((line, i) => (TIME_LINE.test(line) ? [i] : []));
  const first = times[0];
  if (first !== 2) return { ok: false, code: "transcript-block" };
  const segments: Segment[] = [];
  let previous = 0;
  for (const [i, at] of times.entries()) {
    const block = readBlock(lines, at, times[i + 1]);
    if (typeof block === "string") return { ok: false, code: block };
    if (block.startS < previous) return { ok: false, code: "transcript-order" };
    previous = block.startS;
    for (const text of splitLongBlock(block.text)) segments.push({ start_s: block.startS, speaker: block.speaker, text });
  }
  return { ok: true, segments };
}

/** Cut to `max` UTF-16 units without leaving half a surrogate pair behind. */
function cut(text: string, max: number): string {
  const head = text.slice(0, max);
  return /[\ud800-\udbff]$/.test(head) ? head.slice(0, -1) : head;
}

function titleOf(meeting: JamieMeeting): string | null {
  for (const candidate of [meeting.title, meeting.generatedTitle]) {
    const title = candidate?.trim();
    if (title !== undefined && !isBlankLabel(title)) return cut(title, MAX_TITLE_CHARS);
  }
  return null;
}

/**
 * A participant without a usable name is left out alone: no label can match them, so nobody counts as internal
 * through them (§9.4, §14). An address counts only when the calendar invitation carries it and was not declined:
 * Jamie does not say where `participants[].email` comes from, and a speaker's name there is free text (§2.1).
 */
function participantsOf(meeting: JamieMeeting): { name: string; address: string | null }[] {
  const byNameThenAddress = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
  const invited = new Set((meeting.event?.attendees ?? []).flatMap((a) => (a.email === null || a.email === undefined || a.responseStatus === "declined" ? [] : [asciiLowerCase(a.email)])));
  return meeting.participants
    .flatMap((p) => {
      if (!isParticipantName(p.name)) return [];
      const address = Participant.shape.address.safeParse(p.email === null || p.email === undefined ? undefined : asciiLowerCase(p.email));
      return [{ name: p.name, address: address.success && address.data !== null && invited.has(address.data) ? address.data : null }];
    })
    .sort((a, b) => byNameThenAddress(`${a.name}\n${a.address ?? ""}`, `${b.name}\n${b.address ?? ""}`));
}

/** The operator's pattern with the encoded id; without a pattern no link, never an invented one (Q1). */
export function linkOf(id: string, template: string | undefined): string | null {
  if (template === undefined) return null;
  const encoded = encodeURIComponent(id);
  return template.replaceAll("{id}", () => encoded);
}

export type JamieRequestResult =
  | { ok: true; request: SourceRequest; replaced: number; dropped: number }
  | { ok: false; code: TranscriptCode | "meeting-no-title" | "source-invalid" | SourceRefusal | typeof MAIL_NO_TEXT };

/** `jamie:<id>`, title, UTC start, recorder as sender, participants (§9.4). `event.attendees` proves no presence: it never adds a participant and only vouches for an address. */
export function buildJamieRequest(meeting: JamieMeeting, target: { scope: string; linkTemplate: string | undefined; limits: SourceLimits }): JamieRequestResult {
  const title = titleOf(meeting);
  if (title === null) return { ok: false, code: "meeting-no-title" };
  const parsed = parseTranscript(meeting.transcript ?? "");
  if (!parsed.ok) return parsed;
  const participants = participantsOf(meeting);
  const request = checkProducedRequest({
    scope: target.scope,
    source: {
      kind: "jamie",
      id: `jamie:${meeting.id}`,
      title,
      occurred_at: new Date(Date.parse(meeting.startTime)).toISOString(),
      sender: isBlankLabel(meeting.user.email) ? null : meeting.user.email,
      link: linkOf(meeting.id, target.linkTemplate),
    },
    segments: parsed.segments,
    attachments: [],
    participants,
  }, target.limits);
  return request.ok ? { ...request, dropped: meeting.participants.length - participants.length } : { ok: false, code: request.code };
}
