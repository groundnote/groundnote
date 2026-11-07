import { createHash } from "node:crypto";
import fc from "fast-check";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parseConfig } from "../../src/config/file.js";
import { readSourceVersion } from "../../src/domain/source-read.js";
import { checkSourceRequest, SourceRequest } from "../../src/domain/source-schemas.js";
import { buildMailRequest } from "../../src/feeders/ingest.js";
import { validConfig } from "../support/config.js";
import { jamieRequest, mailRequest } from "../domain/sources-fixtures.js";
import { accessApp, body, type AppFixture } from "./fixture.js";
import { serviceBearer } from "./proposal-fixtures.js";

const KIB = 1024;
const MIB = 1024 * KIB;
const LIMITS = { requests_per_minute: 100_000 };
const MAIL_SOURCE = (mailRequest() as { source: Record<string, unknown> }).source;
const JAMIE_SOURCE = (jamieRequest() as { source: Record<string, unknown> }).source;
const CHAT_SOURCE = { kind: "chat", id: "chat:19.abc@thread.v2:2026-03-12", title: "Chat", occurred_at: "2026-03-12T09:00:00Z", sender: null, link: null };
const ATTACHMENT = { filename: "liste.pdf", media_type: "application/pdf", size: 1, external: "paperless:1", text: "Preisliste", text_origin: "ocr" };
const AUTH = { from: "einkauf@example.org", authentication_results: ["mx.example.org; dmarc=pass header.from=example.org"] };

/** Every text field of the request, each with `text` in it. */
const FIELDS: Readonly<Record<string, (text: string) => unknown>> = {
  "mail title": (t) => mailRequest({ source: { ...MAIL_SOURCE, title: `Titel${t}` } }),
  "mail sender": (t) => mailRequest({ source: { ...MAIL_SOURCE, sender: `a${t}@example.org` } }),
  "mail text": (t) => mailRequest({ text: `Text${t}` }),
  "mail auth value": (t) => mailRequest({ source: { ...MAIL_SOURCE, auth: { ...AUTH, authentication_results: [`mx${t}`] } } }),
  "jamie title": (t) => jamieRequest({ source: { ...JAMIE_SOURCE, title: `Titel${t}` } }),
  "jamie sender": (t) => jamieRequest({ source: { ...JAMIE_SOURCE, sender: `Bob${t}` } }),
  "segment text": (t) => jamieRequest({ segments: [{ start_s: 0, speaker: "Anna", text: `Satz${t}` }] }),
  "segment speaker": (t) => jamieRequest({ segments: [{ start_s: 0, speaker: `Anna${t}`, text: "Satz" }] }),
  participant: (t) => jamieRequest({ participants: [{ name: `Anna${t}`, address: null }] }),
  "chat title": (t) => jamieRequest({ source: { ...CHAT_SOURCE, title: `Titel${t}` } }),
  "chat sender": (t) => jamieRequest({ source: { ...CHAT_SOURCE, sender: `Bob${t}` } }),
  "attachment filename": (t) => mailRequest({ attachments: [{ ...ATTACHMENT, filename: `liste${t}.pdf` }] }),
  "attachment media type": (t) => mailRequest({ attachments: [{ ...ATTACHMENT, media_type: `application/pdf${t}` }] }),
  "attachment external": (t) => mailRequest({ attachments: [{ ...ATTACHMENT, external: `paperless:${t}1` }] }),
  "attachment text": (t) => mailRequest({ attachments: [{ ...ATTACHMENT, text: `Preis${t}liste` }] }),
};
const FIELD_NAMES = Object.keys(FIELDS);

const code = (from: number, to: number): fc.Arbitrary<string> => fc.integer({ min: from, max: to }).map((n) => String.fromCharCode(n));
const CLASSES = {
  NUL: fc.constant("\u0000"),
  "C0 below tab": code(0x01, 0x08),
  "VT, FF": code(0x0b, 0x0c),
  "C0 above CR": code(0x0e, 0x1f),
  DEL: fc.constant("\u007f"),
  C1: code(0x80, 0x9f),
};
const PLACE = fc.constantFrom("start", "middle", "end");
const placed = (char: string, place: string): string => (place === "start" ? `${char}x` : place === "end" ? `x${char}` : `x${char}x`);

let f: AppFixture;
let owner: { token: string; grant: string };
let foreign: { token: string; grant: string };

const post = (token: string, payload: unknown): Promise<Response> =>
  Promise.resolve(f.app.request("/v1/sources", { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(payload) }));

beforeAll(async () => {
  f = await accessApp(["acme", "beta"], { config: { limits: LIMITS } });
  owner = serviceBearer(f);
  foreign = serviceBearer(f);
});
afterAll(() => {
  f.close();
});

describe("control characters (§6.1a)", () => {
  for (const [name, arbitrary] of Object.entries(CLASSES)) {
    it(`${name} in any text field, anywhere in it: refused by the schema with the named code`, () => {
      fc.assert(
        fc.property(arbitrary, PLACE, (char, place) => {
          for (const field of FIELD_NAMES) {
            const check = checkSourceRequest(FIELDS[field]?.(placed(char, place)), { source_max_bytes: MIB, segment_max_bytes: MIB });
            expect(check, field).toMatchObject({ ok: false, code: "source-control-char" });
          }
        }),
        { numRuns: 50 },
      );
    });
  }

  it("each field is covered: the same request with plain text passes", () => {
    for (const field of FIELD_NAMES) expect(SourceRequest.safeParse(FIELDS[field]?.("x")).success, field).toBe(true);
  });

  it("tab, CR and LF are allowed in every field, and stay as they are", () => {
    for (const char of ["\t", "\r", "\n", "\r\n"]) {
      for (const field of FIELD_NAMES) {
        const parsed = SourceRequest.safeParse(FIELDS[field]?.(char));
        expect(parsed.success, `${field} ${JSON.stringify(char)}`).toBe(true);
      }
    }
    expect((SourceRequest.parse(FIELDS["mail text"]?.("\t\r\n")) as { text: string }).text).toBe("Text\t\r\n");
  });

  it("no other character counts: U+00A0, U+2028, an emoji, a lone surrogate", () => {
    for (const text of [" ", " ", "𝒳", "\ud800"]) expect(SourceRequest.safeParse(FIELDS["mail text"]?.(text)).success).toBe(true);
  });

  it("a leading NUL answers 422 with the code, not 500, and the value is not in the answer", async () => {
    for (const field of ["mail title", "mail text", "segment text", "segment speaker", "participant", "attachment filename", "attachment text"]) {
      const response = await post(owner.token, FIELDS[field]?.("\u0000GEHEIMNIS"));
      const answer = await response.text();
      expect(response.status, field).toBe(422);
      expect(JSON.parse(answer), field).toMatchObject({ error: "source-control-char" });
      expect(answer, field).not.toContain("GEHEIMNIS");
    }
    const db = f.stores.scopes.open("acme");
    expect(db.prepare("SELECT count(*) AS n FROM source").get()).toEqual({ n: 0 });
  });

  it("the answer names the field, and the code wins over another fault of the request", async () => {
    const response = await post(owner.token, jamieRequest({ source: { ...JAMIE_SOURCE, title: "x".repeat(501) }, segments: [{ start_s: 0, speaker: "Anna", text: "a\u0001" }] }));
    expect(response.status).toBe(422);
    expect(await body(response)).toMatchObject({ error: "source-control-char", issues: [{ path: ["segments", 0, "text"] }] });
  });

  it("R3: a foreign, an own and an unknown id answer alike, and nothing is read or stored", async () => {
    const id = "mail:<known@example.org>";
    const source = { ...MAIL_SOURCE, id };
    expect((await post(owner.token, mailRequest({ source }))).status).toBe(201);
    const hit = mailRequest({ source, text: "Text\u0000" });
    const miss = mailRequest({ source: { ...MAIL_SOURCE, id: "mail:<unknown@example.org>" }, text: "Text\u0000" });
    const answers = await Promise.all([post(owner.token, hit), post(foreign.token, hit), post(foreign.token, miss)]);
    const texts = await Promise.all(answers.map((a) => a.text()));
    expect(answers.map((a) => a.status)).toEqual([422, 422, 422]);
    expect(new Set(texts).size).toBe(1);
    const db = f.stores.scopes.open("acme");
    expect(db.prepare("SELECT count(*) AS n FROM source_lane").get()).toEqual({ n: 0 });
    expect(db.prepare("SELECT count(*) AS n FROM source_version").get()).toEqual({ n: 0 });
    expect(db.prepare("SELECT count(*) AS n FROM source_event").get()).toEqual({ n: 0 });
  });
});

describe("size (§6.1a)", () => {
  const limits = { source_max_bytes: 100, segment_max_bytes: 20 };
  const check = (request: unknown): unknown => {
    const result = checkSourceRequest(request, limits);
    return result.ok ? "ok" : result.code;
  };
  const noAttachments = { attachments: [] };

  it("the defaults: 2 MiB and 64 KiB", () => {
    const { limits: parsed } = parseConfig(validConfig());
    expect(parsed).toMatchObject({ source_max_bytes: 2 * MIB, segment_max_bytes: 64 * KIB });
  });

  it("source_max_bytes counts UTF-8 bytes of the text, at the limit and one over", () => {
    expect(check(mailRequest({ ...noAttachments, text: "a".repeat(100) }))).toBe("ok");
    expect(check(mailRequest({ ...noAttachments, text: "a".repeat(101) }))).toBe("source-too-large");
    expect(check(mailRequest({ ...noAttachments, text: "ä".repeat(50) }))).toBe("ok");
    expect(check(mailRequest({ ...noAttachments, text: `${"ä".repeat(50)}a` }))).toBe("source-too-large");
  });

  it("it adds segments and attachment texts", () => {
    const segment = { start_s: 0, speaker: null, text: "a".repeat(20) };
    expect(check(jamieRequest({ segments: Array.from({ length: 5 }, () => segment) }))).toBe("ok");
    expect(check(jamieRequest({ segments: Array.from({ length: 6 }, () => segment) }))).toBe("source-too-large");
    expect(check(jamieRequest({ segments: Array.from({ length: 5 }, () => segment), attachments: [{ ...ATTACHMENT, text: "a" }] }))).toBe("source-too-large");
    expect(check(mailRequest({ text: "a".repeat(90), attachments: [{ ...ATTACHMENT, text: "a".repeat(10) }] }))).toBe("ok");
    expect(check(mailRequest({ text: "a".repeat(90), attachments: [{ ...ATTACHMENT, text: "a".repeat(11) }] }))).toBe("source-too-large");
  });

  it("segment_max_bytes holds for one segment, at the limit and one over", () => {
    expect(check(jamieRequest({ segments: [{ start_s: 0, speaker: null, text: "a".repeat(20) }] }))).toBe("ok");
    expect(check(jamieRequest({ segments: [{ start_s: 0, speaker: null, text: "a".repeat(21) }] }))).toBe("source-too-large");
    expect(check(jamieRequest({ segments: [{ start_s: 0, speaker: null, text: "ä".repeat(11) }] }))).toBe("source-too-large");
  });

  it("the schema's 10 000 characters stay beside it", () => {
    const wide = { source_max_bytes: MIB, segment_max_bytes: 64 * KIB };
    expect(checkSourceRequest(jamieRequest({ segments: [{ start_s: 0, speaker: null, text: "a".repeat(10_000) }] }), wide).ok).toBe(true);
    expect(checkSourceRequest(jamieRequest({ segments: [{ start_s: 0, speaker: null, text: "a".repeat(10_001) }] }), wide)).toMatchObject({ ok: false, code: "source-invalid" });
    expect(checkSourceRequest(jamieRequest({ segments: [{ start_s: 0, speaker: null, text: "a".repeat(64 * KIB + 1) }] }), wide)).toMatchObject({ ok: false, code: "source-too-large" });
  });

  it("the route: the default just under and just over 2 MiB, the body limit still 413", async () => {
    const under = await post(owner.token, mailRequest({ ...noAttachments, source: { ...MAIL_SOURCE, id: "mail:<under@example.org>" }, text: "a".repeat(2 * MIB) }));
    expect(under.status).toBe(201);
    const over = await post(owner.token, mailRequest({ ...noAttachments, source: { ...MAIL_SOURCE, id: "mail:<over@example.org>" }, text: "a".repeat(2 * MIB + 1) }));
    expect(over.status).toBe(422);
    expect(await body(over)).toMatchObject({ error: "source-too-large" });
    const body413 = await post(owner.token, mailRequest({ text: "a".repeat(10 * MIB + 1) }));
    expect(body413.status).toBe(413);
  });

  it("the config overrides both, and a foreign and an unknown id answer alike", async () => {
    const small = await accessApp(["acme"], { config: { limits: { ...LIMITS, source_max_bytes: 64, segment_max_bytes: 8 } } });
    try {
      const { token } = serviceBearer(small);
      const other = serviceBearer(small);
      const send = (bearer: string, payload: unknown): Promise<Response> =>
        Promise.resolve(small.app.request("/v1/sources", { method: "POST", headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" }, body: JSON.stringify(payload) }));
      const fits = mailRequest({ ...noAttachments, text: "a".repeat(64) });
      expect((await send(token, fits)).status).toBe(201);
      const hit = mailRequest({ ...noAttachments, text: "a".repeat(65) });
      const miss = mailRequest({ ...noAttachments, source: { ...MAIL_SOURCE, id: "mail:<other@example.org>" }, text: "a".repeat(65) });
      const answers = await Promise.all([send(other.token, hit), send(other.token, miss)]);
      expect(answers.map((a) => a.status)).toEqual([422, 422]);
      const [first, second] = await Promise.all(answers.map((a) => a.text()));
      expect(first).toBe(second);
      expect(JSON.parse(first ?? "")).toMatchObject({ error: "source-too-large" });
      expect((await send(token, jamieRequest({ segments: [{ start_s: 0, speaker: null, text: "a".repeat(9) }] }))).status).toBe(422);
      expect((await send(token, jamieRequest({ segments: [{ start_s: 0, speaker: null, text: "a".repeat(8) }] }))).status).toBe(201);
    } finally {
      small.close();
    }
  });
});

describe("invisible format characters in labels (§6.1a)", () => {
  const LABELS: readonly (readonly [string, readonly PropertyKey[]])[] = [
    ["mail title", ["source", "title"]],
    ["jamie title", ["source", "title"]],
    ["chat title", ["source", "title"]],
    ["mail sender", ["source", "sender"]],
    ["jamie sender", ["source", "sender"]],
    ["chat sender", ["source", "sender"]],
    ["segment speaker", ["segments", 0, "speaker"]],
    ["participant", ["participants", 0, "name"]],
    ["attachment filename", ["attachments", 0, "filename"]],
  ];
  const OTHER_FIELDS = FIELD_NAMES.filter((field) => !LABELS.some(([label]) => label === field));
  const FORMAT = ["\u00ad", "\u2060", "\u206a", "\u202a", "\u202e", "\u2066", "\u2069", "\u200b", "\u200f", "\ufeff", "\u{e0041}"];
  const NEIGHBOURS = ["\u2029", "\ufe0f", "\u2010"];
  const hex = (ch: string): string => `U+${(ch.codePointAt(0) ?? 0).toString(16).toUpperCase()}`;
  const limits = { source_max_bytes: MIB, segment_max_bytes: MIB };

  for (const [field, path] of LABELS) {
    it.each(FORMAT.map((ch) => [hex(ch), ch] as const))(`${field} refuses %s at its path`, (_, ch) => {
      expect(checkSourceRequest(FIELDS[field]?.(ch), limits), field).toMatchObject({ ok: false, code: "source-control-char", paths: [path] });
    });

    it.each(NEIGHBOURS.map((ch) => [hex(ch), ch] as const))(`${field} allows the neighbour %s`, (_, ch) => {
      expect(checkSourceRequest(FIELDS[field]?.(ch), limits), field).toMatchObject({ ok: true });
    });
  }

  it.each(FORMAT.map((ch) => [hex(ch), ch] as const))("every other field stays open for %s", (_, ch) => {
    for (const field of OTHER_FIELDS) expect(checkSourceRequest(FIELDS[field]?.(ch), limits), field).toMatchObject({ ok: true });
  });

  it("POST /v1/sources answers 422 source-control-char with the path, without the value, and stores nothing", async () => {
    for (const [field, path] of LABELS) {
      const response = await post(owner.token, FIELDS[field]?.("\u202eGEHEIMNIS"));
      const answer = await response.text();
      expect(response.status, field).toBe(422);
      expect(JSON.parse(answer), field).toMatchObject({ error: "source-control-char", issues: [{ path }] });
      expect(answer, field).not.toContain("GEHEIMNIS");
    }
    expect(f.stores.scopes.open("acme").prepare("SELECT count(*) AS n FROM source WHERE title LIKE '%GEHEIMNIS%'").get()).toEqual({ n: 0 });
  });

  it("POST /v1/sources stores a text with a joiner as it is", async () => {
    const text = "Kaffee\u200dhaus";
    const id = "mail:<joiner@example.org>";
    const mail = await post(owner.token, mailRequest({ source: { ...MAIL_SOURCE, id }, text, attachments: [{ ...ATTACHMENT, text }] }));
    expect(mail.status).toBe(201);
    const db = f.stores.scopes.open("acme");
    expect(readSourceVersion(db, id, 1)).toMatchObject({ fulltext_sha256: createHash("sha256").update(text).digest("hex") });
    expect(db.prepare("SELECT text FROM source_attachment WHERE source_id = ?").all(id)).toEqual([{ text }]);
    const segment = await post(owner.token, jamieRequest({ source: { ...JAMIE_SOURCE, id: "jamie:joiner" }, segments: [{ start_s: 0, speaker: "Anna", text }] }));
    expect(segment.status).toBe(201);
    expect(db.prepare("SELECT text FROM source_segment WHERE source_id = ?").all("jamie:joiner")).toEqual([{ text }]);
  });
});

describe("the length after NFKC (§6.1a)", () => {
  const MAX = 2 * MIB;
  const limits = { source_max_bytes: MAX, segment_max_bytes: 64 * KIB };
  /** U+FDFA: three bytes, eighteen characters after NFKC. */
  const LONG_WAY = "\uFDFA";
  const check = (request: unknown, bounds = limits): unknown => {
    const result = checkSourceRequest(request, bounds);
    return result.ok ? "ok" : result.code;
  };
  const noAttachments = { attachments: [] };
  const fullOf = (unit: string, bytes: number): string => unit.repeat(Math.floor(bytes / Buffer.byteLength(unit, "utf8")));

  it("refuses a text under the byte limit that NFKC lengthens past it", () => {
    const text = fullOf(LONG_WAY, MAX - 3);
    expect(Buffer.byteLength(text, "utf8")).toBeLessThan(MAX);
    expect(check(mailRequest({ ...noAttachments, text }))).toBe("source-too-large");
  });

  it("adds text and segments together, at the limit and one over", () => {
    const small = { source_max_bytes: 36, segment_max_bytes: 36 };
    expect(check(mailRequest({ ...noAttachments, text: LONG_WAY.repeat(2) }), small)).toBe("ok");
    expect(check(mailRequest({ ...noAttachments, text: `${LONG_WAY.repeat(2)}a` }), small)).toBe("source-too-large");
    const said = (text: string): unknown => ({ start_s: 0, speaker: null, text });
    expect(check(jamieRequest({ segments: [said(LONG_WAY), said(LONG_WAY)] }), small)).toBe("ok");
    expect(check(jamieRequest({ segments: [said(LONG_WAY), said(LONG_WAY), said("a")] }), small)).toBe("source-too-large");
  });

  it("keeps a healthy text allowed up to the byte limit, and only the bytes of it count there", () => {
    expect(check(mailRequest({ ...noAttachments, text: "a".repeat(MAX) }))).toBe("ok");
    expect(check(mailRequest({ ...noAttachments, text: fullOf("Größe für Wärme … ", MAX) }))).toBe("ok");
    expect(check(mailRequest({ ...noAttachments, text: "a".repeat(MAX + 1) }))).toBe("source-too-large");
  });

  it("counts the text of attachments too: the scan normalizes them", () => {
    const small = { source_max_bytes: 36, segment_max_bytes: 36 };
    const attached = (text: string): unknown => ({ ...ATTACHMENT, text });
    expect(check(mailRequest({ text: "a", attachments: [attached(LONG_WAY)] }), small)).toBe("ok");
    expect(check(mailRequest({ text: "a", attachments: [attached(LONG_WAY), attached(LONG_WAY)] }), small)).toBe("source-too-large");
    expect(check(mailRequest({ text: "a", attachments: [attached(fullOf(LONG_WAY, MAX / 3 - 3)), attached(fullOf(LONG_WAY, MAX / 3 - 3)), attached(fullOf(LONG_WAY, MAX / 3 - 3))] }))).toBe("source-too-large");
  });

  it("does not apply to an unlimited instance", () => {
    expect(check(mailRequest({ ...noAttachments, text: LONG_WAY.repeat(10) }), { source_max_bytes: Number.POSITIVE_INFINITY, segment_max_bytes: 64 * KIB })).toBe("ok");
  });

  it("answers 422 source-too-large on the route", async () => {
    const f = await accessApp(["acme"], { config: { limits: LIMITS } });
    const { token } = serviceBearer(f);
    const response = await f.app.request("/v1/sources", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(mailRequest({ ...noAttachments, text: fullOf(LONG_WAY, MAX - 3) })),
    });
    expect(response.status).toBe(422);
    expect((await body(response)).error).toBe("source-too-large");
    f.close();
  });

  it("refuses the same text from the mail feeder, and passes a healthy one", () => {
    const mail = (content: string) => ({ internetMessageId: "<a@example.org>", sentDateTime: "2026-03-12T09:00:00Z", subject: "Betreff", body: { contentType: "text", content } });
    expect(buildMailRequest(mail(fullOf(LONG_WAY, MAX - 3)) as never, [], { scope: "acme", limits })).toEqual({ ok: false, code: "source-too-large" });
    expect(buildMailRequest(mail("Bitte die Lieferzeit abfragen.") as never, [], { scope: "acme", limits }).ok).toBe(true);
  });
});
