import { describe, expect, it } from "vitest";
import { checkProducedRequest, isBlankLabel, isBlankText, isParticipantName, NO_SOURCE_LIMITS, type SourceRequest } from "../../src/domain/source-schemas.js";
import { jamieRequest, mailRequest } from "./sources-fixtures.js";

const MAIL = (mailRequest() as { source: Record<string, unknown> }).source;
const JAMIE = (jamieRequest() as { source: Record<string, unknown> }).source;
const ATTACHMENT = { filename: "liste.pdf", media_type: "application/pdf", size: 1, external: "paperless:1", text: "Preisliste", text_origin: "ocr" };
const AUTH = { from: "einkauf@example.org", authentication_results: ["mx.example.org; dmarc=pass"] };

function produced(raw: unknown): { request: SourceRequest; replaced: number } {
  const check = checkProducedRequest(raw, NO_SOURCE_LIMITS);
  if (!check.ok) throw new Error(`refused: ${check.code}`);
  return check;
}

describe("the producer removes invisible format characters from labels", () => {
  it("title, sender and a filename lose them without a space, each one counted", () => {
    const { request, replaced } = produced(
      mailRequest({ source: { ...MAIL, title: "Hak\u200fen", sender: "\u202ee\u2069k@example.org" }, attachments: [{ ...ATTACHMENT, filename: "\ufeffliste\u200b.pdf" }] }),
    );
    expect(request.source).toMatchObject({ title: "Haken", sender: "ek@example.org" });
    expect(request.attachments[0]?.filename).toBe("liste.pdf");
    expect(replaced).toBe(5);
  });

  it("the whole format category goes, and a variation selector stays", () => {
    const { request, replaced } = produced(mailRequest({ source: { ...MAIL, title: "Ha\u00adk\u061ce\u2060n\u206a\ufff9\u{e0041}\ufe0f" } }));
    expect(request.source).toMatchObject({ title: "Haken\ufe0f" });
    expect(replaced).toBe(6);
  });

  it("a speaker and a participant lose them too", () => {
    const { request, replaced } = produced(jamieRequest({ segments: [{ start_s: 0, speaker: "An\u2066na", text: "Satz" }], participants: [{ name: "An\u200bna", address: null }] }));
    expect(request.segments?.[0]?.speaker).toBe("Anna");
    expect(request.participants?.[0]?.name).toBe("Anna");
    expect(replaced).toBe(2);
  });

  it("prose keeps them and they do not count: a joiner is part of a word there", () => {
    const text = "Kaffee\u200dhaus \u200cAuf\u200flage";
    const mail = produced(mailRequest({ text, attachments: [{ ...ATTACHMENT, text }] }));
    expect(mail.request.text).toBe(text);
    expect(mail.request.attachments[0]?.text).toBe(text);
    expect(mail.replaced).toBe(0);
    const jamie = produced(jamieRequest({ segments: [{ start_s: 0, speaker: "Anna", text }] }));
    expect(jamie.request.segments?.[0]?.text).toBe(text);
    expect(jamie.replaced).toBe(0);
  });

  it("no other field is touched: the auth values, media type and external stay as delivered", () => {
    const value = "mx\u200b.example.org; dmarc=pass";
    const { request, replaced } = produced(
      mailRequest({ source: { ...MAIL, auth: { ...AUTH, authentication_results: [value] } }, attachments: [{ ...ATTACHMENT, media_type: "application/\u200bpdf", external: "paperless:\u200b1" }] }),
    );
    expect(request.source).toMatchObject({ auth: { authentication_results: [value] } });
    expect(request.attachments[0]).toMatchObject({ media_type: "application/\u200bpdf", external: "paperless:\u200b1" });
    expect(replaced).toBe(0);
  });

  it("`name` is a field of a participant only: anywhere else the strict schema still refuses the key", () => {
    expect(checkProducedRequest(jamieRequest({ source: { ...JAMIE, name: "x\u200b" } }), NO_SOURCE_LIMITS)).toMatchObject({ ok: false, code: "source-invalid" });
    expect(checkProducedRequest(mailRequest({ name: "x\u200b" }), NO_SOURCE_LIMITS)).toMatchObject({ ok: false, code: "source-invalid" });
  });

  it("a control character still becomes a space beside them, and both count once", () => {
    const { request, replaced } = produced(mailRequest({ source: { ...MAIL, title: "Ha\u0007ken\u200f" } }));
    expect(request.source.title).toBe("Ha ken");
    expect(replaced).toBe(2);
  });

  it("is deterministic: the same bytes give the same request", () => {
    const raw = mailRequest({ source: { ...MAIL, title: "Ha\u200bk\u200fen" } });
    expect(JSON.stringify(checkProducedRequest(raw, NO_SOURCE_LIMITS))).toBe(JSON.stringify(checkProducedRequest(raw, NO_SOURCE_LIMITS)));
  });
});

describe("blank and usable names", () => {
  it("isBlankLabel: nothing but such characters, spaces and controls is blank", () => {
    for (const text of ["", " ", "\u200b", "\u200f \ufeff", "\u0000\u202e\t"]) expect(isBlankLabel(text), JSON.stringify(text)).toBe(true);
    for (const text of ["x", "\u200bx", "\u2010"]) expect(isBlankLabel(text), JSON.stringify(text)).toBe(false);
  });

  it("isBlankText stays as it was for prose: a text of zero-width characters is stored today, U+FEFF alone counts as whitespace", () => {
    expect(isBlankText("\u200b")).toBe(false);
    expect(isBlankText("\u200d\u200c")).toBe(false);
    expect(isBlankText("\ufeff")).toBe(true);
    expect(isBlankText("\f\u0000 ")).toBe(true);
  });

  it("isParticipantName: such characters do not cost the person, and alone they name nobody", () => {
    expect(isParticipantName("An\u200fna")).toBe(true);
    expect(isParticipantName(`${"x".repeat(200)}\u200b`)).toBe(true);
    expect(isParticipantName("\u200b")).toBe(false);
    expect(isParticipantName("\u202e\u200f\ufeff")).toBe(false);
    expect(isParticipantName("\u0007")).toBe(true);
  });
});
