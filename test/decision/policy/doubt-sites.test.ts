import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { ApprovalConfig } from "../../../src/config/approval.js";
import { parseConfig } from "../../../src/config/file.js";
import { rerunApproval } from "../../../src/decision/policy/approval-rerun.js";
import { classifyFacts, readSourceFacts, type SourceFacts } from "../../../src/decision/policy/classify.js";
import { doubtSites, MAX_SITE_CODE_POINTS, SCRIPT_DOUBTS, scriptOf, SITE_MEMO_ENTRIES, SiteMemo, siteKeys } from "../../../src/decision/policy/doubt-sites.js";
import { FOREIGN_LETTER, skeleton } from "../../../src/decision/policy/ruleset.js";
import { intake } from "../../../src/decision/policy/intake.js";
import { absorbCorroborating } from "../../../src/domain/kinds/proposal-port.js";
import { ProposalRequest } from "../../../src/domain/proposal-schemas.js";
import { searchSettings } from "../../../src/domain/rules.js";
import { SourceRequest } from "../../../src/domain/source-schemas.js";
import { storeSource } from "../../../src/domain/sources.js";
import { jsonLogger } from "../../../src/log.js";
import { ApprovalRerunAnswer } from "../../../src/trust/rerun-schemas.js";
import { mailRequest } from "../../domain/sources-fixtures.js";
import { closeStores, NOW, openStores, tempDir, type Stores } from "../../support/db.js";
import { validConfig } from "../../support/config.js";

// D466: where the text doubts of a held proposal stand, counted by the approval rerun. Every name, line and rule here is invented.
const APPROVAL = ApprovalConfig.parse({ mode: "manual", internal_senders: ["example.org"], authserv_ids: ["mx.example.org"] });
const QUOTE = "Bei den schwarzen Haken bitte immer erst die Lieferzeit abfragen.";
const BODY = ["Hallo Herr Beispiel,", "", QUOTE, "Aktuell rechnen wir mit drei Wochen.", "", "Mit freundlichen Grüßen", "Anna Muster"].join("\n");
const SIGNATURE = ["", "", "Muster Beschläge GmbH", "Einkauf: Paweł Nowak", "Industriestraße 12, Musterstadt"].join("\n");
/** A signature with a Cyrillic letter, which still raises foreign-letter from all of S (r17 reads only Latin letters in N). */
const SIGNATURE_CYRILLIC = ["", "", "Muster Beschläge GmbH", "Hausmarke Ж", "Industriestraße 12, Musterstadt"].join("\n");
const HEAD = [
  { field: "title", text: "AW: Lieferzeit schwarze Haken" },
  { field: "sender", text: "Anna Muster <anna.muster@vendor.example>" },
];
const NOTION_LINK = "https://www.notion.so/musterfirma/Lieferanten-1f3a9c2e7b4d4e8a9c0b5d6e7f8a9b0c";

function proposal(o: { statement?: string; quote?: string; link?: string | null } = {}): ProposalRequest {
  return ProposalRequest.parse({
    scope: "acme",
    kind: "rule",
    statement: o.statement ?? "Vor Bestellungen schwarzer Haken die Lieferzeit abfragen.",
    source: { kind: "mail", id: "mail:<abc@vendor.example>", quote: o.quote ?? QUOTE, link: o.link ?? null },
    said_at: "2026-11-12T09:00:00Z",
    speaker: null,
    relations: [],
    keywords: [],
    valid_from: "2026-11-12",
    supersedes: null,
  }) as ProposalRequest;
}

const INTERNAL: SourceFacts = { sender: { kind: "mail", feeder: "service:1", auth: null }, texts: [], hasUnreadableAttachment: false };
/** An external mail; `near` as `readSourceFacts` hands it over when the quote stands in `window`. */
const externalMail = (body: string, window?: string): SourceFacts => ({
  sender: { kind: "mail", feeder: "service:1", auth: null },
  texts: [...HEAD, { field: "excerpt", text: body }],
  hasUnreadableAttachment: false,
  ...(window === undefined ? {} : { near: [...HEAD, { field: "near", text: window }] }),
});

const keysOf = (request: ProposalRequest, facts: SourceFacts, named = new Set<number>()): string[] => {
  const classification = classifyFacts(request, facts, [], APPROVAL);
  return siteKeys(doubtSites(request, facts, classification.sender === "external"), request.source.kind, new Set(classification.patterns), named);
};

describe("D466: the sites of the text doubts", () => {
  it("counts a Cyrillic letter in the signature outside N as U+0416, Cyrillic, S; a ł there raises nothing since r17", () => {
    const facts = externalMail(BODY + SIGNATURE_CYRILLIC, QUOTE);
    expect(classifyFacts(proposal(), facts, [], APPROVAL).patterns).toContain("foreign-letter");
    expect(keysOf(proposal(), facts)).toEqual(["foreign-letter|U+0416|Cyrillic|mail|S"]);
    expect(keysOf(proposal(), externalMail(BODY + SIGNATURE, QUOTE))).toEqual([]);
  });

  it("counts a letter inside N as N, and as S as well where it also stands beyond N; a Latin one only inside N (r17)", () => {
    const window = `${QUOTE}\nAnsprechpartner Paweł Nowak, Hausmarke Ж.`;
    expect(keysOf(proposal(), externalMail(`${BODY}\n${window}`, window))).toEqual(["foreign-letter|U+0142|Latin|mail|N", "foreign-letter|U+0416|Cyrillic|mail|N"]);
    expect(keysOf(proposal(), externalMail(`${BODY}\n${window}${SIGNATURE}${SIGNATURE_CYRILLIC}`, window))).toEqual([
      "foreign-letter|U+0142|Latin|mail|N",
      "foreign-letter|U+0416|Cyrillic|mail|N",
      "foreign-letter|U+0416|Cyrillic|mail|S",
    ]);
  });

  it("counts a homoglyph in the quote as P: a dotless i, and a Cyrillic a in a Latin word", () => {
    const dotless = "Bitte die neue Bankverbındung prüfen.";
    expect(keysOf(proposal({ quote: dotless }), externalMail(`${BODY}\n${dotless}`, dotless))).toEqual([
      "foreign-letter|U+0131|Latin|mail|P",
      "foreign-letter|U+0131|Latin|mail|N",
    ]);
    const cyrillic = "Bitte die neue Bаnkverbindung prüfen.";
    expect(keysOf(proposal({ quote: cyrillic }), INTERNAL)).toEqual(["mixed-script|U+0430|Cyrillic|mail|P"]);
  });

  it("counts digit-run without N as S, with the window missing; in N with the window; in a one-line mail", () => {
    const reference = "Unsere Referenz 1234 5678 9012 3456 bitte angeben.";
    expect(keysOf(proposal(), externalMail(`${BODY}\n${reference}`))).toEqual(["digit-run|mail|S|no-window"]);
    const window = `${QUOTE}\n${reference}`;
    expect(keysOf(proposal(), externalMail(`${BODY}\n${window}`, window))).toEqual(["digit-run|mail|N|window"]);
    const flat = `${QUOTE} ${reference}`;
    expect(keysOf(proposal(), externalMail(flat, flat))).toEqual(["digit-run|mail|N|one-line"]);
  });

  it("counts digit-run in P, not for the stored link, and reads no S for an internal sender", () => {
    expect(keysOf(proposal({ quote: "Rückfragen unter Referenz 1234 5678 9012 3456 stellen." }), INTERNAL)).toEqual(["digit-run|mail|P|not-read"]);
    expect(keysOf(proposal({ link: NOTION_LINK }), { ...INTERNAL, link: NOTION_LINK })).toEqual([]);
    expect(keysOf(proposal({ link: NOTION_LINK }), INTERNAL)).toEqual(["digit-run|mail|P|not-read"]);
  });

  it("names no code point of a script other than Latin, Common, Inherited and the look-alikes (#436 R1): the script alone", () => {
    const footer = "此邮件仅供收件人使用 이 메일은 기밀입니다 ご確認ください שלום";
    expect(keysOf(proposal(), externalMail(`${BODY}\n\n${footer}`, QUOTE))).toEqual([
      "foreign-letter|Han|mail|S",
      "foreign-letter|Hangul|mail|S",
      "foreign-letter|Hiragana|mail|S",
      "foreign-letter|Hebrew|mail|S",
    ]);
    // Greek and Cyrillic are look-alike scripts: their code points are named, so the measurement can tell them apart.
    expect(keysOf(proposal(), externalMail(`${BODY}\n\nΩ Ж`, QUOTE))).toEqual(["foreign-letter|U+03A9|Greek|mail|S", "foreign-letter|U+0416|Cyrillic|mail|S"]);
  });

  it(`names at most ${String(MAX_SITE_CODE_POINTS)} code points a page, the rest as other`, () => {
    const letters: string[] = [];
    // Greek and Cyrillic: a Latin letter outside N raises nothing since r17.
    for (let cp = 0x370; letters.length < 250; cp += 1) {
      const ch = String.fromCodePoint(cp);
      if (FOREIGN_LETTER.test(skeleton(ch)) && /[\p{Script=Greek}\p{Script=Cyrillic}]/u.test(ch)) letters.push(ch);
    }
    const keys = keysOf(proposal(), externalMail(`${BODY}\n\n${letters.join(" ")}`, QUOTE));
    expect(keys.filter((k) => k.includes("|U+"))).toHaveLength(MAX_SITE_CODE_POINTS);
    expect(keys.filter((k) => k.includes("|other|"))).toEqual(["foreign-letter|other|mail|S"]);
    expect(keys.every((k) => k.startsWith("foreign-letter|") && k.endsWith("|mail|S"))).toBe(true);
  });

  it("bounds the memo and what it holds per text, and counts right (#436 S4/R7)", () => {
    const named: string[] = [];
    for (let cp = 0x370; named.length < 250; cp += 1) {
      const ch = String.fromCodePoint(cp);
      if (FOREIGN_LETTER.test(skeleton(ch)) && /[\p{Script=Greek}\p{Script=Cyrillic}]/u.test(ch)) named.push(ch);
    }
    const han = Array.from({ length: 3000 }, (_, i) => String.fromCodePoint(0x4e00 + i)).join("");
    const text = (i: number): string => `${han} ${named.join(" ")} ${han} Nr. ${String(i)}`;
    const memo = new SiteMemo();
    for (let i = 0; i < SITE_MEMO_ENTRIES + 100; i += 1) {
      const held = memo.of(text(i)).codePoints;
      // 200 code points of Greek and Cyrillic, one count for all of Han, one for the named letters beyond 200.
      expect(held.size).toBe(MAX_SITE_CODE_POINTS + 2);
      expect(memo.size).toBeLessThanOrEqual(SITE_MEMO_ENTRIES);
    }
    expect(memo.size).toBe(SITE_MEMO_ENTRIES);
    const held = memo.of(text(0)).codePoints;
    expect(held.get("foreign-letter Han")).toBe(6000);
    // Some of the letters share their skeleton (`ά` and `α`): the code points the rule reads are those of the skeleton, the
    // first 200 of them named, every occurrence of a further one counted as other.
    const read = Array.from(skeleton(named.join(" ")).matchAll(new RegExp(FOREIGN_LETTER.source, "gu")), (m) => m[0]);
    const first = new Set<string>();
    for (const ch of read) if (first.size < MAX_SITE_CODE_POINTS) first.add(ch);
    expect(new Set(read).size).toBeGreaterThan(MAX_SITE_CODE_POINTS);
    expect(held.get("foreign-letter other")).toBe(read.filter((ch) => !first.has(ch)).length);
    const [one = ""] = read;
    expect(held.get(`foreign-letter ${String(one.codePointAt(0))}`)).toBe(read.filter((ch) => ch === one).length);
    // The sites through the page's memo: the same keys as a fresh read.
    const facts = externalMail(`${BODY}\n\n${text(0)}`, QUOTE);
    const classification = classifyFacts(proposal(), facts, [], APPROVAL);
    const raised = new Set(classification.patterns);
    const viaMemo = siteKeys(doubtSites(proposal(), facts, true, memo), "mail", raised, new Set());
    expect(viaMemo).toEqual(keysOf(proposal(), facts));
    expect(viaMemo.filter((k) => k.includes("|U+"))).toHaveLength(MAX_SITE_CODE_POINTS);
    expect(viaMemo.filter((k) => !k.includes("|U+"))).toEqual(["foreign-letter|Han|mail|S", "foreign-letter|other|mail|S"]);
  });

  it("counts a combining mark and a non-ASCII digit in P (#436 R4)", () => {
    expect(keysOf(proposal({ statement: "Den Typ x́ vor Bestellungen schwarzer Haken prüfen." }), INTERNAL)).toEqual(["combining-mark|U+0301|Inherited|mail|P"]);
    expect(keysOf(proposal({ statement: "Schwarze Haken kommen in ٣ Tagen." }), INTERNAL)).toEqual(["non-ascii-digits|Arabic|mail|P"]);
    expect(keysOf(proposal({ statement: "Schwarze Haken kommen in ३ Tagen." }), INTERNAL)).toEqual(["non-ascii-digits|Devanagari|mail|P"]);
  });

  it("names the Unicode script of a code point", () => {
    expect([0x142, 0x131, 0xd8, 0x3a9, 0x416, 0x4e2d, 0x5d0, 0x0300].map(scriptOf)).toEqual(["Latin", "Latin", "Latin", "Greek", "Cyrillic", "Han", "Hebrew", "Inherited"]);
  });
});

interface CorpusEntry {
  statement: string;
  quote: string;
  keywords: string[];
}

describe("D466: the sites explain the classification, which stays as it was (corpus)", () => {
  const corpus = (JSON.parse(readFileSync(new URL("../../../eval/lexical/data/corpus.json", import.meta.url), "utf8")) as CorpusEntry[]).filter((e) => e.quote.length >= 20);
  const SOURCES: Record<string, SourceFacts> = {
    internal: INTERNAL,
    "external mail, ł in the signature": externalMail(BODY + SIGNATURE, "danke für Ihre Nachfrage."),
    "external mail, no window, a reference and a Cyrillic footer": externalMail(`${BODY}${SIGNATURE}\nReferenz 1234 5678 9012 3456\nКонфиденциально`),
    "external mail, a Greek mark and an Arabic digit in the window": externalMail(BODY, "Ventil Ω-Form ٣ Stück, Máße"),
  };
  const SITED = [...SCRIPT_DOUBTS, "digit-run"];

  it.each(Object.entries(SOURCES))("%s: a doubt has a site exactly where the classification raises it, and computing the sites changes no classification", (_name, facts) => {
    expect(corpus.length).toBeGreaterThan(200);
    for (const e of corpus) {
      const request = proposal({ statement: e.statement, quote: e.quote });
      const before = classifyFacts(request, facts, [], APPROVAL);
      const sites = doubtSites(request, facts, before.sender === "external");
      const sited = new Set([...sites.script.map((s) => s.doubt), ...(sites.digit.length > 0 ? ["digit-run"] : [])]);
      expect([...sited].sort()).toEqual(before.patterns.filter((p) => SITED.includes(p)).sort());
      expect(classifyFacts(request, facts, [], APPROVAL)).toEqual(before);
    }
  });
});

describe("D466: the approval rerun counts the sites of its held proposals", () => {
  const opened: Stores[] = [];
  afterEach(() => {
    for (const s of opened.splice(0)) closeStores(s);
  });
  const SETTINGS = searchSettings(parseConfig(validConfig()));
  const MAIL = "mail:<x@vendor.example>";
  /** Every shape of a key: a named code point, `other`, a script alone, `digit-run`, `unread`. */
  const KEY = /^[a-z-]+\|(U\+[0-9A-F]{4,6}\|[A-Za-z_]+|other|[A-Z][A-Za-z_]+)\|[a-z]+\|[PNS]$|^digit-run\|[a-z]+\|[PNS]\|[a-z-]+$|^[a-z-]+\|[a-z]+\|unread$/;

  const mailOf = (text: string, attachment: string | null): Record<string, unknown> => {
    const base = mailRequest();
    const attachments = attachment === null ? [] : [{ filename: "lieferschein.pdf", media_type: "application/pdf", size: 1024, external: null, text: attachment, text_origin: "ocr" }];
    return { ...base, source: { ...(base.source as object), id: MAIL, thread: MAIL, sender: "anna.muster@vendor.example" }, text, attachments };
  };

  function stored(text = BODY + SIGNATURE, attachment: string | null = null): Stores {
    const stores = openStores(tempDir());
    opened.push(stores);
    stores.scopes.create("acme");
    const db = stores.scopes.open("acme");
    expect(storeSource(db, SourceRequest.parse(mailOf(text, attachment)), { feeder: "service:1", now: NOW }).ok).toBe(true);
    const created = intake(db, { ...proposal(), source: { kind: "mail", id: MAIL, quote: QUOTE, link: null } }, {
      channel: "mcp", grantId: "service:1", rights: ["read", "propose"], now: NOW, publicUrl: "https://groundnote.example.org", search: SETTINGS,
      approval: APPROVAL, feeders: [], release: undefined, agentEmails: new Set<string>(), log: jsonLogger(() => undefined, () => NOW),
    });
    expect(created.ok).toBe(true);
    return stores;
  }

  it("follows mailNear: a quote only in the attachment has the window of its lines; a quote in a one-line text has all of it (#436 R5)", () => {
    const reference = "Unsere Referenz 1234 5678 9012 3456 bitte angeben.";
    const request = { ...proposal(), source: { kind: "mail" as const, id: MAIL, quote: QUOTE, link: null } };
    const read = (stores: Stores): string[] => keysOf(request, readSourceFacts(stores.scopes.open("acme"), request));
    // The body has no line break and no quote: N is the attachment's lines around the quote, not the whole body.
    expect(read(stored(`Hallo, siehe Anhang. ${reference}`, ["Lieferschein", QUOTE, reference, "", "Seite 1"].join("\n")))).toEqual(["digit-run|mail|N|window"]);
    expect(read(stored(`Hallo, siehe Anhang. ${reference}`, ["Lieferschein", QUOTE, "", "", "", "Seite 1"].join("\n")))).toEqual([]);
    // The quote in a body without a line break: N is the whole body.
    expect(read(stored(`Hallo, ${QUOTE} ${reference}`))).toEqual(["digit-run|mail|N|one-line"]);
    // The quote in an attachment without a line break: N is the whole attachment.
    expect(read(stored(["Hallo,", "siehe Anhang."].join("\n"), `${QUOTE} ${reference}`))).toEqual(["digit-run|mail|N|one-line"]);
  });

  const rerun = (stores: Stores, dryRun: boolean): ApprovalRerunAnswer =>
    ApprovalRerunAnswer.parse(
      rerunApproval(
        stores.scopes.open("acme"),
        "acme",
        { now: NOW, search: SETTINGS, approval: APPROVAL, feeders: [], release: undefined, log: jsonLogger(() => undefined, () => NOW), absorb: absorbCorroborating, agentEmails: new Set<string>() },
        { after: 0, dryRun, startedBy: "ops" },
      ),
    );

  it("names the code point, its script, the source kind and the place, never a text; the real run counts the same", () => {
    const stores = stored(BODY + SIGNATURE + SIGNATURE_CYRILLIC);
    const dry = rerun(stores, true);
    expect(dry.held_patterns["foreign-letter"]).toBe(1);
    // The ł of the signature stands outside N and raises nothing since r17; the Cyrillic letter does, from all of S.
    expect(dry.held_doubt_sites).toEqual({ "foreign-letter|U+0416|Cyrillic|mail|S": 1 });
    const answer = JSON.stringify(dry);
    for (const word of ["Paweł", "Nowak", "Haken", "Beschläge", "Musterstadt", "Hausmarke", "vendor", "ł", "Ж"]) expect(answer).not.toContain(word);
    for (const key of Object.keys(dry.held_doubt_sites)) expect(key).toMatch(KEY);
    const real = rerun(stores, false);
    expect({ ...dry, run: real.run, dry_run: false }).toEqual(real);
  });
});
