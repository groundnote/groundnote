import { describe, expect, it } from "vitest";
import { ApprovalConfig, effectivePolicy } from "../../../src/config/approval.js";
import { parseConfig } from "../../../src/config/file.js";
import { classifyFacts, type SourceFacts } from "../../../src/decision/policy/classify.js";
import { oneOffAnchor } from "../../../src/decision/policy/one-off.js";
import { resolve } from "../../../src/decision/policy/resolve.js";
import { ProposalRequest } from "../../../src/domain/proposal-schemas.js";
import { validConfig } from "../../support/config.js";
import { superlinearShapes } from "../../support/linear.js";

/** Practice test 2, Q6: an arrangement for once is a review reason of its own (ruleset r11). */

describe("oneOffAnchor: a near time anchor in a rule or note", () => {
  it.each([
    ["Diese Woche die schwarzen Haken nachbestellen.", "week"],
    ["Nächste Woche fällt die Lieferung aus.", "week"],
    ["Heute bitte die Kartons zählen.", "relative-day"],
    ["Morgen kommt der Gutachter um neun.", "tomorrow-de"],
    ["Übermorgen ist das Lager zu.", "relative-day"],
    ["Am Freitag die Halle 3 räumen.", "weekday"],
    ["Lieferung am 12.03.2026 bestätigen.", "date-numeric"],
    ["Termin am 12.3. absagen.", "date-numeric"],
    ["Bis auf Weiteres gilt: am 2026-03-12 bleibt das Tor zu.", "date-iso"],
    ["Am 12. März kommt der Kran.", "date-day-month"],
    ["This week order the black hooks first.", "week"],
    ["Send the pallets out tomorrow.", "relative-day"],
    ["On Monday the warehouse opens late.", "weekday"],
    ["Ship the order on March 12th.", "date-month-day"],
    ["The crane arrives on 12 March.", "date-day-month"],
    ["Ship the pallets on 12 May.", "date-day-month"],
    ["Bitte morgen die Kartons zählen.", "tomorrow-de"],
    ["Bestellung 48213 vom 12.03.2026 geht an das Lager Nord.", "date-numeric"],
    ["Die Rechnung von heute bitte bezahlen.", "relative-day"],
    ["Morgen bis 12 Uhr die Paletten abholen.", "tomorrow-de"],
    ["Send the pallets tomorrow to Anna in the north hall.", "relative-day"],
    ["Heute - bitte die Kartons zählen.", "relative-day"],
    ["H\u0435ute die Haken nachbestellen.", "relative-day"],
    ["Im Jänner die Inventur vorziehen: am 12. Jänner.", "date-day-month"],
  ])("finds %s", (statement, id) => {
    expect(oneOffAnchor("rule", statement)).toBe(id);
    expect(oneOffAnchor("note", statement)).toBe(id);
  });

  it.each([
    "Vor Bestellungen schwarzer Haken die Lieferzeit abfragen.",
    "Ab 1.12.2026 gilt der neue Preis für Haken.",
    "Seit dem 01.03.2026 laufen Bestellungen über das Postfach Einkauf.",
    "Bis 31.12. gilt der Winterrabatt für Stammkunden.",
    "Ab nächster Woche liefert nur noch Spedition Nord.",
    "Ab morgen gilt die neue Torregel.",
    "Jeden Morgen die Temperatur im Lager prüfen.",
    "Montags wird die Inventur gemacht.",
    "From next week on, invoices go to the new address.",
    "Starting on Monday, the late shift opens the gate.",
    "Until March 31 the winter discount applies.",
    "Since 2026-03-01 orders go through the purchasing inbox.",
    "As of 1 April the new price applies.",
    "Effective tomorrow, visitors sign in at the gate.",
    "Every Monday count the pallets.",
    "Version 1.2.3 des Tools verwenden.",
    "Jeden Montag morgen findet das Teammeeting statt.",
    "Am frühen Morgen wird die Halle geöffnet.",
    "Wir liefern immer am Montag aus.",
    "Der Preis gilt vom 1.12. bis 31.12.",
    "Vom 1. März – 31. März gilt der Frühjahrsrabatt.",
    "The winter rate applies from 1 December to 31 March.",
    "Only 1 may be returned per order.",
  ])("leaves %s alone: no anchor, or only a bound of a lasting validity", (statement) => {
    expect(oneOffAnchor("rule", statement)).toBeNull();
  });

  it("looks at rules and notes only: a fact or an event names its date by nature", () => {
    expect(oneOffAnchor("fact", "Diese Woche die Haken nachbestellen.")).toBeNull();
    expect(oneOffAnchor("event", "Am 12.03.2026 kam der Kran.")).toBeNull();
  });

  it("stays linear on long runs of the parts its patterns are built from", () => {
    const shapes = ["am ", "jeden ", " ", "1.", "12.", "ab ", "morgen", "2026-03-", "diese ", "12 "].map((unit) => ({
      name: JSON.stringify(unit),
      of: (chars: number) => unit.repeat(Math.ceil(chars / unit.length)).slice(0, chars),
    }));
    expect(superlinearShapes((text) => oneOffAnchor("rule", text), shapes, 50_000)).toEqual([]);
  }, 300_000);
});

describe("one-off in classification and resolution", () => {
  const config = parseConfig({ ...validConfig(), approval: { mode: "autonomous", internal_senders: ["example.org"], authserv_ids: ["mx.example.org"] } });
  const approval = ApprovalConfig.parse({ mode: "autonomous", internal_senders: ["example.org"], authserv_ids: ["mx.example.org"] });
  const internal: SourceFacts = {
    sender: { kind: "mail", feeder: "service:1", auth: { from: "a@example.org", authenticationResults: ["mx.example.org; dmarc=pass header.from=example.org"] } },
    texts: [],
    hasUnreadableAttachment: false,
  };
  const request = (statement: string): ProposalRequest =>
    ProposalRequest.parse({
      scope: "acme",
      kind: "rule",
      statement,
      source: { kind: "mail", id: "mail:<abc@example.org>", quote: "Bitte genau so machen, wie besprochen.", link: null },
      said_at: "2026-03-12T09:00:00Z",
      speaker: null,
      relations: [],
      keywords: [],
      valid_from: "2026-03-12",
      supersedes: null,
    }) as ProposalRequest;
  const outcome = (statement: string) => {
    const classification = classifyFacts(request(statement), internal, [], approval);
    return { classification, resolution: resolve(classification, effectivePolicy(config, "acme"), false) };
  };

  it("holds a one-off for a person in mode autonomous, with the reason one-off and the anchor among the patterns", () => {
    const { classification, resolution } = outcome("Diese Woche die schwarzen Haken nachbestellen.");
    expect(classification.exceptions).toEqual(["one-off"]);
    expect(classification.patterns).toContain("one-off:week@P");
    expect(resolution).toMatchObject({ outcome: "review", reasons: ["one-off"], basis: "exception:one-off" });
  });

  it("adopts the lasting rule with a start date on its own", () => {
    const { classification, resolution } = outcome("Ab 1.12.2026 gilt der neue Preis für Haken.");
    expect(classification.exceptions).toEqual([]);
    expect(resolution.outcome).toBe("auto");
  });
});
