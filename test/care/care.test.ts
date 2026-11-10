import { afterEach, describe, expect, it } from "vitest";
import { ApprovalConfig } from "../../src/config/approval.js";
import { KindsConfig } from "../../src/config/memory/kinds.js";
import { answeredQuestions, applyAnswers, isOverdue } from "../../src/care/care.js";
import { recheckDue, recheckFacts } from "../../src/domain/kinds/recheck.js";
import { FakeEntryStatePort } from "../../src/contracts/fakes/index.js";
import type { Db } from "../../src/db/connection.js";
import { intake, type IntakeResult } from "../../src/decision/policy/intake.js";
import { ProposalRequest } from "../../src/domain/proposal-schemas.js";
import { SourceRequest } from "../../src/domain/source-schemas.js";
import { storeSource } from "../../src/domain/sources.js";
import { mailRequest } from "../domain/sources-fixtures.js";
import { insert, NOW, type Stores } from "../support/db.js";
import { closeAll, intakeContext, kindsScope, SETTINGS } from "../memory/kinds/fixture.js";
import { decide } from "../../src/decision/decide.js";
import { DECIDE_STRUCTURE } from "../memory/identity/support.js";

const opened: Stores[] = [];
afterEach(() => {
  closeAll(opened);
});

const KINDS = KindsConfig.parse({});
const AUTONOMOUS = ApprovalConfig.parse({ mode: "autonomous", internal_senders: ["example.org"], authserv_ids: ["mx.example.org"] });
const MAIL = "mail:<abc@example.org>";
const QUOTE = "Bei den schwarzen Haken bitte immer erst die Lieferzeit abfragen.";

function scope(): Db {
  const db = kindsScope(opened);
  const raw = mailRequest({ text: QUOTE, attachments: [] });
  const auth = { from: "einkauf@example.org", authentication_results: ["mx.example.org; dmarc=pass header.from=example.org"] };
  const stored = storeSource(db, SourceRequest.parse({ ...raw, source: { ...(raw.source as object), auth } }), { feeder: "service:1", now: NOW });
  if (!stored.ok) throw new Error(stored.conflict);
  return db;
}

function proposed(db: Db, kind: string, statement: string, details: unknown, said_at = "2026-03-12T09:00:00Z"): string {
  const result = file(db, kind, statement, details, said_at);
  if (!result.ok) throw new Error(result.refusal);
  return result.created.ref.replace(/^rule\//, "").replace(/@\d+$/, "");
}

function file(db: Db, kind: string, statement: string, details: unknown, said_at: string): IntakeResult {
  return intake(
    db,
    ProposalRequest.parse({ scope: "acme", kind, statement, source: { kind: "mail", id: MAIL, quote: QUOTE, link: null }, said_at, speaker: null, relations: [], keywords: [], valid_from: "2026-03-12", supersedes: null, details }),
    intakeContext("service:1", true, AUTONOMOUS),
  );
}

function adopted(db: Db, kind: string, statement: string, details: unknown, said_at = "2026-03-12T09:00:00Z"): string {
  const result = file(db, kind, statement, details, said_at);
  if (!result.ok || result.created.adoption !== "auto") throw new Error(`not adopted: ${JSON.stringify(result)}`);
  return result.created.ref.replace(/^rule\//, "").replace(/@\d+$/, "");
}

let links = 0;
function link(db: Db, from: string, to: string, type: string): void {
  links += 1;
  const seq = links;
  insert(db, "link", { follows_proposal: 0, seq, id: `acme-l${String(seq).padStart(4, "0")}`, from_ref: from, to_ref: to, type, origin: "deterministic", confidence: null, reason: null, evidence: null, valid_from: "2026-09-01T00:00:00Z", valid_to: null, created_at: "2026-09-01T00:00:00Z", created_by: "code" });
}

afterEach(() => {
  links = 0;
});

describe("overdue (docs/memory.md §3)", () => {
  it("is computed from due and state, and never without a due date", () => {
    const open = { due: "2026-03-20", state: "open" };
    expect(isOverdue(open, "2026-03-21")).toBe(true);
    expect(isOverdue(open, "2026-03-20")).toBe(false);
    expect(isOverdue({ ...open, state: "done" }, "2026-04-01")).toBe(false);
    expect(isOverdue({ due: "none", state: "open" }, "2027-01-01")).toBe(false);
    expect(isOverdue(null, "2027-01-01")).toBe(false);
  });
});

describe("recheck per kind", () => {
  const base = { confirmedAt: "2026-03-12T09:00:00Z", corroboratedAt: null, keyContradicted: false, open: true, due: false };

  it.each([
    ["note", "2026-06-10", true],
    ["note", "2026-06-09", false],
    ["fact", "2027-03-12", true],
    ["commitment", "2026-04-11", true],
    ["resolution", "2036-01-01", false],
    ["event", "2036-01-01", false],
    ["rule", "2026-09-08", true],
  ] as const)("%s on %s: %s", (kind, today, due) => {
    expect(recheckDue({ ...base, kind }, KINDS, 180, today)).toBe(due);
  });

  it("restarts the clock with a corroboration and stales a keyed fact at once", () => {
    expect(recheckDue({ ...base, kind: "note", corroboratedAt: "2026-06-01T00:00:00Z" }, KINDS, 180, "2026-06-10")).toBe(false);
    expect(recheckDue({ ...base, kind: "resolution", keyContradicted: true }, KINDS, 180, "2026-03-13")).toBe(true);
  });

  it("asks again only while a commitment or question is open, and never a commitment with a due date", () => {
    expect(recheckDue({ ...base, kind: "commitment", due: true }, KINDS, 180, "2026-04-11")).toBe(false);
    expect(recheckDue({ ...base, kind: "commitment", open: false }, KINDS, 180, "2026-04-11")).toBe(false);
    expect(recheckDue({ ...base, kind: "question", open: false }, KINDS, 180, "2026-04-11")).toBe(false);
    expect(recheckDue({ ...base, kind: "question" }, KINDS, 180, "2026-04-11")).toBe(true);
  });

  it("reads the facts from the store: a confirmed corroborates link and a younger keyed value", () => {
    const db = scope();
    const older = adopted(db, "fact", "Acme hat vierzig Leute im Team.", { subject: "entity/acme-e0100", key: "headcount", value: "40" });
    expect(recheckFacts(db, older)).toMatchObject({ kind: "fact", corroboratedAt: null, keyContradicted: false });
    link(db, `source/${MAIL}`, `rule/${older}`, "corroborates");
    expect(recheckFacts(db, older)?.corroboratedAt).toBe("2026-09-01T00:00:00Z");
    const younger = proposed(db, "fact", "Acme hat jetzt fünfundfünfzig Leute im Team, sagt Anna.", { subject: "entity/acme-e0100", key: "headcount", value: "55" }, "2026-05-01T09:00:00Z");
    const confirmed = decide(db, younger, { decision: "confirm", version: 1 }, { grantId: "person:1", identity: "anna@example.org", now: NOW, lexical: SETTINGS.lexical, structure: DECIDE_STRUCTURE });
    expect(confirmed.ok).toBe(true);
    expect(recheckFacts(db, older)?.keyContradicted).toBe(true);
    expect(recheckFacts(db, younger)?.keyContradicted).toBe(false);
  });
});

describe("answered questions", () => {
  it("closes an open question once a confirmed entry answers it through a confirmed link", async () => {
    const db = scope();
    const question = adopted(db, "question", "Wer schickt die Preisliste an den Einkauf?", { asked_by: "entity/acme-e0001", asked_of: null });
    const answer = adopted(db, "fact", "Bernd schickt die Preisliste an den Einkauf.", { subject: "entity/acme-e0002", key: null, value: null });
    expect(answeredQuestions(db, "acme")).toEqual([]);
    link(db, `rule/${answer}`, `rule/${question}`, "answers");
    const found = answeredQuestions(db, "acme");
    expect(found).toEqual([{ scope: "acme", question: `rule/${question}@2`, answeredBy: `rule/${answer}@2`, quote: QUOTE, sourceRef: `source/${MAIL}` }]);
    const state = new FakeEntryStatePort();
    expect(await applyAnswers(db, "acme", state)).toEqual([{ outcome: "changed", ref: `rule/${question}@2` }]);
  });

});
