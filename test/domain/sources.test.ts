import { describe, expect, it } from "vitest";
import { SourceRequest } from "../../src/domain/source-schemas.js";
import { canonicalSegments } from "../../src/domain/sources.js";
import { jamieRequest, mailRequest } from "./sources-fixtures.js";

function issuePaths(input: unknown): string[] {
  const result = SourceRequest.safeParse(input);
  return result.success ? [] : result.error.issues.map((i) => i.path.join("."));
}

describe("SourceRequest", () => {
  it("accepts mail with text and jamie with segments", () => {
    expect(SourceRequest.safeParse(mailRequest()).success).toBe(true);
    expect(SourceRequest.safeParse(jamieRequest()).success).toBe(true);
  });

  it("ties text to mail and segments to jamie", () => {
    expect(issuePaths(mailRequest({ text: undefined }))).toEqual(["text"]);
    expect(issuePaths(mailRequest({ segments: [{ start_s: 0, speaker: null, text: "x" }] }))).toEqual(["segments"]);
    expect(issuePaths(jamieRequest({ segments: undefined }))).toEqual(["segments"]);
    expect(issuePaths(jamieRequest({ text: "transcript" }))).toEqual(["text"]);
  });

  it("needs non-decreasing start_s", () => {
    const segments = [
      { start_s: 10, speaker: null, text: "a" },
      { start_s: 9, speaker: null, text: "b" },
    ];
    expect(issuePaths(jamieRequest({ segments }))).toEqual(["segments.1.start_s"]);
  });

  it("needs text_origin exactly when an attachment has text", () => {
    const attachment = { filename: "a.pdf", media_type: "application/pdf", size: 1, external: null };
    expect(issuePaths(mailRequest({ attachments: [{ ...attachment, text: "x", text_origin: null }] }))).toEqual([
      "attachments.0.text_origin",
    ]);
    expect(issuePaths(mailRequest({ attachments: [{ ...attachment, text: null, text_origin: "ocr" }] }))).toEqual([
      "attachments.0.text_origin",
    ]);
  });

  it("rejects unknown fields, Phase 2 flags and malformed ids", () => {
    expect(issuePaths(mailRequest({ capture: true }))).toEqual([""]);
    const source = (mailRequest().source ?? {}) as Record<string, unknown>;
    expect(issuePaths(mailRequest({ source: { ...source, id: "mail:abc@example.org" } }))).toEqual(["source.id"]);
    expect(issuePaths(mailRequest({ source: { ...source, occurred_at: "2026-03-12T10:00:00+01:00" } }))).toEqual([
      "source.occurred_at",
    ]);
    expect(issuePaths(mailRequest({ source: { ...source, kind: "manual" } }))).toEqual(["source.kind"]);
    expect(issuePaths(jamieRequest({ source: { ...source, kind: "jamie", id: "jamie:a b" } })).length).toBeGreaterThan(0);
  });
});

describe("links", () => {
  it.each(["javascript:alert(1)", "data:text/html,<script>alert(1)</script>", "file:///etc/passwd", "ftp://example.org/x"])(
    "rejects %s as mail and jamie link",
    (link) => {
      const mail = (mailRequest().source ?? {}) as Record<string, unknown>;
      const jamie = (jamieRequest().source ?? {}) as Record<string, unknown>;
      expect(issuePaths(mailRequest({ source: { ...mail, link } }))).toEqual(["source.link"]);
      expect(issuePaths(jamieRequest({ source: { ...jamie, link } }))).toEqual(["source.link"]);
    },
  );

  it("accepts http and https links", () => {
    const mail = (mailRequest().source ?? {}) as Record<string, unknown>;
    for (const link of ["http://mail.example/abc", "https://mail.example/abc"]) {
      expect(issuePaths(mailRequest({ source: { ...mail, link } }))).toEqual([]);
    }
  });
});

describe("canonicalSegments", () => {
  it("fixes the key order", () => {
    expect(canonicalSegments([{ text: "hi", speaker: null, start_s: 3 }])).toBe('[{"start_s":3,"speaker":null,"text":"hi"}]');
  });
});
