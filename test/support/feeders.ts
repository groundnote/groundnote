import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { FetchLike } from "../../src/feeders/provider-http.js";

const FIXTURES = join(import.meta.dirname, "..", "fixtures", "feeders");

/** A recording of test/fixtures/feeders, invented throughout. */
export function recording(name: string): string {
  return readFileSync(join(FIXTURES, name), "utf8");
}

interface MeetingEnvelope {
  result: { data: { json: Record<string, unknown> } };
}

/** The recorded meeting with `changes` applied to the answer. */
export function meetingAnswer(changes: Record<string, unknown> = {}): string {
  const envelope = JSON.parse(recording("jamie-meeting.json")) as MeetingEnvelope;
  return JSON.stringify({ result: { data: { json: { ...envelope.result.data.json, ...changes } } } });
}

/** A list page with `meetings`, `nextCursor` null unless given. */
export function listAnswer(meetings: readonly { id: string; startTime: string; userId: string }[], nextCursor: string | null = null): string {
  return JSON.stringify({ result: { data: { json: { meetings: meetings.map((m) => ({ title: "x", endTime: null, calendarEventId: null, isShared: false, ...m })), nextCursor } } } });
}

export const API_KEY = "jk_test_key_never_in_a_log_0001";
export const WEBHOOK_SECRET = "whsec_test_secret_never_in_a_log";
export const MEETING_ID = "7000000000000000001";
export const FEEDER_ENV = { GROUNDNOTE_FEEDER_JAMIE_ONE_API_KEY: API_KEY, GROUNDNOTE_FEEDER_JAMIE_ONE_WEBHOOK_SECRET: WEBHOOK_SECRET };

export interface FakeCall {
  url: string;
  procedure: string;
  input: Record<string, unknown>;
  init: RequestInit;
}

export type FakeAnswer = () => Response | Promise<Response>;

export interface FakeJamie {
  fetch: FetchLike;
  calls: FakeCall[];
  /** The answer of `meetings.get` for the id, until changed. */
  meeting(id: string, answer: FakeAnswer): void;
  /** The answer of `meetings.list`; called once per page. */
  list(answer: (input: Record<string, unknown>) => Response | Promise<Response>): void;
}

export const json = (body: string, status = 200, headers: Record<string, string> = {}): Response =>
  new Response(body, { status, headers: { "content-type": "application/json", ...headers } });

/** Knows only Jamie's two procedures and throws on anything else, so no real service is ever called. */
export function fakeJamie(): FakeJamie {
  const meetings = new Map<string, FakeAnswer>();
  let list: ((input: Record<string, unknown>) => Response | Promise<Response>) | undefined;
  const calls: FakeCall[] = [];
  return {
    calls,
    meeting: (id, answer) => meetings.set(id, answer),
    list: (answer) => {
      list = answer;
    },
    fetch: (url, init) => {
      const parsed = new URL(url);
      const match = /^\/v1\/(?:me|workspace)\/(meetings\.get|meetings\.list)$/.exec(parsed.pathname);
      const procedure = match?.[1];
      if (parsed.origin !== "https://beta-api.meetjamie.ai" || procedure === undefined) throw new Error(`unknown URL ${parsed.origin}${parsed.pathname}`);
      const input = (JSON.parse(parsed.searchParams.get("input") ?? "{}") as { json: Record<string, unknown> }).json;
      calls.push({ url, procedure, input, init });
      if (procedure === "meetings.list") {
        if (list === undefined) throw new Error("no list answer recorded");
        return Promise.resolve(list(input));
      }
      const answer = meetings.get(String(input.meetingId));
      if (answer === undefined) throw new Error("no meeting answer recorded");
      return Promise.resolve(answer());
    },
  };
}

/** The jamie feeder of the tests, routing everything to `acme` unless changed. */
export function jamieFeeder(changes: Record<string, unknown> = {}): Record<string, unknown> {
  return { id: "jamie-one", kind: "jamie", key_scope: "me", default_scope: "acme", ...changes };
}
