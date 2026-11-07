import { describe, expect, it } from "vitest";
import { NO_SOURCE_LIMITS, type SourceRequest } from "../../src/domain/source-schemas.js";
import type { GraphAttachment, GraphChatMessage, GraphMail } from "../../src/feeders/graph-client.js";
import { buildChatRequest, buildMailRequest } from "../../src/feeders/ingest.js";
import { buildJamieRequest, JamieMeeting } from "../../src/feeders/jamie-transcript.js";
import { importedMail, NO_NAME, NO_SUBJECT } from "../../src/feeders/mail-parse.js";
import { meetingAnswer } from "../support/feeders.js";

/** Bidi and zero-width characters alone, also beside a control character: what the scrub would leave empty. */
const BLANK = ["\u200b", "\u202e\u2069", "\ufeff", "\u200f \u200b", "\u0007\u200f"];
const encoded = (text: string): string => `=?utf-8?B?${Buffer.from(text).toString("base64")}?=`;

function stored(built: { ok: true; request: SourceRequest } | { ok: false; code: string }): SourceRequest {
  if (!built.ok) throw new Error(`dropped: ${built.code}`);
  return built.request;
}

const GRAPH_MAIL: GraphMail = {
  id: "m1",
  internetMessageId: "<a@example.org>",
  subject: "Haken",
  from: { emailAddress: { name: "Anna", address: "anna@example.org" } },
  sentDateTime: "2026-11-05T09:00:00.000Z",
  isDraft: false,
  hasAttachments: true,
  body: { content: "Text" },
};
const ATTACHMENT: GraphAttachment = { id: "a1", name: "liste.pdf", contentType: "application/pdf", size: 1 };
const graphMail = (mail: Partial<GraphMail>, attachment: Partial<GraphAttachment> = {}): SourceRequest =>
  stored(buildMailRequest({ ...GRAPH_MAIL, ...mail }, [{ ...ATTACHMENT, ...attachment }], { scope: "acme", limits: NO_SOURCE_LIMITS }));

const chatMessage = (displayName: string): GraphChatMessage =>
  ({ id: "1", chatId: "chat-1", messageType: "message", createdDateTime: "2026-11-05T09:00:00.000Z", body: { contentType: "text", content: "Guten Morgen." }, from: { user: { displayName } } });
const chat = (message: GraphChatMessage): SourceRequest =>
  stored(buildChatRequest({ scope: "acme", day: "2026-11-05", chat: "chat-1", sourceId: null, messages: [message], members: [], limits: NO_SOURCE_LIMITS }));

const meeting = (changes: Record<string, unknown>): JamieMeeting =>
  JamieMeeting.parse((JSON.parse(meetingAnswer(changes)) as { result: { data: { json: unknown } } }).result.data.json);
const jamie = (changes: Record<string, unknown>): ReturnType<typeof buildJamieRequest> => buildJamieRequest(meeting(changes), { scope: "acme", linkTemplate: undefined, limits: NO_SOURCE_LIMITS });

function eml(subject: string, from: string, filename: string): Uint8Array {
  const headers = `Message-ID: <a@example.org>\r\nFrom: ${encoded(from)}\r\nSubject: ${encoded(subject)}\r\nDate: Thu, 05 Nov 2026 10:00:00 +0100\r\nMIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary="b"\r\n\r\n`;
  const body = `--b\r\nContent-Type: text/plain\r\n\r\nText\r\n--b\r\nContent-Type: application/pdf\r\nContent-Disposition: attachment; filename="${encoded(filename)}"\r\n\r\nx\r\n--b--\r\n`;
  return Buffer.from(headers + body);
}

describe.each(BLANK.map((text) => [JSON.stringify(text), text] as const))("a label of nothing but %s is no label, and nothing is dropped", (_, blank) => {
  it("Graph mail: no subject, no sender name, no filename", () => {
    const request = graphMail({ subject: blank, from: { emailAddress: { name: blank, address: "anna@example.org" } } }, { name: blank });
    expect(request.source).toMatchObject({ title: NO_SUBJECT, sender: "anna@example.org" });
    expect(request.attachments[0]?.filename).toBe(NO_NAME);
  });

  it("Graph mail: an address of such characters is no sender", () => {
    expect(graphMail({ from: { emailAddress: { name: "Anna", address: blank } } }).source.sender).toBeNull();
  });

  it("Graph chat: a message keeps its text, without a speaker", () => {
    expect(chat(chatMessage(blank)).segments).toEqual([{ start_s: 0, speaker: null, text: "Guten Morgen." }]);
  });

  it("imported mail: no subject, no sender, no filename", () => {
    const request = stored(importedMail(eml(blank, blank, blank), "acme"));
    expect(request.source).toMatchObject({ title: NO_SUBJECT, sender: null });
    expect(request.attachments[0]?.filename).toBe(NO_NAME);
  });

  it("Jamie: the generated title stands in, and the recorder's address is no sender", () => {
    const request = stored(jamie({ title: blank, generatedTitle: "Weekly", user: { email: blank } }));
    expect(request.source).toMatchObject({ title: "Weekly", sender: null });
  });

  it("Jamie: no title at all stays the code of a meeting without one", () => {
    expect(jamie({ title: blank, generatedTitle: blank })).toEqual({ ok: false, code: "meeting-no-title" });
  });

  it("Jamie: a block keeps its text, without a speaker", () => {
    const transcript = `Anna\n\n###### 00:00 - 00:10\n\nGuten Morgen.\n\n${blank}\n\n###### 00:10 - 00:20\n\nHallo.`;
    expect(stored(jamie({ transcript })).segments).toEqual([
      { start_s: 0, speaker: "Anna", text: "Guten Morgen." },
      { start_s: 10, speaker: null, text: "Hallo." },
    ]);
  });
});

describe("what stays as it was", () => {
  it("a label with a visible character keeps it, without the invisible ones", () => {
    const request = graphMail({ subject: "Ha\u200bken", from: { emailAddress: { name: "An\u200fna", address: "anna@example.org" } } }, { name: "liste\u200b.pdf" });
    expect(request.source).toMatchObject({ title: "Haken", sender: "Anna <anna@example.org>" });
    expect(request.attachments[0]?.filename).toBe("liste.pdf");
  });

  it("a missing speaker line is still a bad block of a transcript", () => {
    expect(jamie({ transcript: "\n\n###### 00:00 - 00:10\n\nHallo." })).toEqual({ ok: false, code: "transcript-block" });
    expect(jamie({ transcript: "Anna\n\n###### 00:00 - 00:10\n\nGuten Morgen.\n\n \n\n###### 00:10 - 00:20\n\nHallo." })).toEqual({ ok: false, code: "transcript-block" });
  });
});
