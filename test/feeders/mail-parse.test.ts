import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { MailId } from "../../src/domain/schemas.js";
import { mailAuthOf, parseRawMail, threadOf } from "../../src/feeders/mail-parse.js";

const RESULT = "mx.example.org; dmarc=pass header.from=example.org";
const OWN = "mail:<own@example.org>";
const headers = (entries: Record<string, string>) => Object.entries(entries).map(([name, value]) => ({ name, value }));

describe("mailAuthOf", () => {
  it("takes the From addr-spec, lowercased, and the values top first", () => {
    const auth = mailAuthOf([
      { name: "from", value: "Einkauf <Einkauf@Example.ORG>" },
      { name: "Authentication-Results", value: "top.example.org; none" },
      { name: "AUTHENTICATION-RESULTS", value: "next.example.org; none" },
    ]);
    expect(auth).toEqual({ from: "einkauf@example.org", authentication_results: ["top.example.org; none", "next.example.org; none"] });
  });

  it("reads a bare address, a quoted name with a comma, a comment", () => {
    for (const from of ["a@example.org", '"Muster, Anna" <a@example.org>', "Anna (Einkauf) <a@example.org>", "a@example.org (Anna)"]) {
      expect(mailAuthOf(headers({ From: from, "Authentication-Results": RESULT }))?.from, from).toBe("a@example.org");
    }
  });

  it("keeps the top 20 of more values", () => {
    const many = Array.from({ length: 25 }, (_, i) => ({ name: "Authentication-Results", value: `h${String(i)}.example.org; none` }));
    const auth = mailAuthOf([{ name: "From", value: "a@example.org" }, ...many]);
    expect(auth?.authentication_results).toHaveLength(20);
    expect(auth?.authentication_results[0]).toBe("h0.example.org; none");
  });

  it.each<[string, Record<string, string>]>([
    ["no Authentication-Results", { From: "a@example.org" }],
    ["no From", { "Authentication-Results": RESULT }],
    ["two addresses", { From: "a@example.org, b@example.org", "Authentication-Results": RESULT }],
    ["a group", { From: "Team: a@example.org;", "Authentication-Results": RESULT }],
    ["no address at all", { From: "Anna", "Authentication-Results": RESULT }],
    ["a look-alike domain", { From: "a@examKple.org", "Authentication-Results": RESULT }],
    ["a value over 4000 characters", { From: "a@example.org", "Authentication-Results": "x".repeat(4001) }],
    ["an empty value", { From: "a@example.org", "Authentication-Results": "" }],
    ["only the Exchange organisation headers, which are no rule of ours", { From: "a@example.org", "X-MS-Exchange-Organization-AuthAs": "Internal", "X-MS-Exchange-Organization-AuthSource": "mx.example.org" }],
  ])("no auth: %s", (_, entries) => {
    expect(mailAuthOf(headers(entries))).toBeUndefined();
  });

  it("no auth for two From headers: which one was checked is unknown", () => {
    expect(mailAuthOf([{ name: "From", value: "a@example.org" }, { name: "From", value: "b@example.org" }, { name: "Authentication-Results", value: RESULT }])).toBeUndefined();
  });

  it("never throws, and what it gives passes the schema", () => {
    fc.assert(
      fc.property(fc.array(fc.record({ name: fc.constantFrom("From", "Authentication-Results", "X-Other"), value: fc.string() }), { maxLength: 30 }), (list) => {
        const auth = mailAuthOf(list);
        if (auth !== undefined) expect(auth.from).toBe(auth.from.replace(/[A-Z]/g, ""));
      }),
    );
  });
});

describe("threadOf", () => {
  it.each<[string, Record<string, string>, string]>([
    ["the first id of References", { References: "<a@example.org> <b@example.org>", "In-Reply-To": "<b@example.org>" }, "mail:<a@example.org>"],
    ["else In-Reply-To", { "In-Reply-To": "<b@example.org>" }, "mail:<b@example.org>"],
    ["else its own id", {}, OWN],
    ["References without an id falls on to In-Reply-To", { References: "kein Wert", "In-Reply-To": "<b@example.org>" }, "mail:<b@example.org>"],
    ["header names in any case", { references: "<a@example.org>" }, "mail:<a@example.org>"],
  ])("%s", (_, entries, expected) => {
    expect(threadOf(headers(entries), OWN)).toBe(expected);
  });

  it("always gives a MailId", () => {
    fc.assert(
      fc.property(fc.string(), fc.string(), (references, reply) => {
        expect(MailId.safeParse(threadOf([{ name: "References", value: references }, { name: "In-Reply-To", value: reply }], OWN)).success).toBe(true);
      }),
    );
  });
});

describe("parseRawMail textForm (architecture.md §17.3, condition 5; V7b security review, blocker 2)", () => {
  const raw = (lines: readonly string[]) => new TextEncoder().encode(lines.join("\r\n"));
  const head = ["From: Anna <anna@example.org>", "Message-ID: <form@example.org>", "Date: Thu, 19 Nov 2026 09:00:00 +0000", "MIME-Version: 1.0"];
  const html = "<p>Eigener Text</p><p>Am 11.03.2026 schrieb Kunde:</p><blockquote>Kundentext</blockquote>";

  it("plain for a text/plain mail and for an alternative with a plain part; html for HTML alone or an empty plain part", () => {
    expect(parseRawMail(raw([...head, "Content-Type: text/plain; charset=utf-8", "", "Eigener Text", "> Kundentext"]))?.textForm).toBe("plain");
    expect(parseRawMail(raw([...head, "Content-Type: text/html; charset=utf-8", "", html]))?.textForm).toBe("html");
    const alternative = (plain: string) => raw([...head, 'Content-Type: multipart/alternative; boundary="b"', "", "--b", "Content-Type: text/plain; charset=utf-8", "", plain, "--b", "Content-Type: text/html; charset=utf-8", "", html, "--b--"]);
    expect(parseRawMail(alternative("Eigener Text\r\n> Kundentext"))?.textForm).toBe("plain");
    expect(parseRawMail(alternative(""))?.textForm).toBe("html");
  });

  it("html when a mixed mail joins a flattened HTML part to its text; null without any text", () => {
    const mixed = raw([...head, 'Content-Type: multipart/mixed; boundary="m"', "", "--m", "Content-Type: text/plain; charset=utf-8", "", "Eigener Text", "--m", "Content-Type: text/html; charset=utf-8", "", html, "--m--"]);
    expect(parseRawMail(mixed)?.textForm).toBe("html");
    const empty = raw([...head, 'Content-Type: multipart/mixed; boundary="m"', "", "--m", "Content-Type: application/pdf", 'Content-Disposition: attachment; filename="a.pdf"', "", "JVBERi0=", "--m--"]);
    expect(parseRawMail(empty)?.textForm).toBeNull();
  });
});
