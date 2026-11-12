import { describe, expect, it } from "vitest";
import {
  textPatterns,
} from "../../../src/decision/policy/classify.js";
import { findSecrets } from "../../../src/decision/policy/secrets.js";
import { cpuClock } from "../../support/work-counters.js";

/** The CPU time of the scan for growing text, against a fixed ratio: runs in `timed` (vitest.config.ts). */

describe("linear scan time", () => {
  const SIZE = 200_000;
  const SCALE = 16;
  const ROUNDS = 4;
  const LIMIT = SCALE * 4;
  const scanCpuMs = (text: string): number => {
    const elapsed = cpuClock();
    findSecrets([text]);
    textPatterns(text, 1000);
    return elapsed();
  };
  // V8 counts no regex backtracking, so the growth of the CPU time stands in for it: a text 16 times as
  // long costs about 16 times as much when the scan is linear and 256 times when it is quadratic.
  // The cheapest of several rounds drops collections and the slower cores of the machine.
  it.each<[string, (n: number) => string]>([
    ["no @ (e-mail)", (n) => "a".repeat(n)],
    ["local part, @, label without dot", (n) => "a".repeat(64) + "@" + "b".repeat(n)],
    ["no :// (url credentials)", (n) => "a+".repeat(n / 2)],
    ["many :// with scheme runs", (n) => "a://".repeat(n / 4)],
    ["many @ with local runs", (n) => "a@".repeat(n / 2)],
    ["domain without dot", (n) => "a@" + "b-".repeat(n / 2)],
    ["scheme with long userinfo", (n) => "x://" + "a".repeat(n)],
    ["jwt chain", (n) => "eyJ-".repeat(n / 4)],
    ["digit run with separators", (n) => "1.".repeat(n / 2)],
    ["credential keywords", (n) => "pin ".repeat(n / 4)],
    ["credential keywords with labels and lines", (n) => "Passwort:\n".repeat(n / 10)],
    ["spaced letters after a keyword", (n) => "Passwort " + "a ".repeat(n / 2)],
    ["keyword then punctuation", (n) => "Passwort " + "!".repeat(n)],
    ["soft hyphens", (n) => "Pass\u00ad".repeat(n / 5)],
    ["keyword lines without value", (n) => "Passwort ist\n".repeat(n / 13)],
    ["keyword then spaces", (n) => "Passwort" + " ".repeat(n) + "x"],
    ["dotted word after keyword", (n) => "Passwort " + "ab.".repeat(n / 3)],
    ["typo seeds in one word", (n) => "pasort".repeat(n / 6)],
    ["typo seeds in words", (n) => "Kennwert Ort ".repeat(n / 13)],
    ["key words without value", (n) => "Schlüssel ".repeat(n / 10)],
    ["look-alike digits", (n) => "O1l".repeat(n / 3)],
    ["compound number words", (n) => "neunundachtzig ".repeat(n / 15)],
    ["standalone country codes", (n) => "DE x ".repeat(n / 5)],
    ["keyword then long word", (n) => "Passwort " + "x".repeat(n)],
    ["phone-like run", (n) => "1(".repeat(n / 2)],
    ["IBAN heads with separators", (n) => "DE89_".repeat(n / 5)],
    ["4-character groups", (n) => "AB12 ".repeat(n / 5)],
    ["mixed-script word", (n) => "a\u0430".repeat(n / 2)],
    ["combining marks", (n) => "a\u0301".repeat(n / 2)],
    ["foreign letters", (n) => "\u0431".repeat(n)],
    ["umlaut words with digits", (n) => "ä1 ".repeat(n / 3)],
    ["number words", (n) => "tausend ".repeat(n / 8)],
    ["number words and currency signs", (n) => "tausend € ".repeat(n / 10)],
    ["digit words", (n) => "null ".repeat(n / 5)],
    ["digit words and letters", (n) => "acht x ".repeat(n / 7)],
    ["glued digit words", (n) => "achtneun".repeat(n / 8) + "x"],
    ["spaced single letters", (n) => "a ".repeat(n / 2)],
    ["country codes and digits", (n) => "de89x".repeat(n / 5)],
    ["digit groups between words", (n) => "1234 und ".repeat(n / 9)],
    ["IBAN groups behind long gaps", (n) => ("DE89" + "\t".repeat(50)).repeat(n / 54)],
    ["dash run inside a credential token", (n) => "a-pass" + "-".repeat(n - 16) + "schluessel"],
  ])("scans %s in time linear in the text, up to 200 KB", (_name, make) => {
    const small = make(SIZE / SCALE);
    const large = make(SIZE);
    scanCpuMs(small);
    let smallMs = Infinity;
    let largeMs = Infinity;
    for (let round = 0; round < ROUNDS; round++) {
      smallMs = Math.min(smallMs, scanCpuMs(small));
      largeMs = Math.min(largeMs, scanCpuMs(large));
      if (largeMs / smallMs < LIMIT) break;
    }
    expect(largeMs / smallMs).toBeLessThan(LIMIT);
  });
});
