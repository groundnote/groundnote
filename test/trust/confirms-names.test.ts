import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { uniqueKey } from "../../src/graph/normalize.js";
import { standsIn } from "../../src/trust/confirms.js";
import { admissible } from "../../src/trust/entity-names.js";
import { within } from "../helpers/within.js";

// Names are foreign text: whatever an agent calls an entity or a relation, reading it must end (architecture.md §17.6a, G12).

/** Any text, and with preference what a skeleton drops, folds or turns into something else. */
const odd = fc.constantFrom("\uFF9E", "\uFF9F", "\u3099", "\u0301", "\u200B", "\u00AD", "\uFE0F", "\u{E0041}", " ", "\u3000", "¨", "›", "ﷺ", "ß", "ς", "Σ", "ø", "ı", "о", "𝐍", "Nord", "1", "-", ".", "\uD800");
const name = fc.oneof(fc.string({ unit: "binary", maxLength: 12 }), fc.string({ unit: "grapheme", maxLength: 12 }), fc.array(odd, { maxLength: 6 }).map((parts) => parts.join("")));

describe("names of any characters", () => {
  it("a name that compares as nothing stands nowhere and is not admissible", () => {
    for (const nothing of ["\uFF9E  ", "\uFF9E", "\u3099", "", "   "]) {
      expect(within(1000, () => standsIn(`Der Kunde ${nothing} will Haken.`, nothing)), JSON.stringify(nothing)).toBe(false);
      expect(within(1000, () => admissible([nothing])), JSON.stringify(nothing)).toBe(false);
    }
  });

  it("looking for one always ends, and finds it where it stands alone", () => {
    fc.assert(
      fc.property(name, name, (wanted, around) => {
        const found = within(2000, () => [standsIn(`${around} ${wanted} ${around}`, wanted), standsIn(around, wanted)]);
        expect(found[0]).toBe(uniqueKey(wanted) !== "");
      }),
      { numRuns: 3000 },
    );
  });

  it("what is admissible can be compared, and reads as no path", () => {
    fc.assert(
      fc.property(fc.array(name, { minLength: 1, maxLength: 3 }), (parts) => {
        if (!within(2000, () => admissible(parts))) return;
        for (const part of parts) {
          expect(uniqueKey(part)).toMatch(/[\p{L}\p{N}]/u);
          expect(part).not.toContain("›");
        }
      }),
      { numRuns: 3000 },
    );
  });
});
