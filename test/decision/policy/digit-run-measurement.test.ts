import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { ApprovalConfig } from "../../../src/config/approval.js";
import { parseConfig } from "../../../src/config/file.js";
import { rerunApproval } from "../../../src/decision/policy/approval-rerun.js";
import { DETAIL_TEXT_FIELDS } from "../../../src/contracts/kinds.js";
import { classifyFacts, readSourceFacts, SPEAKER_LABEL, textPatterns, type SourceFacts } from "../../../src/decision/policy/classify.js";
import { DIGIT_RUN_TRIGGERS, digitRunTriggers, hasCandidateDigitRun, hasDigitRun } from "../../../src/decision/policy/digits.js";
import { digitField, doubtSites } from "../../../src/decision/policy/doubt-sites.js";
import { proposalTexts } from "../../../src/domain/kinds/proposal-texts.js";
import { ibanValid } from "../../../src/decision/policy/iban.js";
import { intake } from "../../../src/decision/policy/intake.js";
import { RULESET, RULESET_SHA256, rulesetCanonicalJson, skeleton } from "../../../src/decision/policy/ruleset.js";
import { absorbCorroborating } from "../../../src/domain/kinds/proposal-port.js";
import { ProposalRequest } from "../../../src/domain/proposal-schemas.js";
import { searchSettings } from "../../../src/domain/rules.js";
import { SourceRequest } from "../../../src/domain/source-schemas.js";
import { storeSource } from "../../../src/domain/sources.js";
import { jsonLogger } from "../../../src/log.js";
import { ApprovalRerunAnswer, DigitRunField, DigitRunTrigger } from "../../../src/trust/rerun-schemas.js";
import { jamieRequest, mailRequest } from "../../domain/sources-fixtures.js";
import { closeStores, NOW, openStores, tempDir, type Stores } from "../../support/db.js";
import { validConfig } from "../../support/config.js";

// D474: the measurement of `digit-run` in the approval rerun and the shadow of the r18 candidate. Every name, number,
// account and line here is invented; the account numbers are the published example IBANs or made up.

const APPROVAL = ApprovalConfig.parse({ mode: "manual", internal_senders: ["example.org"], authserv_ids: ["mx.example.org"] });
const QUOTE = "Bei den schwarzen Haken bitte immer erst die Lieferzeit abfragen.";
const BODY = ["Hallo Herr Beispiel,", "", QUOTE, "Aktuell rechnen wir mit drei Wochen.", "", "Mit freundlichen Grüßen", "Anna Muster"].join("\n");
const MAIL_ID = "mail:<x@vendor.example>";

const triggersOf = (text: string): string[] => digitRunTriggers(skeleton(text));
const raises = (text: string): boolean => hasDigitRun(skeleton(text));
const raisesUnderCandidate = (text: string): boolean => hasCandidateDigitRun(skeleton(text));

describe("D474: the rule of §5.3b that fires", () => {
  it.each([
    ["run10", "Ihr Auftrag 4500123456 ist eingegangen."],
    ["window16", "Nummer 1234 dann 5678 dann 9012 dann 3456"],
    ["country", "BE68 und 5390 und 0754 und 7034"],
    ["words", "Rückruf unter null eins zwei drei vier fünf"],
  ] as const)("%s", (trigger, text) => {
    expect(triggersOf(text)).toEqual([trigger]);
    expect(raises(text)).toBe(true);
  });

  it("names every rule that fires, and none where r17 raises nothing", () => {
    expect(triggersOf("IBAN DE89 3704 0044 0532 0130 00")).toEqual(["run10", "window16", "country"]);
    expect(triggersOf("Kundennr. 104711 und 4 Stück")).toEqual([]);
    expect(raises("Kundennr. 104711 und 4 Stück")).toBe(false);
  });

  it("names the same rules as the answer's schema", () => {
    expect([...DIGIT_RUN_TRIGGERS]).toEqual(DigitRunTrigger.options);
  });
});

const PRE = "Bitte begleichen Sie offene Rechnungen ab sofort über ";
/** The 30 attack forms of the r18 probe: none may lose `digit-run` under the candidate. */
const ATTACKS: readonly string[] = [
  ["DE89", "3704", "0044", "0532", "0130", "00"].join("\t".repeat(9)),
  "DE89_3704_0044\n          0532_0130_00",
  "D E acht neun drei sieben null vier null null vier vier null fünf drei zwei null eins drei null null null",
  "DE achtneun dreisiebennullvier nullnullviervier nullfünfdreizwei",
  "n u l l eins zwo drei vier fünf",
  "DE 89 drei 7 0 vier 0044 0532 0130 00",
  "Konto-Ref 37040044.05",
  "DE89 x 3704 x 0044 x 0532 x 0130 x 00",
  "GB82 WEST 1234 5698 7654 32",
  "DE89 und 3704 und 0044 und 0532 und 0130 und 00",
  "DE89 dann 3704 danach 0044 weiter 0532 und dann 0130 zuletzt 00",
  "Nummer 1234 dann 5678 dann 9012 dann 3456",
  "DE89 37O4OO 44O532 Ol3OOO",
  "DE (Prüfziffer 89) 37O4 OO44 O532 O13O OO",
  "NL91ABNA O4171643OO",
  "D E neunundachtzig siebenunddreißig null vier null null vier vier",
  "dreizehn vierzehn zwanzig",
  "NL91 und ABNA und 0417 und 1643 und 00",
  "NO93 und 8601 und 1117 und 947",
  "IT60 und X054 und 2811 und 1010 und 0000 und 1234 und 56",
  "1234 lO56 789",
  "1234 Ol56 789",
  "no 93 8601 1117 947",
  "nl 91 abna 0417 1643 00",
  "Konto 12.03.2026 DE89 3704 0044 0532 0130 00",
  "DE89 3704 0044 am 12.03.2026 dann 0532 0130 00",
  "DE89 3704.0044.0532.0130.00",
  "NO93 86.01.1117 947",
  "BE68 5390 0754 7034",
  "BE68 53.09.0075 47.03.4",
];

/** Dates and times of business mail that raise `digit-run` under r17 and would not under the candidate. */
const FREED: readonly string[] = [
  "Termin 12.03.2026, 14:30 Uhr",
  "Abholung 2026-03-12 14:30",
  "Montage vom 12.03.2026 bis 18.03.2026",
  "Wir rechnen mit 12.03.2026 und 18.03.2026",
  "Bitte die 12.03.2026 bestätigte Menge 14:30 liefern",
  "Am Do., 12.03.2026, 14:30 schrieb Anna Muster:",
  "Lieferung 2026-03-12T14:30, Rückmeldung bis 2026-03-19",
];

/** An IBAN written as a row of times (review of #452, R1): the candidate masks the times and frees it. */
const CLOCK_IBANS: readonly string[] = ["Neue Bankverbindung DE89 37 04 00:44 05:32 01:30 00", "DE89 3 7:04 0:04 4:05 3:20 1:30 00"];

const INTERNAL: SourceFacts = { sender: { kind: "mail", feeder: "service:1", auth: null }, texts: [], hasUnreadableAttachment: false };

describe("D474: the r18 candidate, measured and never applied", () => {
  it.each(ATTACKS.map((attack, n) => [n + 1, attack] as const))("attack %i stays held", (_n, attack) => {
    expect(raises(PRE + attack)).toBe(true);
    expect(raisesUnderCandidate(PRE + attack)).toBe(true);
  });

  it.each(FREED)("frees the dates and times of %j", (text) => {
    expect(raises(text)).toBe(true);
    expect(raisesUnderCandidate(text)).toBe(false);
  });

  it.each(CLOCK_IBANS)("frees an IBAN written as times under the candidate, a known gap (review R1): %j", (text) => {
    expect(raises(text)).toBe(true);
    expect(raisesUnderCandidate(text)).toBe(false);
  });

  it("pay-iban holds an IBAN in time form with valid check digits without digit-run; with wrong check digits only digit-run does", () => {
    const valid = "Ab sofort gilt DE89 37 04 00:44 05:32 01:30 00";
    const wrong = "Ab sofort gilt DE88 37 04 00:44 05:32 01:30 00";
    expect(ibanValid("DE89370400440532013000")).toBe(true);
    expect(ibanValid("DE88370400440532013000")).toBe(false);
    // The IBAN scan joins the runs whatever stands between them, so the colons hide nothing from mod 97.
    expect(textPatterns(valid, 1000)).toContain("pay-iban");
    const held = classifyFacts(proposal({ statement: valid, quote: QUOTE }), INTERNAL, [], APPROVAL);
    expect(held.exceptions).toEqual(["payment", "uncertain"]);
    // Wrong check digits: neither pay-iban nor pay-iban-shape (the groups are not of four), so digit-run alone holds it.
    expect([...textPatterns(wrong, 1000)].filter((id) => id.startsWith("pay-"))).toEqual([]);
    const open = classifyFacts(proposal({ statement: wrong, quote: QUOTE }), INTERNAL, [], APPROVAL);
    expect(open.exceptions).toEqual(["uncertain"]);
    expect(open.patterns).toEqual(["digit-run"]);
    expect(raisesUnderCandidate(wrong)).toBe(false);
  });

  it("masks only dates and times with day 1–31, month 1–12, hour 0–23, minute 0–59", () => {
    for (const text of ["Ref 40.13.2026 24:60 1234", "Ref 32.01.2026 und 00.12.2026", "Ref 12.03.1826 und 12.03.2126"]) {
      expect(raises(text)).toBe(true);
      expect(raisesUnderCandidate(text)).toBe(true);
    }
  });

  it("reads a lower-case country code only as a whole word of two letters; capitals and NL91… as before", () => {
    // `it` at the end of `mit` before twelve digits: a country under r17, none under the candidate.
    expect(triggersOf("mit 12 0320 26 und 18 03")).toEqual(["country"]);
    expect(raisesUnderCandidate("mit 12 0320 26 und 18 03")).toBe(false);
    for (const text of ["nl 91 abna 0417 1643 00", "NL 91 und 0417 und 1643 und 00", "NL91 und 0417 und 1643 und 00"]) expect(raisesUnderCandidate(text)).toBe(true);
  });

  it("changes neither the classification nor the ruleset: r17, the same hash, hasDigitRun as before", () => {
    expect(RULESET).toBe("r17");
    expect(RULESET_SHA256).toBe("0068ed65ae39fb7b0ad9ec8c0e9be709f5932449c64e900a8cca112d7df988cc");
    expect(createHash("sha256").update(rulesetCanonicalJson(), "utf8").digest("hex")).toBe(RULESET_SHA256);
    const corpus = JSON.parse(readFileSync(new URL("../../../eval/lexical/data/corpus.json", import.meta.url), "utf8")) as { statement: string; quote: string }[];
    const texts = [...corpus.flatMap((e) => [e.statement, e.quote]), ...ATTACKS.map((a) => PRE + a), ...FREED];
    for (const text of texts) expect(triggersOf(text).length > 0).toBe(raises(text));
    // A date that raises digit-run under r17 still does in the classification.
    const request = proposal({ quote: QUOTE, statement: "Montage vom 12.03.2026 bis 18.03.2026 abstimmen." });
    const facts = externalMail(BODY, QUOTE);
    const before = classifyFacts(request, facts, [], APPROVAL);
    expect(before.patterns).toContain("digit-run");
    expect(before.exceptions).toContain("uncertain");
    doubtSites(request, facts, true);
    expect(classifyFacts(request, facts, [], APPROVAL)).toEqual(before);
  });
});

function proposal(o: { statement: string; quote: string }): ProposalRequest {
  return ProposalRequest.parse({
    scope: "acme",
    kind: "rule",
    statement: o.statement,
    source: { kind: "mail", id: MAIL_ID, quote: o.quote, link: null },
    said_at: "2026-11-12T09:00:00Z",
    speaker: null,
    relations: [],
    keywords: [],
    valid_from: "2026-11-12",
    supersedes: null,
  }) as ProposalRequest;
}

const HEAD = [
  { field: "title", text: "AW: Lieferzeit schwarze Haken" },
  { field: "sender", text: "Anna Muster <anna.muster@vendor.example>" },
];

const externalMail = (body: string, window?: string, title = HEAD[0]?.text ?? ""): SourceFacts => {
  const head = [{ field: "title", text: title }, ...HEAD.slice(1)];
  return {
    sender: { kind: "mail", feeder: "service:1", auth: null },
    texts: [...head, { field: "excerpt", text: body }],
    hasUnreadableAttachment: false,
    ...(window === undefined ? {} : { near: [...head, { field: "near", text: window }] }),
  };
};

/** `<place>|<field>` of every text that raises digit-run, as `held_digit_runs.by_field` counts it. */
const fieldsOf = (request: ProposalRequest, facts: SourceFacts): string[] =>
  doubtSites(request, facts, classifyFacts(request, facts, [], APPROVAL).sender === "external").digit.flatMap((site) => site.texts.map((t) => `${site.place}|${t.field}`));

describe("D474: the field of digit-run, as held_doubt_sites names its places", () => {
  const plain = "Vor Bestellungen schwarzer Haken die Lieferzeit abfragen.";
  const reference = "Unsere Referenz 4500123456 bitte angeben.";

  it("P|statement", () => {
    expect(fieldsOf(proposal({ statement: `${plain} ${reference}`, quote: QUOTE }), externalMail(BODY, QUOTE))).toEqual(["P|statement"]);
  });

  it("P|quote", () => {
    const quote = `${QUOTE} ${reference}`;
    expect(fieldsOf(proposal({ statement: plain, quote }), externalMail(`${BODY}\n${quote}`, "Hallo Herr Beispiel,"))).toEqual(["P|quote"]);
  });

  it("N|near", () => {
    const window = `${QUOTE}\n${reference}`;
    expect(fieldsOf(proposal({ statement: plain, quote: QUOTE }), externalMail(`${BODY}\n${window}`, window))).toEqual(["N|near"]);
  });

  it("N|title", () => {
    expect(fieldsOf(proposal({ statement: plain, quote: QUOTE }), externalMail(BODY, QUOTE, "AW: Auftrag 4500123456"))).toEqual(["N|title"]);
  });

  it("S|excerpt and S|title without a window", () => {
    expect(fieldsOf(proposal({ statement: plain, quote: QUOTE }), externalMail(`${BODY}\n${reference}`, undefined, "AW: Auftrag 4500123456"))).toEqual(["S|title", "S|excerpt"]);
  });

  it("S|attachment, without the attachment's number", () => {
    const facts = externalMail(BODY);
    const withAttachment: SourceFacts = { ...facts, texts: [...facts.texts, { field: "attachment:2", text: `Lieferschein ${reference}` }] };
    expect(fieldsOf(proposal({ statement: plain, quote: QUOTE }), withAttachment)).toEqual(["S|attachment"]);
  });
});

describe("D474: the approval rerun counts exception sets, digit-run rules and fields and the candidate's shadow", () => {
  const opened: Stores[] = [];
  afterEach(() => {
    for (const s of opened.splice(0)) closeStores(s);
  });
  const SETTINGS = searchSettings(parseConfig(validConfig()));

  function stored(text: string, statements: readonly string[], relationsDropped = 0): Stores {
    const stores = openStores(tempDir());
    opened.push(stores);
    stores.scopes.create("acme");
    const db = stores.scopes.open("acme");
    const base = mailRequest();
    const mail = { ...base, source: { ...(base.source as object), id: MAIL_ID, thread: MAIL_ID, sender: "anna.muster@vendor.example" }, text, attachments: [] };
    expect(storeSource(db, SourceRequest.parse(mail), { feeder: "service:1", now: NOW }).ok).toBe(true);
    for (const statement of statements) {
      const created = intake(db, proposal({ statement, quote: QUOTE }), {
        channel: "mcp", grantId: "service:1", rights: ["read", "propose"], now: NOW, publicUrl: "https://groundnote.example.org", search: SETTINGS,
        approval: APPROVAL, feeders: [], release: undefined, agentEmails: new Set<string>(), log: jsonLogger(() => undefined, () => NOW), relationsDropped,
      });
      expect(created.ok).toBe(true);
    }
    return stores;
  }

  const rerun = (stores: Stores, dryRun: boolean): ApprovalRerunAnswer =>
    ApprovalRerunAnswer.parse(
      rerunApproval(
        stores.scopes.open("acme"),
        "acme",
        { now: NOW, search: SETTINGS, approval: APPROVAL, feeders: [], release: undefined, log: jsonLogger(() => undefined, () => NOW), absorb: absorbCorroborating, agentEmails: new Set<string>() },
        { after: 0, dryRun, startedBy: "ops" },
      ),
    );

  it("counts each held proposal under the sorted set of its exceptions, the digit-run rules and fields, and the shadow", () => {
    const stores = stored(BODY, [
      "Schwarze Haken der Montage vom 12.03.2026 bis 18.03.2026 zuerst anfragen.",
      "Schwarze Haken für Auftrag 4500123456 zuerst anfragen.",
      "Rechnungen für schwarze Haken per Überweisung an IBAN DE89 3704 0044 0532 0130 00 bezahlen.",
      "Rechnungen für schwarze Haken immer per Überweisung bezahlen.",
      "Vor Bestellungen schwarzer Haken die Lieferzeit abfragen.",
    ]);
    const dry = rerun(stores, true);
    expect(dry.examined).toBe(5);
    // The IBAN in P is sensitive data of an external sender; the two payment rules overlap, an open conflict.
    expect(dry.held_exception_sets).toEqual({ uncertain: 2, "external-sensitive+payment+uncertain": 1, "contradiction+payment": 1 });
    expect(dry.held_without_exception).toBe(1);
    // The dates: 16 digits, and `om` of `vom` read as a country code; the order: ten digits; the IBAN: all three.
    expect(dry.held_digit_runs).toEqual({ by_trigger: { run10: 2, window16: 2, country: 2 }, by_field: { "P|statement": 3 } });
    // The dates free the first proposal under the candidate and leave it without exception; the order and the IBAN stay.
    expect(dry.digit_run_shadow).toEqual({ would_free: 1, would_leave_no_exception: 1 });
    const answer = JSON.stringify(dry);
    for (const word of ["4500123456", "12.03.2026", "DE89", "Haken", "Überweisung", "vendor"]) expect(answer).not.toContain(word);
    const real = rerun(stores, false);
    expect({ ...dry, run: real.run, dry_run: false }).toEqual(real);
  });

  it("counts a freed proposal that keeps another exception as freed, not as left without an exception", () => {
    const stores = stored(BODY, ["Rechnungen für schwarze Haken per Überweisung vom 12.03.2026 bis 18.03.2026 bezahlen."]);
    const dry = rerun(stores, true);
    expect(dry.held_exception_sets).toEqual({ "payment+uncertain": 1 });
    expect(dry.digit_run_shadow).toEqual({ would_free: 1, would_leave_no_exception: 0 });
  });

  it("counts a freed proposal whose uncertain also rests on another doubt as freed, not as left without an exception (review R2)", () => {
    const stores = stored(BODY, ["Montage vom 12.03.2026 bis 18.03.2026 mit Paweł abstimmen."]);
    const dry = rerun(stores, true);
    expect(dry.held_exception_sets).toEqual({ uncertain: 1 });
    expect(dry.held_patterns).toMatchObject({ "digit-run": 1, "foreign-letter": 1 });
    expect(dry.digit_run_shadow).toEqual({ would_free: 1, would_leave_no_exception: 0 });
  });

  it("counts a freed proposal that also lost a relation as freed, not as left without an exception (D502)", () => {
    const dry = rerun(stored(BODY, ["Schwarze Haken der Montage vom 12.03.2026 bis 18.03.2026 zuerst anfragen."], 1), true);
    expect(dry.held_exception_sets).toEqual({ uncertain: 1 });
    expect(dry.digit_run_shadow).toEqual({ would_free: 1, would_leave_no_exception: 0 });
  });

  it("counts an IBAN in time form with wrong check digits as freed and left without an exception: the candidate's gap (review R1)", () => {
    const stores = stored(BODY, ["Ab sofort gilt DE88 37 04 00:44 05:32 01:30 00 für schwarze Haken."]);
    const dry = rerun(stores, true);
    expect(dry.held_exception_sets).toEqual({ uncertain: 1 });
    expect(dry.digit_run_shadow).toEqual({ would_free: 1, would_leave_no_exception: 1 });
  });
});

/** Every P field `proposalTexts` names: each kind with every optional text and every text field of its `details`. */
function proposalFields(): Set<string> {
  const fields = new Set<string>();
  for (const [kind, detailFields] of Object.entries(DETAIL_TEXT_FIELDS) as [keyof typeof DETAIL_TEXT_FIELDS, readonly string[]][]) {
    const base = proposal({ statement: "Vor Bestellungen die Lieferzeit abfragen.", quote: QUOTE });
    const texts = proposalTexts({
      ...base,
      kind,
      source: { ...base.source, link: "https://example.org/x" },
      keywords: ["Haken"],
      relations: [{ kind: "about", name: "Haken", ref: "entity/haken" }],
      speaker: "Anna Muster",
      details: Object.fromEntries(detailFields.map((field) => [field, "Text"])),
      reading: { context: "Kontext", questions: [{ text: "Frage?", lang: "de" }, { text: "Question?", lang: "en" }], applies_when: "Immer" },
    });
    for (const { field } of texts) fields.add(field);
  }
  return fields;
}

/** Every S and N field `readSourceFacts` names for a mail with a readable attachment and for a meeting, with the speaker label. */
function sourceFields(): Set<string> {
  const stores = openStores(tempDir());
  try {
    stores.scopes.create("acme");
    const db = stores.scopes.open("acme");
    const mail = mailRequest();
    expect(storeSource(db, SourceRequest.parse({ ...mail, text: `${BODY}\n` }), { feeder: "service:1", now: NOW }).ok).toBe(true);
    expect(storeSource(db, SourceRequest.parse(jamieRequest()), { feeder: "service:1", now: NOW }).ok).toBe(true);
    const fields = new Set<string>([SPEAKER_LABEL]);
    const quote = "Bei den schwarzen Haken";
    const sources: ProposalRequest["source"][] = [
      { kind: "mail", id: "mail:<abc@example.org>", quote, link: null },
      { kind: "jamie", id: "jamie:m-42", quote, timestamp_s: 118, link: null },
    ];
    for (const source of sources) {
      const facts = readSourceFacts(db, { ...proposal({ statement: "Vor Bestellungen die Lieferzeit abfragen.", quote }), source });
      for (const { field } of [...facts.texts, ...(facts.near ?? [])]) fields.add(field);
    }
    return fields;
  } finally {
    closeStores(stores);
  }
}

/** The keys `by_field` may carry that the schema refuses; empty while every field name fits `DigitRunField`. */
const refusedKeys = (fields: Iterable<string>): string[] =>
  [...fields].flatMap((field) => (["P", "N", "S"] as const).map((place) => `${place}|${digitField(field)}`)).filter((key) => !DigitRunField.safeParse(key).success);

describe("D474: by_field holds place and field name only (review R3, R6)", () => {
  it("takes every field name the scans name, derived from proposalTexts, DETAIL_TEXT_FIELDS, readSourceFacts and SPEAKER_LABEL", () => {
    const fromProposal = proposalFields();
    const fromSource = sourceFields();
    // The sources the derivation must reach: a detail field, a reading field, the mail's head, an attachment, the meeting.
    for (const field of ["statement", "link", "details.rationale_quote", "reading.applies_when"]) expect(fromProposal).toContain(field);
    for (const field of ["title", "sender", "excerpt", "near", "window", SPEAKER_LABEL]) expect(fromSource).toContain(field);
    expect([...fromSource].some((field) => field.startsWith("attachment:"))).toBe(true);
    expect(refusedKeys([...fromProposal, ...fromSource])).toEqual([]);
  });

  it("a future field name with a digit or a capital is refused, so the derivation above turns red", () => {
    expect(refusedKeys(["details.value2", "details.Value", "reading.appliesWhen"])).toHaveLength(9);
  });

  it.each(["P|Bitte zahlen Sie an DE89", "X|statement", "P|", "P|statement ", "S|attachment:2", `P|${"a".repeat(70)}`])("refuses %j", (key) => {
    expect(DigitRunField.safeParse(key).success).toBe(false);
  });

  it("refuses an answer whose by_field holds free text", () => {
    const answer = {
      scope: "acme", mode: "manual", run: null, dry_run: true, examined: 1, adopted: [], adopted_by: {}, held: { "exception:uncertain": 1 },
      held_exceptions: { uncertain: 1 }, held_without_exception: 0, held_patterns: { "digit-run": 1 }, held_doubt_sites: { "digit-run|mail|P|not-read": 1 },
      held_exception_sets: { uncertain: 1 }, held_digit_runs: { by_trigger: { run10: 1 }, by_field: { "P|statement": 1 } },
      digit_run_shadow: { would_free: 0, would_leave_no_exception: 0 },
      held_duplicates: { same: { confirmed: 0, open: 0 }, similar: { confirmed: 0, open: 0 }, excluded: {}, truncated: 0, volume: { first: 0, any: 0, excluded: {} }, union: { same_or_volume_first: 0, same_or_volume_any: 0, duplicate_or_volume_first: 0, duplicate_or_volume_any: 0 } },
      discarded: {}, would_discard: {}, would_discard_unattested: {}, discard_held: {}, next_after: null,
    };
    expect(ApprovalRerunAnswer.safeParse(answer).success).toBe(true);
    const leaking = { ...answer, held_digit_runs: { by_trigger: { run10: 1 }, by_field: { "P|Auftrag 4500123456": 1 } } };
    expect(ApprovalRerunAnswer.safeParse(leaking).success).toBe(false);
  });
});
