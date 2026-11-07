import { describe, expect, it } from "vitest";
import { NO_SOURCE_LIMITS, SourceRequest } from "../../src/domain/source-schemas.js";
import type { GraphChatMember, GraphChatMessage } from "../../src/feeders/graph-client.js";
import { buildChatRequest } from "../../src/feeders/ingest.js";
import { MAX_SEGMENT_CHARS } from "../../src/feeders/jamie-transcript.js";

const message = (id: string, content: string): GraphChatMessage =>
  ({ id, chatId: "chat-1", messageType: "message", createdDateTime: "2026-11-05T09:00:00.000Z", body: { contentType: "text", content }, from: { user: { displayName: "Anna Beispiel" } } });

const build = (messages: GraphChatMessage[], members: GraphChatMember[] = []): ReturnType<typeof buildChatRequest> =>
  buildChatRequest({ scope: "acme", day: "2026-11-05", chat: "chat-1", sourceId: null, messages, members, limits: NO_SOURCE_LIMITS });

function storable(built: ReturnType<typeof buildChatRequest>): { request: SourceRequest; dropped: number } {
  if (!built.ok) throw new Error(built.code);
  return { request: SourceRequest.parse(built.request), dropped: built.dropped };
}

describe("buildChatRequest", () => {
  it("a message over the limit without whitespace keeps the day and every character", () => {
    const word = "x".repeat(2 * MAX_SEGMENT_CHARS + 5);
    const { request } = storable(build([message("1", "Guten Morgen."), message("2", word)]));
    const segments = request.segments ?? [];
    expect(segments.slice(1).map((s) => s.text).join("")).toBe(word);
    expect(segments.every((s) => s.text.length <= MAX_SEGMENT_CHARS)).toBe(true);
    expect(segments).toHaveLength(4);
  });

  it("one member without a usable name is left out alone, and counted", () => {
    const { request, dropped } = storable(
      build([message("1", "Guten Morgen.")], [
        { displayName: "Anna Beispiel", email: "Anna@Example.org" },
        { displayName: "n".repeat(201), email: "lang@example.org" },
        { displayName: null, email: "ohne@example.org" },
        { displayName: "", email: "leer@example.org" },
      ] as GraphChatMember[]),
    );
    expect(request.participants).toEqual([{ name: "Anna Beispiel", address: "anna@example.org" }]);
    expect(dropped).toBe(3);
  });

  it("KELVIN SIGN in a member's address is not folded onto a listed one", () => {
    const { request } = storable(build([message("1", "Guten Morgen.")], [{ displayName: "Kim", email: "Kim@example.org" }] as GraphChatMember[]));
    expect(request.participants).toEqual([{ name: "Kim", address: null }]);
  });
});
