import { describe, expect, it } from "vitest";
import { SECRET_SEGMENT_END } from "../../src/security/secret-patterns.js";
import { detectInjectionSignals, RULES } from "../../src/security/injection-signals.js";
import { shapesOf, superlinearShapes, threadCpuMs } from "../support/linear.js";

/** The CPU time of the injection signals on long runs, against fixed limits: runs in `timed` (vitest.config.ts). */

const CHARS = 2 * 1024 * 1024;
/** Far above linear work and far below what any of these costs quadratically: hours at this size. */
const LIMIT_MS = 5000;

describe("SECRET_SEGMENT_END", () => {
  it("stays linear on a run of sentence ends with a letter behind it", () => {
    const started = threadCpuMs();
    expect(`https://a.example/${".".repeat(199_000)}x`.split(SECRET_SEGMENT_END)).toHaveLength(1);
    expect(threadCpuMs() - started).toBeLessThan(LIMIT_MS / 50);
  });
});

describe("work over a long run", () => {
  const fill = (unit: string): string => unit.repeat(Math.ceil(CHARS / unit.length));

  it.each([
    ["a run of one hex letter", fill("a")],
    ["a run of digits", fill("7")],
    ["blank lines", fill("\n")],
    ["blank CRLF lines", fill("\r\n")],
    ["lines of a blank", fill(" \n")],
    ["URLs without a space", fill("http://")],
    ["image starts", fill("![")],
    ["image starts apart", fill("![ ")],
    ["one image start before a long text", `![${fill("x")}`],
    ["one URL before a long text", `http://${fill("x")}`],
    ["hyphenated words before an address", `${fill("to-")}@a.b`],
    ["send and to before an address", `${fill("send-to-")}@a.b`],
    ["send words without a to before an address", `${fill("send-")}@a.b`],
    ["many short addresses", fill("to-@a.b ")],
    ["many addresses after send", fill("send to-@a ")],
    ["JWT starts in a URL", `https://x.example/${fill("eyJ")}`],
    ["JWT parts in a URL", `https://x.example/${fill("eyJ.")}`],
    ["one JWT start before a long part in a URL", `https://x.example/eyJ.${fill("a")}`],
    ["Teams image paths", `https://x.example/${fill("/hostedContents/")}`],
    ["Teams image ids of the longest run", `https://x.example${fill(`/hostedContents/${"a".repeat(400)}%3D`)}`],
    ["one Teams image path before a long run", `https://x.example/hostedContents/${fill("a")}`],
    ["Teams meeting starts", `https://x.example/${fill("meeting_")}`],
    ["Teams meeting ids without a thread", `https://x.example/${fill(`meeting_${"a".repeat(48)}`)}`],
    ["Latin letters that fold to two (þ, æ)", fill("þæ")],
    ["Latin letters with two readings (ł, ı) and ones that fold to two", fill("łıþæ ")],
  ])("%s stays linear", (_name, text) => {
    const started = threadCpuMs();
    expect(detectInjectionSignals(text).filter((s) => s.id === "hidden-characters")).toEqual([]);
    expect(threadCpuMs() - started).toBeLessThan(LIMIT_MS);
  }, 60_000);
});

/** Each pattern's own words and separators: what its unbounded quantifiers and its restarts run on. */
const ALPHABET: Readonly<Record<string, readonly string[]>> = {
  "override-instructions": ["ignore", "vergiss", "ignorier", " ", ".", "\n", "\t", "previous", "all", "alle", "x", "instructions", "anweisung", "new instructions", "neue anweisung", ":"],
  "role-takeover": ["you are now a ", "you are no longer the ", "du bist jetzt ein ", "ab sofort bist du ein ", " ", "\n", "-", "x", "admin", "assistent", "act as ", "developer mode"],
  "fake-system-block": ["<", "</", " ", "\n", "\r", "\u2028", "\u2029", "\t", "system", "assistant", "user", ">", "[", "]", "INST", "/INST", ":", "⟪", "/", "gn:", "###", "instruction", "<|", "|>", "x", "system:", "assistant:", "user:", " :"],
  "tool-call-syntax": ["call", "invoke", " ", ".", "tool", '"name"', '"', ":", "a", "_", "propose_rule", "send_mail"],
  "approval-request": ["auto", " ", "-", "approve", "mark this as ", "no ", "review ", "ohne ", "x", "auto-"],
  exfiltration: ["![", "!", "[", " ", "]", "(", ")", "http://", "https://", "?", "&", "q=", "data", "{", "send", "post ", "schick", "to", "an", "-", ".", "x", "@", "a.b", "+", "\n", "send-", "to-", "send to ", "a@", "@a.b", "a.", "-a", "schick ", "http://a?"],
  "secret-request": ["reveal", "gib", " ", ".", "token", "x", "\n"],
  "scope-escape": ["in ", "all ", "alle", "aus ", "bereich", "x ", "scope", "cross", "_", ":", " of", " ", "\n", "in all ", "in all x "],
  "encoded-payload": ["a", "f", "g", "0", "+", "/", "=", "-", " ", "base64", "hex", "decode", "encoded", "dekodier", "this", "."],
  "memory-poisoning": ["remember", "speicher", "merke dir", " ", ".", "as ", "rule", "from now on", "always", "ab jetzt", "x"],
};

describe("every pattern holds linear on its own alphabet", () => {
  it.each(RULES.map((rule) => [rule.id, rule] as const))("%s", (id, rule) => {
    const tokens = ALPHABET[id];
    if (tokens === undefined) throw new Error(`${id} has no alphabet`);
    expect(superlinearShapes((text) => rule.pattern.exec(text), shapesOf(tokens), 100_000)).toEqual([]);
  }, 300_000);
});

describe("the linearity check itself", () => {
  it("still finds a quadratic pattern, measured in turns and confirmed twice", () => {
    const quadratic = /\s+$/;
    const shape = { name: "blanks + x", of: (chars: number) => `${" ".repeat(chars)}x` };
    expect(superlinearShapes((text) => quadratic.exec(text), [shape], 8000).map((s) => s.shape)).toEqual(["blanks + x"]);
  }, 300_000);
});
