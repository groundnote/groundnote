import { describe, expect, it } from "vitest";
import { normalize, pool } from "../../../src/search/semantic/embedder.js";
import { embeddingText, textSha256 } from "../../../src/search/semantic/text.js";

const norm = (v: Float32Array): number => Math.sqrt(v.reduce((s, x) => s + x * x, 0));

describe("pool", () => {
  // Three positions × two dims.
  const tokens = Float32Array.from([3, 4, 1, 0, 0, 2]);

  it("CLS takes position 0 and normalizes", () => {
    const v = pool(tokens, 2, [1, 1, 1], "cls");
    expect([...v]).toEqual([expect.closeTo(0.6, 6), expect.closeTo(0.8, 6)]);
  });

  it("last token honours right padding", () => {
    expect([...pool(tokens, 2, [1, 1, 0], "last_token")]).toEqual([1, 0]);
  });

  it("last token honours left padding", () => {
    expect([...pool(tokens, 2, [0, 1, 1], "last_token")]).toEqual([0, 1]);
  });

  it("returns unit vectors and leaves the input alone", () => {
    const copy = Float32Array.from(tokens);
    expect(norm(pool(tokens, 2, [1, 1, 1], "last_token"))).toBeCloseTo(1, 6);
    expect(tokens).toEqual(copy);
  });

  it("refuses a shape mismatch, an empty mask and a zero vector", () => {
    expect(() => pool(tokens, 4, [1, 1, 1], "cls")).toThrow(/does not fit/);
    expect(() => pool(tokens, 2, [0, 0, 0], "last_token")).toThrow(/no attended/);
    expect(() => pool(tokens, 2, [0, 1, 1], "cls")).toThrow(/no attended/);
    expect(() => normalize(new Float32Array(3))).toThrow(/zero/);
  });
});

describe("embeddingText", () => {
  const version = {
    statement: "Ask for the delivery time before ordering black hooks.",
    keywords: JSON.stringify(["haken", "lieferzeit"]),
    relations: JSON.stringify([{ kind: "product", name: "Haken RAL 9005", ref: null }, { kind: "supplier", name: "Würth" }]),
    quote: "bei den schwarzen Haken müssen wir immer erst die Lieferzeit abfragen",
    speaker: "Anna",
    reading: null,
    source_id: "jamie:meeting-0042",
    said_at: "2026-03-31T23:30:00Z",
  };

  it("joins statement, keywords, relations, source kind and month, without quote or speaker", () => {
    const text = embeddingText(version);
    expect(text).toBe("Ask for the delivery time before ordering black hooks.\nhaken, lieferzeit\nproduct Haken RAL 9005, supplier Würth\njamie, 2026-03");
    expect(text).not.toContain("meeting-0042");
    expect(text).not.toContain("schwarzen");
    expect(text).not.toContain("Anna");
  });

  it("hashes the text as hex SHA-256", () => {
    expect(textSha256("a")).toBe("ca978112ca1bbdcafac231b39a23dc4da786eff8147c4e72b9807785afee48bb");
  });
});
