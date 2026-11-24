import { afterEach, describe, expect, it } from "vitest";
import { ApprovalConfig } from "../../../src/config/approval.js";
import { parseConfig } from "../../../src/config/file.js";
import { rerunApproval } from "../../../src/decision/policy/approval-rerun.js";
import { intake } from "../../../src/decision/policy/intake.js";
import { classifyRow, openProposals, type TrustRerunContext } from "../../../src/decision/policy/trust-refresh.js";
import { absorbCorroborating } from "../../../src/domain/kinds/proposal-port.js";
import { ProposalRequest } from "../../../src/domain/proposal-schemas.js";
import { searchSettings } from "../../../src/domain/rules.js";
import { SourceRequest } from "../../../src/domain/source-schemas.js";
import { storeSource } from "../../../src/domain/sources.js";
import { jsonLogger } from "../../../src/log.js";
import { mailRequest } from "../../domain/sources-fixtures.js";
import { closeStores, NOW, openStores, tempDir, type Stores } from "../../support/db.js";
import { validConfig } from "../../support/config.js";

// D466: the sites of the text doubts cost about what the classification costs, also for many proposals of one large
// source (security review of #436, S1). Every line here is invented.
const APPROVAL = ApprovalConfig.parse({ mode: "manual", internal_senders: ["example.org"], authserv_ids: ["mx.example.org"] });
const SETTINGS = searchSettings(parseConfig(validConfig()));
const MAIL = "mail:<big@vendor.example>";
const PROPOSALS = 20;
const TEXT_CHARS = 190_000;

const quoteOf = (i: number): string => `Regel ${String.fromCharCode(65 + i)}: Bei Lieferung ${String.fromCharCode(97 + i)}${String.fromCharCode(97 + i)} bitte immer zuerst den Lieferschein prüfen.`;

/** About `chars` characters of lines, a digit run, a ł and a CJK word far apart, and `quotes` spread over them. */
function filler(chars: number, quotes: readonly string[]): string {
  const lines: string[] = [];
  let length = 0;
  for (let n = 0; length < chars; n += 1) {
    const line = n % 997 === 0 ? "Einkauf: Paweł Nowak, Referenz 1234 5678 9012 3456, 此邮件仅供收件人使用" : `Zeile ${String(n)} mit gewöhnlichem Text über Haken, Ösen und Lieferzeiten.`;
    lines.push(line);
    length += line.length + 1;
    if (n % 100 === 50 && quotes.length > 0) lines.push(quotes[((n - 50) / 100) % quotes.length] ?? "");
  }
  return lines.join("\n");
}

describe("D466: the doubt sites of a large source (timed)", () => {
  const opened: Stores[] = [];
  afterEach(() => {
    for (const s of opened.splice(0)) closeStores(s);
  });

  it("a page of proposals of one source with three texts of 190 000 characters costs near its classification", () => {
    const stores = openStores(tempDir());
    opened.push(stores);
    stores.scopes.create("acme");
    const db = stores.scopes.open("acme");
    const quotes = Array.from({ length: PROPOSALS }, (_, i) => quoteOf(i));
    const base = mailRequest();
    const attachment = (n: number) => ({ filename: `anhang-${String(n)}.pdf`, media_type: "application/pdf", size: 1024, external: null, text: filler(TEXT_CHARS, []), text_origin: "ocr" });
    const request = { ...base, source: { ...(base.source as object), id: MAIL, thread: MAIL, sender: "anna.muster@vendor.example" }, text: filler(TEXT_CHARS, quotes), attachments: [attachment(1), attachment(2)] };
    expect(storeSource(db, SourceRequest.parse(request), { feeder: "service:1", now: NOW }).ok).toBe(true);
    const log = jsonLogger(() => undefined, () => NOW);
    for (const quote of quotes) {
      const proposal = ProposalRequest.parse({
        scope: "acme", kind: "rule", statement: `Lieferschein prüfen: ${quote}`, source: { kind: "mail", id: MAIL, quote, link: null }, said_at: "2026-11-12T09:00:00Z",
        speaker: null, relations: [], keywords: [], valid_from: "2026-11-12", supersedes: null,
      }) as ProposalRequest;
      const created = intake(db, proposal, {
        channel: "mcp", grantId: "service:1", rights: ["read", "propose"], now: NOW, publicUrl: "https://groundnote.example.org", search: SETTINGS,
        approval: APPROVAL, feeders: [], release: undefined, agentEmails: new Set<string>(), log,
      });
      expect(created.ok ? "ok" : created.refusal).toBe("ok");
    }
    const context: TrustRerunContext = { now: NOW, search: SETTINGS, approval: APPROVAL, feeders: [], release: undefined, log, absorb: absorbCorroborating, agentEmails: new Set<string>() };

    // The fastest of three runs each, alternating, so a load spike of other work on the machine weighs on neither side.
    let classifyMs = Infinity;
    let rerunMs = Infinity;
    let answer: ReturnType<typeof rerunApproval> | undefined;
    for (let round = 0; round < 3; round += 1) {
      const startClassify = performance.now();
      for (const row of openProposals(db, 0, null)) classifyRow(db, "acme", row, context, []);
      classifyMs = Math.min(classifyMs, performance.now() - startClassify);
      const startRerun = performance.now();
      answer = rerunApproval(db, "acme", context, { after: 0, dryRun: true, startedBy: "ops" });
      rerunMs = Math.min(rerunMs, performance.now() - startRerun);
    }

    // Before the page read each text once (#436 S1) the same source took 3.76 times its classification.
    const line = `classify=${classifyMs.toFixed(0)}ms rerun=${rerunMs.toFixed(0)}ms ratio=${(rerunMs / classifyMs).toFixed(2)}`;
    expect(answer?.examined).toBe(PROPOSALS);
    expect(answer?.held_patterns["foreign-letter"]).toBe(PROPOSALS);
    expect(rerunMs / classifyMs, line).toBeLessThan(2);
  });
});
