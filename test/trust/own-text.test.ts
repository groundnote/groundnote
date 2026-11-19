import { describe, expect, it } from "vitest";
import { ownText } from "../../src/trust/own-text.js";

// architecture.md §17.3, condition 5: the operator's own text ends at the first reply or forward marker. Invented mails.

const OWN = "Ab sofort liefern wir schwarze Haken nur noch einzeln verpackt aus.\nViele Grüße\nAnna";

describe("ownText", () => {
  it("keeps a mail without a marker whole", () => {
    expect(ownText(OWN)).toBe(OWN);
  });

  it.each([
    ["a quoted line", "> Bitte liefern Sie die Haken im Sammelkarton."],
    ["an indented quoted line", "   > Bitte im Sammelkarton."],
    ["Outlook's original message line", "-----Original Message-----\nFrom: Kunde <kunde@kunde.example>"],
    ["its German form", "-----Ursprüngliche Nachricht-----"],
    ["a From header block", "From: Kunde <kunde@kunde.example>\nSent: Wednesday"],
    ["a Von header block", "Von: Kunde <kunde@kunde.example>\nGesendet: Mittwoch"],
    ["an English attribution", "On Wed, 11 Mar 2026 at 10:00, Kunde <kunde@kunde.example> wrote:"],
    ["an attribution wrapped onto two lines", "On Wed, 11 Mar 2026 at 10:00, Kunde <kunde@kunde.example>\nwrote:"],
    ["a German attribution", "Am 11.03.2026 um 10:00 schrieb Kunde <kunde@kunde.example>:"],
    ["Gmail's forward line", "---------- Forwarded message ---------"],
    ["its German form", "---------- Weitergeleitete Nachricht ----------"],
    ["Apple Mail's forward line", "Begin forwarded message:"],
    ["its German form", "Anfang der weitergeleiteten Nachricht:"],
  ])("cuts at %s", (_, quoted) => {
    expect(ownText(`${OWN}\n\n${quoted}\nBitte liefern Sie die Haken künftig im Sammelkarton.`)).toBe(`${OWN}\n`);
  });

  it("cuts at the first marker, so text between two quotes is not own text", () => {
    expect(ownText(`${OWN}\n> Zitat eins\nMeine Antwort darunter\n> Zitat zwei`)).toBe(OWN);
  });

  it("does not cut at a sentence that only mentions a sender or a start", () => {
    const text = `${OWN}\nOn Monday we ship.\nAm Montag liefern wir.\nThe From field stays empty.`;
    expect(ownText(text)).toBe(text);
  });

  it("reads CRLF line ends like LF", () => {
    expect(ownText("Eigener Text\r\n> Zitat")).toBe("Eigener Text");
  });
});
