import { writeFileSync } from "node:fs";
import { join } from "node:path";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { decodeHeaderWords, importedMail, splitMbox } from "../../src/feeders/mail-parse.js";
import { SourceRequest } from "../../src/domain/source-schemas.js";
import { runCli } from "../../src/ops/cli-run.js";
import { tempDir } from "../support/db.js";
import { meetingAnswer } from "../support/feeders.js";
import { TOKEN, URL_BASE } from "./support/cli-harness.js";

const ENV = { GROUNDNOTE_URL: URL_BASE, GROUNDNOTE_API_TOKEN: TOKEN };
const MAIL = (id: string, extra = "", text = "Bei den schwarzen Haken bitte immer erst die Lieferzeit abfragen."): string =>
  `Message-ID: <${id}@example.org>\r\nFrom: Anna Beispiel <anna@example.org>\r\nSubject: Haken\r\nDate: Thu, 05 Nov 2026 10:00:00 +0100\r\n${extra}\r\n${text}\r\n`;

interface Sent {
  url: string;
  body: Record<string, unknown>;
}

interface Result {
  code: number;
  out: string;
  err: string;
  sent: Sent[];
  slept: number[];
}

type Answer = (request: Record<string, unknown>, nth: number) => Response;
const created: Answer = (request) => Response.json({ created: true, id: (request.source as { id: string }).id, version: 1 }, { status: 201 });

async function run(file: string, content: string | Buffer, answer: Answer = created, extra: string[] = []): Promise<Result> {
  const dir = tempDir("groundnote-import-");
  writeFileSync(join(dir, file), content);
  const result: Result = { code: -1, out: "", err: "", sent: [], slept: [] };
  result.code = await runCli(["sources", "import", file, "--scope", "acme", ...extra], {
    env: ENV,
    stdout: (t) => {
      result.out += t;
    },
    stderr: (t) => {
      result.err += t;
    },
    serve: () => Promise.resolve(),
    cwd: dir,
    home: dir,
    sleep: (ms) => {
      result.slept.push(ms);
      return Promise.resolve();
    },
    ops: () => Promise.reject(new Error("ops not used")),
    fetch: (input, init) => {
      const body = JSON.parse(init?.body as string) as Record<string, unknown>;
      result.sent.push({ url: typeof input === "string" ? input : "", body });
      return Promise.resolve(answer(body, result.sent.length));
    },
  });
  return result;
}

const json = async (file: string, content: string | Buffer, answer?: Answer): Promise<Result & { answer: unknown }> => {
  const result = await run(file, content, answer, ["--json"]);
  return { ...result, answer: JSON.parse(result.out) };
};

describe("sources import (§16.3)", () => {
  it("eml: one POST to /v1/sources with the mapped fields, no auth", async () => {
    const r = await json("mail.eml", MAIL("eins"));
    expect(r.code).toBe(0);
    expect(r.answer).toEqual({ created: 1, unchanged: 0, failed: [], replaced: [] });
    expect(r.sent[0]?.url).toBe(`${URL_BASE}/v1/sources?new_version=refuse`);
    expect(SourceRequest.safeParse(r.sent[0]?.body).success).toBe(true);
    expect(r.sent[0]?.body).toMatchObject({
      scope: "acme",
      source: { kind: "mail", id: "mail:<eins@example.org>", title: "Haken", occurred_at: "2026-11-05T09:00:00.000Z", sender: "Anna Beispiel <anna@example.org>", thread: "mail:<eins@example.org>", link: null },
      text: "Bei den schwarzen Haken bitte immer erst die Lieferzeit abfragen.",
      attachments: [],
    });
  });

  it("a forged Authentication-Results in a file sends no auth, also with a passing value", async () => {
    const forged = "Authentication-Results: mx.example.org; spf=pass; dkim=pass; dmarc=pass header.from=example.org\r\n";
    const r = await json("mail.eml", MAIL("gefaelscht", forged));
    expect(r.code).toBe(0);
    expect(JSON.stringify(r.sent)).not.toContain("authentication_results");
    expect((r.sent[0]?.body.source as Record<string, unknown>).auth).toBeUndefined();
  });

  it("mbox: every message, `From ` lines cut, `>From ` unescaped", async () => {
    const mbox = `From a@example.org Thu Nov  5 09:00:00 2026\n${MAIL("eins", "", "Erster Text\n>From dem Lager")}\nFrom b@example.org Thu Nov  5 09:01:00 2026\n${MAIL("zwei")}`;
    const r = await json("box.mbox", mbox.replaceAll("\r\n", "\n"));
    expect(r.answer).toEqual({ created: 2, unchanged: 0, failed: [], replaced: [] });
    expect(r.sent.map((s) => (s.body.source as { id: string }).id)).toEqual(["mail:<eins@example.org>", "mail:<zwei@example.org>"]);
    expect(r.sent[0]?.body.text).toBe("Erster Text\nFrom dem Lager");
  });

  it("an mbox without a `From ` line has no message: unparsable", async () => {
    const r = await json("box.mbox", MAIL("eins"));
    expect(r.code).toBe(1);
    expect(r.answer).toMatchObject({ failed: [{ index: 0, code: "import-unparsable" }] });
    expect(r.sent).toEqual([]);
  });

  it("json: exactly a meetings.get body; jamie stays what it is", async () => {
    const r = await json("meeting.json", meetingAnswer());
    expect(r.code).toBe(0);
    expect(r.sent[0]?.body).toMatchObject({ scope: "acme", source: { kind: "jamie", id: "jamie:7000000000000000001", link: null } });
    expect(SourceRequest.safeParse(r.sent[0]?.body).success).toBe(true);
    const bare = (JSON.parse(meetingAnswer()) as { result: { data: { json: unknown } } }).result.data.json;
    expect((await json("meeting.json", JSON.stringify(bare))).answer).toMatchObject({ failed: [{ index: 0, code: "import-unparsable" }] });
    expect((await json("meeting.json", "{not json")).answer).toMatchObject({ failed: [{ index: 0, code: "import-unparsable" }] });
  });

  it("json: an unfinished, locked or blank meeting is its code, and a bad transcript too", async () => {
    const code = async (changes: Record<string, unknown>): Promise<unknown> => (await json("meeting.json", meetingAnswer(changes))).answer;
    expect(await code({ locked: true })).toMatchObject({ failed: [{ code: "meeting-locked" }] });
    expect(await code({ summary: null })).toMatchObject({ failed: [{ code: "meeting-not-ready" }] });
    expect(await code({ transcript: "  " })).toMatchObject({ failed: [{ code: "transcript-blank" }] });
    expect(await code({ transcript: "kein Format" })).toMatchObject({ failed: [{ code: "transcript-block" }] });
    expect(await code({ title: "\u0007", generatedTitle: null })).toMatchObject({ failed: [{ code: "meeting-no-title" }] });
  });

  it("§6.1a: an invisible format character leaves a subject, and the answer counts it", async () => {
    const subject = `Subject: =?utf-8?B?${Buffer.from("Haken\u200f Lieferzeit").toString("base64")}?=`;
    const r = await json("mail.eml", MAIL("eins").replace("Subject: Haken", subject));
    expect(r.code).toBe(0);
    expect(r.answer).toEqual({ created: 1, unchanged: 0, failed: [], replaced: [{ index: 0, count: 1 }] });
    expect(r.sent[0]?.body).toMatchObject({ source: { title: "Haken Lieferzeit" } });
  });

  it("§6.1a: a subject of nothing but bidi and zero-width characters gives the placeholder, and the message is stored", async () => {
    for (const blank of ["\u200b\u202e", "\ufeff", "\u0007\u200f"]) {
      const subject = `Subject: =?utf-8?B?${Buffer.from(blank).toString("base64")}?=`;
      const r = await json("mail.eml", MAIL("eins").replace("Subject: Haken", subject));
      expect(r.answer, JSON.stringify(blank)).toEqual({ created: 1, unchanged: 0, failed: [], replaced: [] });
      expect(r.sent[0]?.body, JSON.stringify(blank)).toMatchObject({ source: { title: "(no subject)" } });
    }
  });

  it("§6.1a: forbidden control characters become spaces and are counted per message; the request passes the service's schema", async () => {
    const mbox = `From x@example.org\n${MAIL("eins", "", "Vor\fdem\u0000Lager\u0085.").replaceAll("\r\n", "\n")}\nFrom y@example.org\n${MAIL("zwei").replaceAll("\r\n", "\n")}`;
    const r = await json("box.mbox", Buffer.from(mbox, "latin1"));
    expect(r.code).toBe(0);
    expect(r.answer).toEqual({ created: 2, unchanged: 0, failed: [], replaced: [{ index: 0, count: 2 }] });
    // In the default charset 0x85 is an ellipsis, not a control character: this is no replacement.
    expect(r.sent[0]?.body.text).toBe("Vor dem Lager….");
    expect(SourceRequest.safeParse(r.sent[0]?.body).success).toBe(true);
    const human = await run("mail.eml", MAIL("eins", "Subject: \u0007\r\n", "Text\u0001 mehr"));
    expect(human.err).toContain("control characters replaced by spaces or format characters removed from labels");
    expect(human.err).not.toContain("mehr");
  });

  it("any other extension is exit 2, and no request", async () => {
    const r = await run("mail.txt", MAIL("eins"));
    expect(r.code).toBe(2);
    expect(r.sent).toEqual([]);
  });

  it("a missing Message-ID has its code, never an invented id; a bad one its own", async () => {
    const without = "From: a@example.org\r\nDate: Thu, 05 Nov 2026 10:00:00 +0100\r\n\r\nText\r\n";
    const r = await json("mail.eml", without);
    expect(r.code).toBe(1);
    expect(r.answer).toEqual({ created: 0, unchanged: 0, failed: [{ index: 0, code: "import-no-message-id" }], replaced: [] });
    expect(r.sent).toEqual([]);
    expect((await json("mail.eml", `Message-ID: keine\r\n${without}`)).answer).toMatchObject({ failed: [{ code: "mail-id-invalid" }] });
  });

  it("a bad message does not stop the rest; per message the code, exit 1, no text of a mail", async () => {
    const bad = (id: string, text: string): string => `From x@example.org Thu Nov  5 09:00:00 2026\n${MAIL(id, "", text).replaceAll("\r\n", "\n")}\n`;
    const content = [bad("eins", "Ein guter Text"), "From x@example.org\nkein header\n\nText\n", bad("drei", "\u0000"), bad("vier", "Noch ein guter Text"), `From x@example.org\n${MAIL("fuenf", "Content-Transfer-Encoding: x-neu\r\n").replaceAll("\r\n", "\n")}`].join("");
    const r = await run("box.mbox", content);
    expect(r.code).toBe(1);
    expect(r.sent.map((s) => (s.body.source as { id: string }).id)).toEqual(["mail:<eins@example.org>", "mail:<vier@example.org>"]);
    expect(r.err).toContain("2 created");
    expect(r.err).toContain("message 1: import-unparsable");
    expect(r.err).toContain("message 2: mail-no-text");
    expect(r.err).toContain("message 4: import-unparsable");
    expect(r.err + r.out).not.toContain("guter Text");
  });

  it("the service's refusal is this message's code, and the next goes on", async () => {
    const mbox = `From x@example.org\n${MAIL("eins").replaceAll("\r\n", "\n")}\nFrom y@example.org\n${MAIL("zwei").replaceAll("\r\n", "\n")}`;
    const r = await json("box.mbox", mbox, (request, nth) => (nth === 1 ? Response.json({ error: "source-too-large", message: "too large" }, { status: 422 }) : created(request, nth)));
    expect(r.code).toBe(1);
    expect(r.answer).toEqual({ created: 1, unchanged: 0, failed: [{ index: 0, code: "source-too-large" }], replaced: [] });
  });

  it("counts created and unchanged, and a collision is this message's failure", async () => {
    const mbox = ["eins", "zwei", "drei"].map((id) => `From x@example.org\n${MAIL(id).replaceAll("\r\n", "\n")}\n`).join("");
    const answers: Answer[] = [created, (q) => Response.json({ created: false, id: (q.source as { id: string }).id, version: 3 }), () => Response.json({ error: "source-conflict" }, { status: 409 })];
    const r = await json("box.mbox", mbox, (q, nth) => (answers[nth - 1] ?? created)(q, nth));
    expect(r.code).toBe(1);
    expect(r.answer).toEqual({ created: 1, unchanged: 1, failed: [{ index: 2, code: "source-conflict" }], replaced: [] });
  });

  it("every message asks the service to refuse a new version", async () => {
    const r = await json("mail.eml", MAIL("eins"));
    expect(r.sent[0]?.url).toBe(`${URL_BASE}/v1/sources?new_version=refuse`);
  });

  it("429 waits for Retry-After and sends the same message again", async () => {
    const r = await json("mail.eml", MAIL("eins"), (q, nth) => (nth === 1 ? Response.json({ error: "rate-limited" }, { status: 429, headers: { "retry-after": "7" } }) : created(q, nth)));
    expect(r.slept).toEqual([7000]);
    expect(r.sent).toHaveLength(2);
    expect(r.sent[0]?.body).toEqual(r.sent[1]?.body);
    expect(r.answer).toMatchObject({ created: 1, failed: [] });
  });

  it("503 source-busy waits for Retry-After like 429 and sends the same message again (D429)", async () => {
    const busy = (): Response => Response.json({ error: "source-busy", retry_after_s: 90 }, { status: 503, headers: { "retry-after": "90" } });
    const r = await json("mail.eml", MAIL("eins"), (q, nth) => (nth === 1 ? busy() : created(q, nth)));
    expect(r.slept).toEqual([90_000]);
    expect(r.sent).toHaveLength(2);
    expect(r.sent[0]?.body).toEqual(r.sent[1]?.body);
    expect(r.answer).toMatchObject({ created: 1, failed: [] });
  });

  it("another 503 is the message's code, without a wait", async () => {
    const r = await json("mail.eml", MAIL("eins"), () => Response.json({ error: "scope-locked" }, { status: 503, headers: { "retry-after": "5" } }));
    expect(r.slept).toEqual([]);
    expect(r.answer).toMatchObject({ failed: [{ index: 0, code: "scope-locked" }] });
  });

  it("a service that keeps answering 429 ends this message, not the run", async () => {
    const r = await json("mail.eml", MAIL("eins"), () => Response.json({ error: "rate-limited" }, { status: 429 }));
    expect(r.slept).toHaveLength(5);
    expect(r.answer).toMatchObject({ failed: [{ index: 0, code: "rate-limited" }] });
  });

  it("an unreachable service is the message's code", async () => {
    const r = await json("mail.eml", MAIL("eins"), () => {
      throw new Error("no route");
    });
    expect(r.answer).toMatchObject({ failed: [{ index: 0, code: "api-unreachable" }] });
  });

  it("a file that cannot be read is exit 1 with its code", async () => {
    const dir = tempDir("groundnote-import-");
    const err: string[] = [];
    const code = await runCli(["sources", "import", "fehlt.eml", "--scope", "acme"], { env: ENV, stdout: () => undefined, stderr: (t) => err.push(t), serve: () => Promise.resolve(), cwd: dir, home: dir, ops: () => Promise.reject(new Error("no")) });
    expect(code).toBe(1);
    expect(err.join("")).toContain("import-unreadable");
  });
});

describe("mail-parse: MIME (§16.3)", () => {
  const CT = (type: string): string => `Content-Type: ${type}\r\n`;
  const parsed = (raw: string | Buffer): SourceRequest => {
    const result = importedMail(typeof raw === "string" ? Buffer.from(raw, "latin1") : raw, "acme");
    if (!result.ok) throw new Error(result.code);
    return result.request;
  };
  const multipart = (subtype: string, parts: readonly string[], boundary = "B-1"): string => `${CT(`multipart/${subtype}; boundary="${boundary}"`)}\r\n--${boundary}\r\n${parts.join(`\r\n--${boundary}\r\n`)}\r\n--${boundary}--\r\n`;
  const message = (entity: string): string => `Message-ID: <m@example.org>\r\nDate: Thu, 05 Nov 2026 10:00:00 +0100\r\n${entity}`;

  it("text/plain before stripped text/html in an alternative", () => {
    const request = parsed(message(multipart("alternative", [`${CT("text/html")}\r\n<p>Aus HTML</p>`, `${CT("text/plain")}\r\nAus Text`])));
    expect(request.text).toBe("Aus Text");
  });

  it("html alone is stripped", () => {
    expect(parsed(message(`${CT("text/html; charset=utf-8")}\r\n<p>Ein <b>Satz</b></p><p>Zwei &amp; drei</p>`)).text).toBe("Ein Satz Zwei & drei");
  });

  it("nested multiparts: text and attachments in order, inline parts count", () => {
    const inner = multipart("alternative", [`${CT("text/plain")}\r\nInnerer Text`, `${CT("text/html")}\r\n<p>x</p>`], "B-2").replace(/\r\n$/, "");
    const pdf = `${CT("application/pdf")}Content-Disposition: attachment; filename="angebot.pdf"\r\nContent-Transfer-Encoding: base64\r\n\r\nQUJD\r\nREVG`;
    const logo = `${CT("image/png")}Content-Disposition: inline\r\nContent-Transfer-Encoding: base64\r\n\r\nQUJD`;
    const request = parsed(message(multipart("mixed", [inner, pdf, logo])));
    expect(request.text).toBe("Innerer Text");
    expect(request.attachments).toEqual([
      { filename: "angebot.pdf", media_type: "application/pdf", size: 6, external: null, text: null, text_origin: null },
      { filename: "(no name)", media_type: "image/png", size: 3, external: null, text: null, text_origin: null },
    ]);
  });

  it("a text part with a filename is an attachment, and a boundary with a longer twin is not cut there", () => {
    const named = `${CT("text/plain")}Content-Disposition: attachment; filename=notiz.txt\r\n\r\nNotiz`;
    const request = parsed(message(multipart("mixed", [`${CT("text/plain")}\r\nHaupttext\r\n--B-1x keine Grenze`, named])));
    expect(request.text).toBe("Haupttext\r\n--B-1x keine Grenze");
    expect(request.attachments[0]).toMatchObject({ filename: "notiz.txt", media_type: "text/plain", size: 5 });
  });

  it("base64, quoted-printable and charsets through TextDecoder", () => {
    expect(parsed(message(`${CT("text/plain; charset=utf-8")}Content-Transfer-Encoding: base64\r\n\r\n${Buffer.from("Größe", "utf8").toString("base64")}`)).text).toBe("Größe");
    expect(parsed(message(`${CT("text/plain; charset=iso-8859-1")}Content-Transfer-Encoding: quoted-printable\r\n\r\nGr=F6=DFe=\r\n und mehr`)).text).toBe("Größe und mehr");
    expect(parsed(Buffer.concat([Buffer.from(message(`${CT("text/plain; charset=windows-1252")}\r\nPreis `), "latin1"), Buffer.from([0x80])])).text).toBe("Preis €");
  });

  it("RFC 2047 words in subject and sender; RFC 2231 filenames, also in sections", () => {
    const encoded = `=?utf-8?B?${Buffer.from("Größe", "utf8").toString("base64")}?=`;
    const raw = `Message-ID: <m@example.org>\r\nDate: Thu, 05 Nov 2026 10:00:00 +0100\r\nSubject: ${encoded} =?iso-8859-1?Q?und_M=FCller?= rest\r\nFrom: =?utf-8?Q?M=C3=BCller?= <m@example.org>\r\n`;
    const parts = [
      `${CT("text/plain")}\r\nText`,
      `${CT("application/pdf")}Content-Disposition: attachment; filename*=UTF-8''Gr%C3%B6%C3%9Fe.pdf\r\n\r\nx`,
      `${CT("application/pdf")}Content-Disposition: attachment; filename*0*=iso-8859-1''M%FCl; filename*1=ler.pdf\r\n\r\nx`,
      `${CT('application/pdf; name="=?utf-8?Q?Pr=C3=BCfung.pdf?="')}\r\nx`,
    ];
    const request = parsed(`${raw}${multipart("mixed", parts)}`);
    expect(request.source.title).toBe("Größeund Müller rest");
    expect(request.source.sender).toBe("Müller <m@example.org>");
    expect(request.attachments.map((a) => a.filename)).toEqual(["Größe.pdf", "Müller.pdf", "Prüfung.pdf"]);
  });

  it("a thread from References, and no subject has the fixed text", () => {
    const request = parsed(message(`References: <wurzel@example.org> <nah@example.org>\r\n\r\nText`));
    expect(request.source).toMatchObject({ thread: "mail:<wurzel@example.org>", title: "(no subject)" });
  });

  it("each unreadable thing is import-unparsable for that message", () => {
    const codeOf = (raw: string): string | null => {
      const result = importedMail(Buffer.from(raw, "latin1"), "acme");
      return result.ok ? null : result.code;
    };
    expect(codeOf(message(`${CT("text/plain; charset=keine-kodierung")}\r\nText`))).toBe("import-unparsable");
    expect(codeOf(message("Content-Transfer-Encoding: x-neu\r\n\r\nText"))).toBe("import-unparsable");
    expect(codeOf(message(`${CT("multipart/mixed")}\r\nText`))).toBe("import-unparsable");
    expect(codeOf(message(`${CT('multipart/mixed; boundary="fehlt"')}\r\nText`))).toBe("import-unparsable");
    expect(codeOf(message(`${CT("text/plain; charset=utf-8")}\r\n\xFF\xFE`))).toBe("import-unparsable");
    expect(codeOf(`Message-ID: <m@example.org>\r\nDate: kein Datum\r\n\r\nText`)).toBe("import-unparsable");
    expect(codeOf(`Message-ID: <m@example.org>\r\n\r\nText`)).toBe("import-unparsable");
    expect(codeOf(`Message-ID: <m@example.org>\r\nkeine Kopfzeile\r\n\r\nText`)).toBe("import-unparsable");
    expect(codeOf(message("\r\n   \r\n"))).toBe("mail-no-text");
  });

  it("nesting is bounded", () => {
    let body = `${CT("text/plain")}\r\nText`;
    for (let depth = 0; depth < 30; depth += 1) body = multipart("mixed", [body], `B-${String(depth)}`);
    const result = importedMail(Buffer.from(message(body), "latin1"), "acme");
    expect(result).toEqual({ ok: false, code: "import-unparsable" });
  });

  it("fuzz: any bytes give an answer or a code, and never throw, also inside the MIME grammar", () => {
    const pieces = fc.constantFrom("Message-ID: <m@example.org>\r\n", "Date: Thu, 05 Nov 2026 10:00:00 +0100\r\n", 'Content-Type: multipart/mixed; boundary="b"\r\n', "Content-Type: text/plain; charset=utf-8\r\n", "Content-Transfer-Encoding: base64\r\n", "Content-Disposition: attachment; filename*0*=x; filename*1*=%zz\r\n", "--b\r\n", "--b--\r\n", "\r\n", "Text\r\n", "=?utf-8?B?####?=", "=?x?Q?=?=", "\0", "\xFF");
    fc.assert(
      fc.property(fc.oneof(fc.uint8Array({ maxLength: 400 }).map((b) => Buffer.from(b)), fc.array(pieces, { maxLength: 30 }).map((p) => Buffer.from(p.join(""), "latin1"))), (bytes) => {
        const result = importedMail(bytes, "acme");
        if (result.ok) {
          expect(SourceRequest.safeParse(result.request).success).toBe(true);
          expect(result.request.source.kind === "mail" && result.request.source.auth).toBeFalsy();
        } else {
          expect(result.code).toMatch(/^(import-|mail-|source-)/);
        }
        for (const message of splitMbox(bytes)) importedMail(message, "acme");
      }),
      { numRuns: 500 },
    );
  });

  it("header decoders: never throw; a word encoded in UTF-8, B or Q, comes back as it was", () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 200 }), (text) => {
        expect(typeof decodeHeaderWords(text)).toBe("string");
      }),
      { numRuns: 300 },
    );
    const word = fc.string({ minLength: 1, maxLength: 40, unit: "grapheme" }).filter((s) => !s.includes("�"));
    fc.assert(
      fc.property(word, (text) => {
        const bytes = Buffer.from(text, "utf8");
        expect(decodeHeaderWords(`=?utf-8?B?${bytes.toString("base64")}?=`)).toBe(text);
        const q = [...bytes].map((b) => `=${b.toString(16).padStart(2, "0").toUpperCase()}`).join("");
        expect(decodeHeaderWords(`=?UTF-8?q?${q}?=`)).toBe(text);
        expect(decodeHeaderWords(`vor =?utf-8?B?${bytes.toString("base64")}?= =?utf-8?Q?${q}?= nach`)).toBe(`vor ${text}${text} nach`);
      }),
      { numRuns: 200 },
    );
  });
});
