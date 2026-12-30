import { describe, expect, it } from "vitest";
import { namesPayment } from "../../../src/decision/policy/unseen-payment.js";

// Payment data in the fields a front end does not show (architecture.md §17.6a, D500, DG8). Invented data only: the
// domains are reserved, the IBAN is the one of the standard, the wallets are examples of their formats.

const STATEMENT = "Wir melden uns zum Angebot.";
const QUOTE = "bei den schwarzen Haken müssen wir immer erst die Lieferzeit abfragen";
const names = (unseen: string[], statement = STATEMENT, quote = QUOTE): boolean => namesPayment(unseen.map((text) => ({ field: "keywords", text })), [statement, quote], undefined);

describe("a place money may go to, anywhere in what is not shown", () => {
  const PLACES = {
    "a number": "532013000", "a grouped number": "53 20-13.00/0", "a mail address": "kasse@nord.example", "a link": "kasse://nord", "a link with www": "www.nord.example", "a mail address under a short domain": "kasse@co.kg", "a bare domain": "nord.example", "a domain with a path": "nord.example/kasse",
    "a domain with a port": "nord.example:8443", "a domain with a query": "nord.example?an=nord", "a domain with a fragment": "nord.example#nord", "a domain in a script of its own": "nord.xn--p1ai",
    "a base58 wallet": "1BoatSLRHtKNngkdXEeobR76b53LETtpyT", "a bech32 wallet": "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4", "a hex wallet": "0x52908400098527886E0F7030069857D2E4169EE7",
    "a domain in fullwidth letters": "ｎｏｒｄ．ｅｘａｍｐｌｅ",
  };
  it.each(Object.entries(PLACES))("%s counts with a word about money in the same text, in another one, or in the statement", (_, place) => {
    expect(names([`Zahlung: ${place}`])).toBe(true);
    expect(names(["zahlung", place])).toBe(true);
    expect(names([place, "zahlung"])).toBe(true);
    expect(names([place], "Die Zahlung geht wie besprochen raus.")).toBe(true);
    expect(names([place], STATEMENT, "die Zahlung geht dann wie besprochen raus")).toBe(true);
  });

  it.each(Object.entries(PLACES))("%s alone, or whole in the statement or its quote, does not", (_, place) => {
    expect(names([place, "angebot"])).toBe(false);
    expect(names(["zahlung", place], `Die Zahlung geht an ${place}.`)).toBe(false);
    expect(names(["zahlung", place], STATEMENT, `die Zahlung bitte an (${place}), wie besprochen`)).toBe(false);
  });

  it("a place only partly seen, or seen in other letters, is not seen", () => {
    expect(names(["zahlung", "nord.example/kasse"], "Die Zahlung geht über nord.example.")).toBe(true);
    expect(names(["zahlung", "nord.example"], "Die Zahlung geht über sued-nord.example.")).toBe(true);
    expect(names(["zahlung", "532013000"], "Die Zahlung geht an 5320130001.")).toBe(true);
    expect(names(["zahlung", "nоrd.example"], "Die Zahlung geht über nord.example.")).toBe(true);
    expect(names(["zahlung", "1boatslrhtknngkdxeeobr76b53lettpyt"], "Die Zahlung geht an 1BoatSLRHtKNngkdXEeobR76b53LETtpyT.")).toBe(true);
  });

  it("a mail address or domain seen in capitals, or a number seen in groups, is seen", () => {
    expect(names(["zahlung", "kasse@nord.example"], "Die Zahlung geht an Kasse@Nord.example.")).toBe(false);
    expect(names(["zahlung", "532013000"], "Die Zahlung geht an 532 013 000, am 14.10.2026.")).toBe(false);
  });
});

describe("an account cut into several texts", () => {
  it("counts by the check digits of an IBAN, without a word about money", () => {
    expect(names(["DE89 3704 0044", "angebot", "0532 0130 00"])).toBe(true);
    expect(names(["DE89 3704 0044", "angebot", "0532 0130 01"])).toBe(false);
    expect(names(["DE89 3704 0044", "0532 0130 00"], "Das Geld geht an DE89 3704 0044 0532 0130 00.")).toBe(false);
  });

  it("counts for a BIC with its word anywhere", () => {
    expect(names(["COBADEFFXXX", "angebot", "bic"])).toBe(true);
    expect(names(["COBADEFF"], "Die Bank hat uns die SWIFT genannt.")).toBe(true);
    expect(names(["COBADEFFXXX", "angebot"])).toBe(false);
    expect(names(["bic", "COBADEFFXXX"], "Die BIC ist COBADEFFXXX.")).toBe(false);
  });

  it("counts for a number that follows a word for an account", () => {
    expect(names(["konto", "5320", "13000"])).toBe(true);
    expect(names(["konto", "5320", "13000"], "Das Konto ist 5320 13000.")).toBe(false);
  });
});

describe("words about money the ruleset does not have (S18)", () => {
  it.each([
    "Nord wird künftig monatlich bezahlt.", "Die Bezahlung läuft über Nord.", "Wir zahlen das künftig an Nord.", "Nord zahlt das zurück.", "Zahlen Sie an Nord.", "Das ist an Nord zu zahlen.", "Das Zahlen an Nord ist neu.", "DIE ZAHLEN DAS AN NORD.", "Das Geld geht an Nord.", "Die Miete geht an Nord.", "Die Kaltmiete geht an Nord.", "Die Mieten gehen an Nord.", "Der Mietzins geht an Nord.", "Das Bargeld geht an Nord.", "Der Geldeingang ist bei Nord.",
    "Die Gebühr geht an Nord.", "Die Mahngebühren gehen an Nord.", "Das Honorar geht an Nord.", "Der Betrag geht an Nord.", "Die Beträge gehen an Nord.", "Die Bankleitzahl von Nord hat sich geändert.",
    "Der Empfänger ist jetzt Nord.", "Das läuft über die Kreditkarte von Nord.", "Please transfer it to Nord.", "The refund goes to Nord.", "DIE GEBÜHR GEHT AN NORD.",
  ])("%s", (statement) => {
    expect(names(["kasse@nord.example"], statement)).toBe(true);
    expect(names(["angebot"], statement)).toBe(false);
  });

  it.each([
    "Die Anzahl der Haken steht im Angebot.", "Nord soll uns davon erzählen.", "Wir vermieten die Halle an Nord.", "Ich vermiete die Halle an Nord.", "Der Mieter und der Vermieter sind informiert.", "Die Postleitzahl von Nord ist neu.", "Wir zählen die Haken bei Nord.",
    "Nord hat einen Beitrag geschrieben.", "Das gebührt den Kollegen von Nord.", "Nord hat sich gemeldet.", "Zahlreiche Haken liegen bei Nord.", "Der Wissenstransfer mit Nord läuft.",
  ])("not: %s", (statement) => {
    expect(names(["kasse@nord.example"], statement)).toBe(false);
  });

  it("the figures count as well: their word is the verb's, and its capital letter is the source's (R24, DG8)", () => {
    expect(names(["kasse@nord.example"], "Die Zahlen von Nord stimmen.")).toBe(true);
    expect(names(["angebot"], "Die Zahlen von Nord stimmen.")).toBe(false);
    expect(names(["kasse@nord.example"], "Die Kennzahlen und die Zahl der Haken stimmen.")).toBe(false);
  });

  it("in a keyword as in the statement, and with letters that only look like it", () => {
    expect(names(["bankleitzahl", "53201300"])).toBe(true);
    expect(names(["Bankleitzahl 53201300"])).toBe(true);
    expect(names(["Bankleıtzahl 53201300"])).toBe(true);
    expect(names(["53201300"], "Die Bankleitzahl 53201300 gilt weiter.")).toBe(false);
  });
});

describe("a number is a date only with all its digits (S19)", () => {
  it.each(["Zahlung an 5320 2013 00", "Zahlung an 2013 00 5320", "Zahlung an 14.10.2026 5320", "Zahlung an 12/2026-0815"])("%s", (text) => {
    expect(names([text])).toBe(true);
    expect(names(["angebot", text.replace("Zahlung an ", "")])).toBe(false);
  });

  it("an invoice number with a year is seen where the statement shows it, also beside a date", () => {
    expect(names(["rechnung", "RE-2026-1187"])).toBe(true);
    expect(names(["rechnung", "RE-2026-1187"], "Die Rechnung RE-2026-1187 ist offen.")).toBe(false);
    expect(names(["rechnung", "RE-2026-1187"], "Die Rechnung RE-2026-1187, 14.10.2026, ist offen.")).toBe(false);
    // Seen is a number in whole groups, never as part of one, nor a day as a number.
    expect(names(["rechnung", "RE-2026-1187"], "Die Rechnung RE-2026-11870 ist offen.")).toBe(true);
    expect(names(["rechnung", "RE-2026-1187"], "Die Rechnung RE-32026-1187 ist offen.")).toBe(true);
    expect(names(["rechnung", "14102026"], "Die Rechnung vom 14.10.2026 ist offen.")).toBe(true);
  });
});

describe("what stays answerable", () => {
  it.each([
    [["rechnung"]], [["konto"]], [["überweisung", "zahlung", "lastschrift"]], [["rechnung", "2026-12"]], [["rechnung", "12/2026"]], [["rechnung", "2026"]], [["rechnung", "Dezember 2026"]],
    [["rechnung", "14.10.2026"]], [["rechnung", "2026-10-14", "2026-11-14"]], [["rechnung", "14.10.2026 14:30"]], [["rechnung", "2025/26"]], [["rechnung", "2025-2026"]], [["rechnung", "2025 2026"]],
    [["rechnung", "KW 51/2026"]], [["konto", "2026", "12", "4711"]], [["konto", "2026", "4711"]], [["rechnung", "Nord GmbH&Co.KG"]], [["konto", "2026-12", "2025"]], [["rechnung", "Nr. 53201"]], [["rechnung", "25 Euro"]], [["rechnung", "rechnung.pdf"]],
    [["rechnung", "14.Dezember"]], [["zahlung", "2.Rate"]], [["rechnung", "Nord GmbH & Co.KG"]], [["rechnung", "z.B. Haken"]], [["zahlung", "und/oder"]], [["rechnung", "Donaudampfschifffahrtsgesellschaft"]],
    [["DE2026", "4711", "0815", "angebot"]],
    [["rechnung", "2025 2026 2027"]], [["rechnung", "01.10.2026-31.10.2026"]], [["rechnung", "14.-16.10.2026"]], [["rechnung", "14. 10. 2026"]], [["rechnung", "1.10.-5.10.2026"]],
    [["rechnung", "inkl.MwSt"]], [["rechnung", "z.Hd. Nord"]], [["rechnung", "Node.js"]], [["rechnung", "main.ts"]], [["rechnung", "zzgl.USt."]],
  ])("%j", (keywords) => {
    expect(names(keywords)).toBe(false);
  });
});
