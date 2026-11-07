import { describe, expect, it } from "vitest";
import { jamieClient } from "../../src/feeders/jamie-client.js";
import { MAX_ANSWER_BYTES, type FetchLike } from "../../src/feeders/provider-http.js";
import { API_KEY, fakeJamie, json, listAnswer, MEETING_ID, meetingAnswer } from "../support/feeders.js";

const client = (fetch: FetchLike, keyScope: "me" | "workspace" = "me") => jamieClient({ apiKey: API_KEY, keyScope, fetch });

describe("jamieClient.getMeeting", () => {
  it.each([["me"], ["workspace"]] as const)("asks /v1/%s with the encoded input and the key in the header", async (keyScope) => {
    const fake = fakeJamie();
    fake.meeting("a b&c=d", () => json(meetingAnswer()));
    const answer = await client(fake.fetch, keyScope).getMeeting("a b&c=d");
    expect(answer.ok).toBe(true);
    const call = fake.calls[0];
    expect(call?.url).toBe(`https://beta-api.meetjamie.ai/v1/${keyScope}/meetings.get?input=${encodeURIComponent('{"json":{"meetingId":"a b&c=d"}}')}`);
    expect(call?.url).not.toContain(API_KEY);
    expect(call?.init.headers).toMatchObject({ "x-api-key": API_KEY });
    expect(call?.init.redirect).toBe("error");
    expect(call?.init.signal).toBeInstanceOf(AbortSignal);
  });

  it("reads the measured 403 of an unseen meeting as gone, a bad key and any other 403 as auth-failed", async () => {
    const denied = '{"error":{"json":{"message":"Access denied.","code":-32003,"data":{"code":"FORBIDDEN","httpStatus":403,"path":"meetings.get"}}}}';
    const cases: [string, number, string][] = [
      [denied, 403, "not-found"],
      ['{"error":"Invalid or inactive API key."}', 401, "auth-failed"],
      ['{"error":"This endpoint requires a workspace-scoped API key."}', 403, "auth-failed"],
      ["not json", 403, "auth-failed"],
    ];
    for (const [body, status, kind] of cases) {
      const fake = fakeJamie();
      fake.meeting(MEETING_ID, () => json(body, status));
      expect(await client(fake.fetch).getMeeting(MEETING_ID)).toEqual({ ok: false, kind });
    }
  });

  it("returns not-found for exactly a 404", async () => {
    const fake = fakeJamie();
    fake.meeting(MEETING_ID, () => json('{"error":"x"}', 404));
    expect(await client(fake.fetch).getMeeting(MEETING_ID)).toEqual({ ok: false, kind: "not-found" });
  });

  it.each([[400], [410], [500], [503]])("reads %i as unreachable, never as deleted", async (status) => {
    const fake = fakeJamie();
    fake.meeting(MEETING_ID, () => json('{"error":"x"}', status));
    expect(await client(fake.fetch).getMeeting(MEETING_ID)).toEqual({ ok: false, kind: "unreachable", code: `http-${String(status)}` });
  });

  it.each([[401], [403]])("reads %i as auth-failed", async (status) => {
    const fake = fakeJamie();
    fake.meeting(MEETING_ID, () => json("{}", status));
    expect(await client(fake.fetch).getMeeting(MEETING_ID)).toEqual({ ok: false, kind: "auth-failed" });
  });

  it("gives a 429 its reset as a Unix time, or Retry-After, or nothing", async () => {
    const fake = fakeJamie();
    fake.meeting("a", () => json("{}", 429, { "x-ratelimit-reset": "1793930000" }));
    fake.meeting("b", () => json("{}", 429, { "retry-after": "7" }));
    fake.meeting("c", () => json("{}", 429, { "x-ratelimit-reset": "soon" }));
    expect(await client(fake.fetch).getMeeting("a")).toEqual({ ok: false, kind: "rate-limited", retry: { atS: 1793930000 } });
    expect(await client(fake.fetch).getMeeting("b")).toEqual({ ok: false, kind: "rate-limited", retry: { afterS: 7 } });
    expect(await client(fake.fetch).getMeeting("c")).toEqual({ ok: false, kind: "rate-limited", retry: null });
  });

  it("reads a body outside the envelope or the schema as invalid", async () => {
    const fake = fakeJamie();
    fake.meeting("a", () => json("not json"));
    fake.meeting("b", () => json('{"result":{"data":{"json":{"id":"x"}}}}'));
    expect(await client(fake.fetch).getMeeting("a")).toEqual({ ok: false, kind: "invalid" });
    expect(await client(fake.fetch).getMeeting("b")).toEqual({ ok: false, kind: "invalid" });
  });

  it("reads transport errors and a refused redirect as unreachable, and no failure carries the key", async () => {
    const failures = [new TypeError(`fetch failed ${API_KEY}`), new DOMException("timed out", "TimeoutError")];
    for (const failure of failures) {
      const answer = await client(() => Promise.reject(failure)).getMeeting(MEETING_ID);
      expect(answer).toEqual({ ok: false, kind: "unreachable", code: "transport" });
      expect(JSON.stringify(answer)).not.toContain(API_KEY);
    }
  });

  it("lets a bug through instead of calling it unreachable", async () => {
    await expect(client(() => Promise.reject(new Error("bug"))).getMeeting(MEETING_ID)).rejects.toThrow("bug");
  });

  it("stops reading past the size limit", async () => {
    const chunk = new Uint8Array(1024 * 1024);
    let sent = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        sent += chunk.byteLength;
        controller.enqueue(chunk);
      },
    });
    const answer = await client(() => Promise.resolve(new Response(body))).getMeeting(MEETING_ID);
    expect(answer).toEqual({ ok: false, kind: "unreachable", code: "answer-too-large" });
    expect(sent).toBeLessThan(MAX_ANSWER_BYTES + 5 * chunk.byteLength);
  });
});

describe("jamieClient.listMeetings", () => {
  const entry = (id: string) => ({ id, startTime: "2026-11-05T09:00:00.000Z", userId: "u" });

  it("sends limit, startDate and the cursor, and pages to the end", async () => {
    const fake = fakeJamie();
    fake.list((input) => json(input.cursor === undefined ? listAnswer([entry("a")], "c1") : listAnswer([entry("b")])));
    const answer = await client(fake.fetch).listMeetings("2026-11-05T00:00:00.000Z");
    expect(answer).toMatchObject({ ok: true, value: [{ id: "a" }, { id: "b" }] });
    expect(fake.calls.map((c) => c.input)).toEqual([
      { limit: 100, startDate: "2026-11-05T00:00:00.000Z" },
      { limit: 100, startDate: "2026-11-05T00:00:00.000Z", cursor: "c1" },
    ]);
  });

  it("ends at an empty page even with a cursor", async () => {
    const fake = fakeJamie();
    fake.list((input) => json(input.cursor === undefined ? listAnswer([entry("a")], "c1") : listAnswer([], "c2")));
    expect(await client(fake.fetch).listMeetings("2026-11-05T00:00:00.000Z")).toMatchObject({ ok: true, value: [{ id: "a" }] });
    expect(fake.calls).toHaveLength(2);
  });

  it("does not page for ever", async () => {
    const fake = fakeJamie();
    fake.list(() => json(listAnswer([entry("a")], "again")));
    expect(await client(fake.fetch).listMeetings("2026-11-05T00:00:00.000Z")).toEqual({ ok: false, kind: "unreachable", code: "paging-unbounded" });
  });

  it("gives a failure of a later page, a 429 with its reset and a 404 as unreachable", async () => {
    const fake = fakeJamie();
    fake.list((input) => (input.cursor === undefined ? json(listAnswer([entry("a")], "c1")) : json("{}", 429, { "x-ratelimit-reset": "1793930000" })));
    expect(await client(fake.fetch).listMeetings("2026-11-05T00:00:00.000Z")).toEqual({ ok: false, kind: "rate-limited", retry: { atS: 1793930000 } });
    fake.list(() => json("{}", 404));
    expect(await client(fake.fetch).listMeetings("2026-11-05T00:00:00.000Z")).toEqual({ ok: false, kind: "unreachable", code: "http-404" });
  });

  it("throws on a URL off the recording, so no real service is called", () => {
    const fake = fakeJamie();
    expect(() => fake.fetch("https://example.org/", {})).toThrow("unknown URL");
  });
});
