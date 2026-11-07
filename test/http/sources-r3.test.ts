import { tombstone } from "../support/redaction.js";
import fc from "fast-check";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mailRequest, jamieRequest } from "../domain/sources-fixtures.js";
import { accessApp, type AppFixture } from "./fixture.js";
import { postProposal, proposalBody, serviceBearer } from "./proposal-fixtures.js";

/** A property sends far more than a grant may in a minute; a 429 on both sides would prove nothing. */
const LIMITS = { requests_per_minute: 100_000 };

let f: AppFixture;
let owner: { token: string; grant: string };
let foreign: { token: string; grant: string };

beforeAll(async () => {
  f = await accessApp(["acme", "beta"], { config: { limits: LIMITS } });
  owner = serviceBearer(f);
  foreign = serviceBearer(f);
});
afterAll(() => {
  f.close();
});

const post = (token: string, payload: unknown, refuse = false): Promise<Response> =>
  Promise.resolve(f.app.request(`/v1/sources${refuse ? "?new_version=refuse" : ""}`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(payload) }));
const get = (token: string, id: string, query = ""): Promise<Response> =>
  Promise.resolve(f.app.request(`/v1/sources/${encodeURIComponent(id)}?scope=acme${query}`, { headers: { authorization: `Bearer ${token}` } }));

interface Variant {
  title: string;
  text: string;
  thread: string | null;
  attachments: number;
  auth: boolean;
  participants: number;
}
type Op = { op: "post"; variant: Variant; refuse: boolean } | { op: "get"; query: string };

const variant = fc.record({
  title: fc.constantFrom("Erster", "Zweiter", "Dritter \udc00"),
  text: fc.constantFrom("Bei den schwarzen Haken bitte immer erst die Lieferzeit abfragen.", "Ein ganz anderer Wortlaut, ä ö ü 𝒳.", "Mit einsamem Ersatzzeichen \ud800 mittendrin."),
  thread: fc.constantFrom("mail:<root@example.org>", null),
  attachments: fc.nat(2),
  auth: fc.boolean(),
  participants: fc.nat(2),
});
const op: fc.Arbitrary<Op> = fc.oneof(
  { weight: 3, arbitrary: fc.tuple(variant, fc.boolean()).map(([v, refuse]): Op => ({ op: "post", variant: v, refuse })) },
  { weight: 2, arbitrary: fc.constantFrom("", "&include=text", "&include=attachments", "&include=text,attachments", "&version=1", "&version=2", "&version=3&include=text", "&version=99").map((query): Op => ({ op: "get", query })) },
);

const ATTACHMENT = { filename: "liste.pdf", media_type: "application/pdf", size: 1, external: null, text: "Preisliste", text_origin: "ocr" };
const AUTH = { from: "einkauf@example.org", authentication_results: ["mx.example.org; dmarc=pass header.from=example.org"] };

function requestOf(kind: "mail" | "jamie" | "chat", id: string, v: Variant): unknown {
  const attachments = Array.from({ length: v.attachments }, () => ATTACHMENT);
  if (kind === "mail") {
    return mailRequest({ text: v.text, attachments, source: { kind, id, title: v.title, occurred_at: "2026-03-12T09:00:00Z", sender: "a@example.org", thread: v.thread, link: null, ...(v.auth ? { auth: AUTH } : {}) } });
  }
  return jamieRequest({
    attachments,
    participants: Array.from({ length: v.participants }, (_, i) => ({ name: `Teilnehmer ${String(i)}`, address: null })),
    segments: [{ start_s: 0, speaker: v.title, text: v.text }],
    source: { kind, id, title: v.title, occurred_at: "2026-03-12T09:00:00Z", sender: null, link: null },
  });
}

async function run(token: string, kind: "mail" | "jamie" | "chat", id: string, ops: readonly Op[]): Promise<{ status: number; text: string }[]> {
  const out: { status: number; text: string }[] = [];
  for (const step of ops) {
    const response = step.op === "post" ? await post(token, requestOf(kind, id, step.variant), step.refuse) : await get(token, id, step.query);
    expect(response.status).not.toBe(429);
    out.push({ status: response.status, text: (await response.text()).replaceAll(id, "<ID>") });
  }
  return out;
}

const idOf = (kind: "mail" | "jamie" | "chat", n: string): string => (kind === "mail" ? `mail:<${n}@example.org>` : kind === "jamie" ? `jamie:${n}` : `chat:19:${n}@thread.v2:m${n}`);

describe("R3: a foreign grant sees what an unknown id would show (§6.2)", () => {
  it("property: bodies and codes of POST and GET on a foreign and an unknown id are equal except the id", async () => {
    let run_ = 0;
    await fc.assert(
      fc.asyncProperty(fc.constantFrom<"mail" | "jamie" | "chat">("mail", "jamie", "chat"), variant, fc.array(op, { minLength: 1, maxLength: 8 }), async (kind, ownerVersion, ops) => {
        run_ += 1;
        const known = idOf(kind, `known${String(run_)}`);
        const unknown = idOf(kind, `unknown${String(run_)}`);
        expect((await post(owner.token, requestOf(kind, known, ownerVersion))).status).toBe(201);
        const onForeign = await run(foreign.token, kind, known, ops);
        const onUnknown = await run(foreign.token, kind, unknown, ops);
        expect(onForeign).toEqual(onUnknown);
      }),
      { numRuns: 60 },
    );
  }, 60_000);

  it("a foreign id without a lane, an unknown version, an unknown id and another scope's id are the same 404", async () => {
    const id = "mail:<r3-plain@example.org>";
    await post(owner.token, requestOf("mail", id, { title: "T", text: "Text der Quelle", thread: null, attachments: 0, auth: false, participants: 0 }));
    const responses = [await get(foreign.token, id), await get(foreign.token, "mail:<never@example.org>"), await get(owner.token, id, "&version=2")];
    const texts = await Promise.all(responses.map((r) => r.text()));
    expect(responses.map((r) => r.status)).toEqual([404, 404, 404]);
    expect(new Set(texts).size).toBe(1);
  });

  it("lane text never passes a quote check, makes no version and leaves the owner's source alone", async () => {
    const id = "mail:<r3-lane@example.org>";
    const quote = "nur auf dem Fahrstreifen des fremden Zugangs steht dieser Satz";
    const ownerRequest = requestOf("mail", id, { title: "T", text: "Der Text des ersten Zugangs ist ein anderer.", thread: null, attachments: 0, auth: false, participants: 0 });
    await post(owner.token, ownerRequest);
    expect((await post(foreign.token, requestOf("mail", id, { title: "F", text: quote, thread: null, attachments: 0, auth: false, participants: 0 }))).status).toBe(201);
    const db = f.stores.scopes.open("acme");
    expect(db.prepare("SELECT count(*) AS n FROM source_version WHERE source_id = ?").get(id)).toEqual({ n: 0 });
    for (const who of [foreign, owner]) {
      const response = await postProposal(f, who.token, proposalBody({ source: { kind: "mail", id, quote, link: null } }));
      expect(response.status).toBe(422);
      expect(await response.json()).toMatchObject({ error: "quote-not-found" });
    }
    const read = (await (await get(owner.token, id, "&include=text")).json()) as { text: string; title: string };
    expect(read).toMatchObject({ title: "T", text: "Der Text des ersten Zugangs ist ein anderer." });
    const lane = (await (await get(foreign.token, id, "&include=text")).json()) as { text: string; title: string };
    expect(lane).toMatchObject({ title: "F", text: quote });
  });

  it("writes the event and the log, the log without the id, and the same search_log row as any store", async () => {
    const id = "mail:<r3-event@example.org>";
    const v: Variant = { title: "T", text: "Irgendein Text der Quelle.", thread: null, attachments: 0, auth: false, participants: 0 };
    await post(owner.token, requestOf("mail", id, v));
    const logged = f.logs.length;
    await post(foreign.token, requestOf("mail", id, v));
    const db = f.stores.scopes.open("acme");
    expect(db.prepare("SELECT kind, actor, ref FROM source_event WHERE source_id = ?").all(id)).toEqual([{ kind: "foreign-copy", actor: foreign.grant, ref: null }]);
    const line = f.logs.slice(logged).find((l) => l.includes('"event":"source-foreign-copy"'));
    expect(line).toBeDefined();
    expect(JSON.parse(line ?? "{}")).toMatchObject({ grant: foreign.grant, scope: "acme" });
    expect(f.logs.slice(logged).join("")).not.toContain("r3-event");
    expect(db.prepare("SELECT operation, outcome, channel, cross_scope, refs FROM search_log WHERE grant_id = ? ORDER BY at DESC, rowid DESC LIMIT 1").get(foreign.grant)).toEqual({
      operation: "store_source", outcome: 201, channel: "api", cross_scope: 0, refs: JSON.stringify([`source/${id}`]),
    });
  });

  it("a redacted id answers 409 for everybody, and its lane reads as not found", async () => {
    const g = await accessApp();
    try {
      const first = serviceBearer(g);
      const second = serviceBearer(g);
      const third = serviceBearer(g);
      const postTo = async (token: string, payload: unknown): Promise<Response> =>
        await g.app.request("/v1/sources", { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(payload) });
      const id = "mail:<r3-redacted@example.org>";
      const v: Variant = { title: "T", text: "Irgendein Text der Quelle.", thread: null, attachments: 0, auth: false, participants: 0 };
      await postTo(first.token, requestOf("mail", id, v));
      await postTo(second.token, requestOf("mail", id, v));
      tombstone(g.stores.scopes.open("acme"), `source/${id}`);
      const answers = await Promise.all([first, second, third].map((who) => postTo(who.token, requestOf("mail", id, v))));
      const texts = await Promise.all(answers.map((r) => r.text()));
      expect(answers.map((r) => r.status)).toEqual([409, 409, 409]);
      expect(new Set(texts).size).toBe(1);
      expect(JSON.parse(texts[0] ?? "")).toMatchObject({ error: "source-conflict" });
      const lane = await g.app.request(`/v1/sources/${encodeURIComponent(id)}?scope=acme`, { headers: { authorization: `Bearer ${second.token}` } });
      expect(lane.status).toBe(404);
    } finally {
      g.close();
    }
  });
});
