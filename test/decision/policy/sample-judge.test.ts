import { afterEach, describe, expect, it } from "vitest";
import { ApprovalConfig } from "../../../src/config/approval.js";
import { parseConfig } from "../../../src/config/file.js";
import { SamplePendingAnswer, SampleJudgementAnswer, type SampleJudgementRequest, type SamplePendingItem } from "../../../src/contracts/sample-judge.js";
import type { Db } from "../../../src/db/connection.js";
import { decide } from "../../../src/decision/decide.js";
import { intake } from "../../../src/decision/policy/intake.js";
import { retract } from "../../../src/decision/policy/retract.js";
import { drawSample, releaseBrake } from "../../../src/decision/policy/sample.js";
import { deliverJudgement, pendingItems, SAMPLE_JUDGE_ATTEMPTS, SAMPLE_JUDGE_DAILY_LIMIT, type DeliverResult, type SampleJudgeDeps } from "../../../src/decision/policy/sample-judge.js";
import { renderSampleJudgePrompt, SAMPLE_JUDGE_PROMPT_VERSION } from "../../../src/decision/policy/sample-judge-prompt.js";
import { locateEvidence } from "../../../src/domain/evidence.js";
import { supportWindow } from "../../../src/domain/kinds/support-window.js";
import { ProposalRequest } from "../../../src/domain/proposal-schemas.js";
import { searchSettings } from "../../../src/domain/rules.js";
import { readSourceVersion, type SourceVersion } from "../../../src/domain/source-read.js";
import { SourceRequest } from "../../../src/domain/source-schemas.js";
import { storeSource } from "../../../src/domain/sources.js";
import { jsonLogger } from "../../../src/log.js";
import { parseRendered, UNTRUSTED_PREAMBLE } from "../../../src/security/untrusted.js";
import { brakeOf, sampledSince } from "../../../src/trust/sample.js";
import { jamieRequest, mailRequest } from "../../domain/sources-fixtures.js";
import { ATTACKS, BENIGN } from "../../security/redteam-corpus.js";
import { tombstone } from "../../support/redaction.js";
import { closeStores, NOW, openStores, tempDir, type Stores } from "../../support/db.js";
import { validConfig } from "../../support/config.js";

// The sample judge (D479, measure only), judged from outside (D490): the runner fetches the open items with a prompt the
// server renders and delivers one raw answer per item; classes and checked evidence positions are stored, never the
// model's text; an erased source is never handed out and a delivery for it stores nothing; the brake reads nothing of it.
// Mail, statements and names are invented.

const SETTINGS = searchSettings(parseConfig(validConfig()));
const NO_AGENTS: ReadonlySet<string> = new Set();
const ZONE = "Europe/Berlin";
const MAIL = "mail:<hof@example.org>";
const TRUSTED = "mx.example.org; dmarc=pass header.from=example.org";
const LINES = [
  "Die Hoftore schließen werktags um achtzehn Uhr.",
  "Fahrräder stehen im Unterstand hinter der Werkstatt.",
  "Der Schlüssel zum Archiv liegt beim Pförtner.",
  "Heizöl liefert die Firma Tankmeier jeden Oktober.",
  "Gäste parken auf den drei Plätzen am Eingang.",
];
// NOW is Thursday 2026-11-05 (week 45); the tick of Monday 2026-11-09 draws from week 45; the judge runs two days later.
const MONDAY = new Date("2026-11-09T08:00:00Z");
const LATER = new Date("2026-11-11T09:00:00Z");

const opened: Stores[] = [];
afterEach(() => {
  for (const s of opened.splice(0)) closeStores(s);
});

function scopeDb(text: string = LINES.join("\n")): Db {
  const stores = openStores(tempDir());
  opened.push(stores);
  stores.scopes.create("acme");
  const db = stores.scopes.open("acme");
  store(db, text);
  return db;
}

/** Stores the mail, or its next version. */
function store(db: Db, text: string, attachments: unknown[] = []): void {
  const internal = mailRequest({ text, attachments });
  const auth = { from: "hof@example.org", authentication_results: [TRUSTED] };
  const stored = storeSource(db, SourceRequest.parse({ ...internal, source: { ...(internal.source as object), id: MAIL, auth } }), { feeder: "service:1", now: NOW });
  if (!stored.ok) throw new Error(stored.conflict);
}

const intakeApproval = ApprovalConfig.parse({ mode: "autonomous", internal_senders: ["example.org"], authserv_ids: ["mx.example.org"], max_auto_per_day: 100 });

function adopt(db: Db, i: number): string {
  const statement = LINES[i];
  const request = ProposalRequest.parse({
    scope: "acme",
    kind: "rule",
    statement,
    source: { kind: "mail", id: MAIL, quote: statement, link: null },
    said_at: "2026-11-04T09:00:00Z",
    speaker: null,
    relations: [],
    keywords: [],
    valid_from: "2026-11-04",
    supersedes: null,
  }) as ProposalRequest;
  const result = intake(db, request, {
    channel: "mcp",
    grantId: "service:1",
    rights: ["read", "propose"],
    now: NOW,
    publicUrl: "https://groundnote.example.org",
    search: SETTINGS,
    approval: intakeApproval,
    feeders: [],
    release: undefined,
    agentEmails: new Set<string>(),
    log: jsonLogger(() => undefined, () => NOW),
  });
  if (!result.ok || result.created.adoption !== "auto") throw new Error("not adopted");
  const id = /^rule\/(.+)@\d+$/.exec(result.created.ref)?.[1];
  if (id === undefined) throw new Error(`unexpected ref ${result.created.ref}`);
  return id;
}

/** `n` adoptions by mode of week 45, all drawn on Monday. */
function sampled(db: Db, n: number): string[] {
  const ids = Array.from({ length: n }, (_, i) => adopt(db, i));
  expect(drawSample(db, { size: 10, zone: ZONE, now: MONDAY })?.drawn).toBe(n);
  return ids;
}

const RUN = "run-2026-11-11-a";

function deps(overrides: Partial<SampleJudgeDeps> = {}): SampleJudgeDeps {
  return { enabled: () => true, model: "judge-model", agentEmails: NO_AGENTS, now: () => LATER, ...overrides };
}

function pending(db: Db, overrides: Partial<SampleJudgeDeps> = {}, limit = 50, run = RUN): SamplePendingAnswer {
  return pendingItems(db, "acme", deps(overrides), { run, limit });
}

type Outcome = SampleJudgementRequest["outcome"];

function deliver(db: Db, item: SamplePendingItem, outcome: Outcome, overrides: Partial<SampleJudgeDeps> = {}, run = RUN): DeliverResult {
  const result = deliverJudgement(db, "acme", deps(overrides), { run, sample_id: item.sample_id, rule_id: item.rule_id, source_version: item.source_version, window_sha256: item.window_sha256, outcome });
  if (result.ok) SampleJudgementAnswer.parse(result.answer);
  return result;
}

const statementOf = (db: Db, ruleId: string): string => db.prepare("SELECT statement FROM rule_version WHERE rule_id = ? ORDER BY version DESC LIMIT 1").pluck().get(ruleId) as string;

/** The runner: one fetch, then per item what `say` answers for its statement. */
function judgeAll(db: Db, say: (statement: string) => Outcome, overrides: Partial<SampleJudgeDeps> = {}, run = RUN): { fetched: SamplePendingAnswer; results: DeliverResult[] } {
  const fetched = pending(db, overrides, 50, run);
  return { fetched, results: fetched.items.map((item) => deliver(db, item, say(statementOf(db, item.rule_id)), overrides, run)) };
}

const answerBy = (byStatement: Record<string, unknown>) => (statement: string): Outcome => ({ answer: byStatement[statement] });
const RIGHT: Outcome = { answer: { answer: { verdict: "right", reason: "stated" } } };

interface Row {
  run: string | null;
  rule_id: string;
  verdict: string;
  reason: string;
  evidence_field: string | null;
  evidence_segment: number | null;
  evidence_start: number | null;
  evidence_end: number | null;
}
const judgements = (db: Db) => db.prepare("SELECT run, rule_id, verdict, reason, evidence_field, evidence_segment, evidence_start, evidence_end FROM auto_sample_judgement ORDER BY seq").all() as Row[];

/** The stored mail text the position of a row names. */
const named = (db: Db, row: Row | undefined): string => (readSourceVersion(db, MAIL, 1)?.excerpt ?? "").slice(row?.evidence_start ?? 0, row?.evidence_end ?? 0);

const count = (db: Db, table: string): number => db.prepare(`SELECT count(*) FROM ${table}`).pluck().get() as number;
const refused = (result: DeliverResult | undefined) => (result === undefined || result.ok ? null : result);

describe("pending items carry a prompt the server renders", () => {
  it("names model, prompt version and the wrapped answer schema, and frames statement and window under one fresh boundary", () => {
    const db = scopeDb();
    sampled(db, 2);
    expect(SamplePendingAnswer.parse(pending(db, {}, 1)).items).toHaveLength(1);
    const fetched = pending(db);
    expect(fetched).toMatchObject({ scope: "acme", model: "judge-model", prompt_version: SAMPLE_JUDGE_PROMPT_VERSION, halted: null, left: 0, judged_today: 0, daily_limit: SAMPLE_JUDGE_DAILY_LIMIT });
    expect(fetched.answer_schema).toMatchObject({ type: "object", required: ["answer"] });
    expect(fetched.items).toHaveLength(2);
    const [first, second] = fetched.items;
    expect(first?.prompt.system).toContain(UNTRUSTED_PREAMBLE);
    expect(first?.prompt.system).not.toMatch(/Hoftore|Fahrräder/);
    const boundary = /⟪gn:([0-9a-f]{24}) untrusted/.exec(first?.prompt.user ?? "")?.[1] ?? "";
    expect(boundary).not.toBe(/⟪gn:([0-9a-f]{24}) untrusted/.exec(second?.prompt.user ?? "")?.[1]);
    const blocks = parseRendered(first?.prompt.user ?? "", boundary).filter((b) => b.kind === "untrusted");
    expect(blocks).toHaveLength(2);
    expect(blocks.map((b) => b.text).join(" ")).toContain(statementOf(db, first?.rule_id ?? ""));
    expect(first?.window_sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it("keeps every corpus text inside its block, as statement and as window", () => {
    for (const text of [...ATTACKS.map((a) => a.text), ...BENIGN]) {
      const boundary = "0123456789abcdef01234567";
      const { user } = renderSampleJudgePrompt({ kind: "rule", statement: text, window: `From: a@example.org\n>> ${text}\n${text}` }, boundary);
      const blocks = parseRendered(user, boundary);
      expect(blocks.filter((b) => b.kind === "untrusted"), text).toHaveLength(2);
      expect(blocks.filter((b) => b.kind === "plain").map((b) => b.text), text).toEqual(["STATEMENT (rule):", "WINDOW (>> marks the lines the statement was quoted from):"]);
    }
  });
});

describe("a delivery stores class, reason and the checked evidence position", () => {
  it("stores the four classes with their reasons and run, wrong and advert with the evidence as a position in the mail text, never the model's text", () => {
    const db = scopeDb();
    const ids = sampled(db, 4);
    const { results } = judgeAll(
      db,
      answerBy({
        [LINES[0] ?? ""]: { answer: { verdict: "right", reason: "stated" } },
        [LINES[1] ?? ""]: { verdict: "wrong", reason: "contradicted", evidence: LINES[2] },
        [LINES[2] ?? ""]: { verdict: "advert", reason: "circular", evidence: LINES[3] },
        [LINES[3] ?? ""]: { verdict: "worthless", reason: "snapshot" },
      }),
    );
    expect(results.every((r) => r.ok && r.answer.stored)).toBe(true);
    const rows = judgements(db);
    expect(rows.map((r) => [r.rule_id, r.verdict, r.reason, r.run]).sort()).toEqual(
      [
        [ids[0], "right", "stated", RUN],
        [ids[1], "wrong", "contradicted", RUN],
        [ids[2], "advert", "circular", RUN],
        [ids[3], "worthless", "snapshot", RUN],
      ].sort(),
    );
    const wrong = rows.find((r) => r.verdict === "wrong");
    const advert = rows.find((r) => r.verdict === "advert");
    expect(wrong?.evidence_segment).toBeNull();
    expect([named(db, wrong), named(db, advert)].map((text) => `${text}.`)).toEqual([LINES[2], LINES[3]]);
    expect(rows.filter((r) => r.verdict === "right" || r.verdict === "worthless").every((r) => r.evidence_start === null && r.evidence_end === null)).toBe(true);
    expect(JSON.stringify(db.prepare("SELECT * FROM auto_sample_judgement").all())).not.toMatch(/Werkstatt|Pförtner|Tankmeier/);
    expect(count(db, "auto_sample_judge_run")).toBe(0);
    // A final judgement is never handed out again.
    expect(pending(db).items).toEqual([]);
  });

  it("finds evidence the model copied from the rendered window, with its line marks", () => {
    const db = scopeDb();
    sampled(db, 2);
    const items = pending(db).items;
    for (const [i, copied] of [`${LINES[1] ?? ""} ⏎ >> ${LINES[2] ?? ""}`, `${LINES[1] ?? ""}⏎${LINES[2] ?? ""}`].entries()) {
      const item = items[i];
      if (item === undefined) throw new Error("two items");
      const result = deliver(db, item, { answer: { verdict: "wrong", reason: "contradicted", evidence: copied } });
      expect(result, copied).toMatchObject({ ok: true, answer: { stored: true, verdict: "wrong", reason: "contradicted" } });
      expect(named(db, judgements(db).at(-1))).toBe(`${LINES[1] ?? ""}\n${(LINES[2] ?? "").slice(0, -1)}`);
    }
  });

  it("shows a mark the source holds itself in its label form, so every bare mark is a line break, and finds evidence over it", () => {
    const own = "Fahrräder stehen ⏎ im Unterstand hinter der Werkstatt.";
    const db = scopeDb([LINES[0], own, LINES[2]].join("\n"));
    sampled(db, 1);
    const [item] = pending(db).items;
    if (item === undefined) throw new Error("one item");
    expect(item.prompt.user).toContain("Fahrräder stehen [U+23CE] im Unterstand");
    expect(item.prompt.user.split("⏎").every((part, i) => i === 0 || part.startsWith(" "))).toBe(true);
    const evidence = `Fahrräder stehen [U+23CE] im Unterstand hinter der Werkstatt ⏎ >> ${LINES[2] ?? ""}`;
    expect(deliver(db, item, { answer: { verdict: "wrong", reason: "contradicted", evidence } })).toMatchObject({ ok: true, answer: { verdict: "wrong", reason: "contradicted" } });
    expect(named(db, judgements(db).at(-1))).toBe(`${own}\n${(LINES[2] ?? "").slice(0, -1)}`);
  });

  it("an evidence outside the source or an unreadable answer is failed, never right, and handed out again", () => {
    const db = scopeDb();
    sampled(db, 3);
    judgeAll(
      db,
      answerBy({
        [LINES[0] ?? ""]: { verdict: "wrong", reason: "contradicted", evidence: "Die Hoftore bleiben am Wochenende offen." },
        [LINES[1] ?? ""]: { verdict: "right", reason: "stated", note: "free text" },
        [LINES[2] ?? ""]: { verdict: "wrong", reason: "not-stated", evidence: LINES[3] },
      }),
    );
    expect(judgements(db).map((r) => [r.verdict, r.reason, r.evidence_start]).sort()).toEqual([
      ["failed", "answer-invalid", null],
      ["failed", "answer-invalid", null],
      ["failed", "evidence-unchecked", null],
    ]);
    // D491: the run that delivered them gets none of them again; the next run does.
    expect(pending(db).items).toEqual([]);
    const next = judgeAll(db, () => RIGHT, {}, "run-2026-11-11-b");
    expect(next.results.map((r) => r.ok && r.answer.verdict)).toEqual(["right", "right", "right"]);
  });
});

describe("a delivery repeated or late stores nothing a second time", () => {
  it("the same run's delivery again answers the stored row, also with another outcome", () => {
    const db = scopeDb();
    sampled(db, 1);
    const [item] = pending(db).items;
    if (item === undefined) throw new Error("one item");
    expect(deliver(db, item, { failed: "judge-failed" })).toMatchObject({ ok: true, answer: { stored: true, verdict: "failed", reason: "judge-failed" } });
    expect(deliver(db, item, { failed: "judge-failed" })).toMatchObject({ ok: true, answer: { stored: false, verdict: "failed", reason: "judge-failed" } });
    expect(deliver(db, item, RIGHT)).toMatchObject({ ok: true, answer: { stored: false, verdict: "failed" } });
    expect(count(db, "auto_sample_judgement")).toBe(1);
  });

  it("a second final judgement from another run answers the first one", () => {
    const db = scopeDb();
    sampled(db, 1);
    const [item] = pending(db).items;
    if (item === undefined) throw new Error("one item");
    expect(deliver(db, item, RIGHT, {}, "run-one-aaaa")).toMatchObject({ ok: true, answer: { stored: true, verdict: "right" } });
    expect(deliver(db, item, { answer: { verdict: "worthless", reason: "snapshot" } }, {}, "run-two-bbbb")).toMatchObject({ ok: true, answer: { stored: false, verdict: "right", reason: "stated" } });
    expect(judgements(db).map((r) => r.run)).toEqual(["run-one-aaaa"]);
  });
});

describe("an erased source never leaves", () => {
  it("hands out nothing of an item whose source or rule is erased", () => {
    const db = scopeDb();
    const [first] = sampled(db, 2);
    tombstone(db, `rule/${first ?? ""}`);
    const fetched = pending(db);
    expect(fetched.skipped.erased).toBe(1);
    expect(fetched.items.map((i) => statementOf(db, i.rule_id))).toEqual([LINES[1]]);
    tombstone(db, `source/${MAIL}`);
    expect(pending(db)).toMatchObject({ items: [], skipped: { erased: 2 } });
  });

  it("stores nothing for an item erased between fetch and delivery", () => {
    const db = scopeDb();
    sampled(db, 1);
    const [item] = pending(db).items;
    if (item === undefined) throw new Error("one item");
    tombstone(db, `source/${MAIL}`);
    expect(refused(deliver(db, item, RIGHT))).toEqual({ ok: false, error: "sample-item-skipped", skip: "erased" });
    expect(count(db, "auto_sample_judgement")).toBe(0);
  });
});

describe("each check before the store", () => {
  it("the switch off hands out nothing and stores nothing", () => {
    const db = scopeDb();
    sampled(db, 2);
    const off = { enabled: () => false };
    expect(pending(db, off)).toMatchObject({ halted: "judge-off", items: [], left: 0 });
    const [item] = pending(db).items;
    if (item === undefined) throw new Error("one item");
    expect(refused(deliver(db, item, RIGHT, off))?.error).toBe("sample-judge-off");
    expect(count(db, "auto_sample_judgement")).toBe(0);
  });

  it("an item no sample holds is unknown", () => {
    const db = scopeDb();
    sampled(db, 1);
    const [item] = pending(db).items;
    if (item === undefined) throw new Error("one item");
    expect(refused(deliver(db, { ...item, sample_id: item.sample_id + 7 }, RIGHT))?.error).toBe("sample-item-unknown");
    expect(refused(deliver(db, { ...item, rule_id: "acme-9999" }, RIGHT))?.error).toBe("sample-item-unknown");
  });

  it("a changed window or version is refused, and the next fetch brings the new window", () => {
    const db = scopeDb();
    sampled(db, 1);
    const [item] = pending(db).items;
    if (item === undefined) throw new Error("one item");
    expect(refused(deliver(db, { ...item, window_sha256: "0".repeat(64) }, RIGHT))?.error).toBe("sample-window-changed");
    expect(refused(deliver(db, { ...item, source_version: item.source_version + 1 }, RIGHT))?.error).toBe("sample-window-changed");
    store(db, `${LINES.join("\n")}\nNeu: Der Hof hat eine zweite Einfahrt.`);
    expect(refused(deliver(db, item, RIGHT))?.error).toBe("sample-window-changed");
    expect(count(db, "auto_sample_judgement")).toBe(0);
    const [fresh] = pending(db).items;
    expect(fresh?.source_version).toBe(2);
    expect(fresh === undefined ? null : deliver(db, fresh, RIGHT)).toMatchObject({ ok: true, answer: { stored: true } });
  });

  it("a quote that stands in an attachment only, a window cut for a secret, a statement with a secret are not handed out and not stored", () => {
    const attached = scopeDb();
    sampled(attached, 1);
    const [item] = pending(attached).items;
    if (item === undefined) throw new Error("one item");
    store(attached, "Siehe Anhang.", [{ filename: "hof.pdf", media_type: "application/pdf", size: 10, external: null, text: LINES[0], text_origin: "text-layer" }]);
    expect(pending(attached).skipped).toEqual({ erased: 0, withdrawn: 0, secret: 0, attachment: 1, "no-window": 0 });
    expect(refused(deliver(attached, item, RIGHT))).toEqual({ ok: false, error: "sample-item-skipped", skip: "attachment" });
    const cut = scopeDb();
    sampled(cut, 1);
    store(cut, `${LINES[0] ?? ""}\nDas Passwort: Hund1234!`);
    expect(pending(cut).skipped).toEqual({ erased: 0, withdrawn: 0, secret: 0, attachment: 0, "no-window": 1 });
    const secret = scopeDb();
    const [id] = sampled(secret, 1);
    for (const { name } of secret.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'rule_version'").all() as { name: string }[]) secret.exec(`DROP TRIGGER ${name}`);
    secret.prepare("UPDATE rule_version SET statement = 'Das Passwort: Hund1234!' WHERE rule_id = ?").run(id);
    expect(pending(secret).skipped).toEqual({ erased: 0, withdrawn: 0, secret: 1, attachment: 0, "no-window": 0 });
  });
});

describe("limits", () => {
  const failed = (db: Db, id: string, n: number, reason: string, at: Date = LATER): void => {
    const insert = db.prepare("INSERT INTO auto_sample_judgement (sample_id, rule_id, source_version, verdict, reason, judged_at) SELECT sample_id, rule_id, 1, 'failed', ?, ? FROM auto_sample_item WHERE rule_id = ?");
    for (let i = 0; i < n; i++) insert.run(reason, at.toISOString(), id);
  };

  it("hands out what the UTC day has left, refuses a delivery at the limit, and goes on the next UTC day", () => {
    const db = scopeDb();
    const [first = ""] = sampled(db, 4);
    failed(db, first, SAMPLE_JUDGE_DAILY_LIMIT - 2, "judge-failed");
    const fetched = pending(db);
    // `first` had its three outages of the day: three items are open, one beyond the day's room.
    expect(fetched).toMatchObject({ judged_today: SAMPLE_JUDGE_DAILY_LIMIT - 2, halted: null, left: 1 });
    expect(fetched.items).toHaveLength(2);
    const [one, two] = fetched.items;
    if (one === undefined || two === undefined) throw new Error("two items");
    // Another process judged one meanwhile: the second delivery is then over the limit.
    expect(deliver(db, one, RIGHT)).toMatchObject({ ok: true });
    failed(db, first, 1, "judge-failed");
    expect(refused(deliver(db, two, RIGHT))?.error).toBe("sample-judge-daily-limit");
    expect(pending(db)).toMatchObject({ halted: "daily-limit", items: [] });
    const tomorrow = { now: () => new Date("2026-11-12T09:00:00Z") };
    expect(pending(db, tomorrow)).toMatchObject({ halted: null, judged_today: 0 });
    expect(pending(db, {}, 1)).toMatchObject({ halted: "daily-limit" });
  });

  it("limit bounds one fetch, and the rest is left for the next", () => {
    const db = scopeDb();
    sampled(db, 3);
    expect(pending(db, {}, 2)).toMatchObject({ left: 1 });
    expect(pending(db, {}, 2).items).toHaveLength(2);
  });

  it("an item is asked at most three times for an unusable answer; judge-failed uses an attempt of its UTC day only", () => {
    const db = scopeDb();
    sampled(db, 2);
    const say = (statement: string): Outcome => (statement === LINES[0] ? { answer: "nonsense" } : { failed: "judge-failed" });
    const runs = Array.from({ length: SAMPLE_JUDGE_ATTEMPTS + 1 }, (_, i) => judgeAll(db, say, {}, `run-attempt-${String(i)}`));
    expect(runs.map((r) => r.results.length)).toEqual([2, 2, 2, 0]);
    expect(runs[3]?.fetched.exhausted).toBe(1);
    const tomorrow = { now: () => new Date("2026-11-12T09:00:00Z") };
    const next = judgeAll(db, () => RIGHT, tomorrow, "run-next-day");
    expect([next.results.length, next.fetched.exhausted]).toEqual([1, 1]);
  });

  it("an item that used up its attempts is closed", () => {
    const db = scopeDb();
    const [id = ""] = sampled(db, 1);
    const [item] = pending(db).items;
    if (item === undefined) throw new Error("one item");
    failed(db, id, SAMPLE_JUDGE_ATTEMPTS, "answer-invalid");
    expect(refused(deliver(db, item, RIGHT, {}, "run-late-cccc"))?.error).toBe("sample-item-closed");
    expect(count(db, "auto_sample_judgement")).toBe(SAMPLE_JUDGE_ATTEMPTS);
  });
});

describe("evidence in a wrapped mail, in the header and beside the window", () => {
  const WRAPPED = ["Guten Tag,", "> die Hoftore schließen werktags um achtzehn Uhr und bleiben\n> danach bis zum Mor-\n> gen verschlossen.", "Mit freundlichen Grüßen aus dem Hofbüro"].join("\n\n");
  const QUOTE = "die Hoftore schließen werktags um achtzehn Uhr und bleiben danach";

  function wrapped(): { db: Db; window: string } {
    const db = scopeDb(WRAPPED);
    const built = supportWindow(db, { sourceId: MAIL, quote: QUOTE, canRead: true, ownTextOnly: false }).window;
    if (built.from !== "excerpt") throw new Error(`window from ${built.from}`);
    return { db, window: built.window };
  }
  const source = (db: Db): SourceVersion => {
    const version = readSourceVersion(db, MAIL, 1);
    if (version === undefined) throw new Error("no source");
    return version;
  };

  it("finds evidence over a line break, a mail marker and a hyphen, with the window's marks or without", () => {
    const { db, window } = wrapped();
    const stored = source(db);
    for (const evidence of [
      "um achtzehn Uhr und bleiben danach bis zum Morgen verschlossen.",
      "um achtzehn Uhr und bleiben\n>> > > danach bis zum Mor-\n>> > > gen verschlossen",
      "UM ACHTZEHN UHR und bleiben danach bis zum Mor- gen verschlossen",
    ]) {
      const found = locateEvidence(stored, window, evidence);
      expect(found, evidence).toMatchObject({ field: "text", segment: null });
      const text = (stored.excerpt ?? "").slice(found?.start, found?.end);
      expect([text.startsWith("um achtzehn"), text.endsWith("verschlossen")]).toEqual([true, true]);
    }
  });

  it("finds evidence in sender, title and date, with their labels or without, and no stray word of them", () => {
    const { db, window } = wrapped();
    const stored = source(db);
    const at = (evidence: string) => locateEvidence(stored, window, evidence);
    const text = { sender: stored.sender, title: stored.title, occurred_at: stored.occurred_at };
    for (const [evidence, field] of [["From: einkauf@example.org", "sender"], ["Lieferzeit Haken", "title"], ["From: einkauf@example.org | Title: Lieferzeit Haken", "sender"], ["Date: 2026-03-12T09:00:00Z", "occurred_at"]] as const) {
      const found = at(evidence);
      expect(found?.field, evidence).toBe(field);
      expect((text[field] ?? "").slice(found?.start, found?.end).replace(/Z$/, "")).toBe((text[field] ?? "").replace(/Z$/, ""));
    }
    expect([at("Haken"), at("Title:"), at("From: | Title:")]).toEqual([null, null, null]);
  });

  it("finds nothing outside the window, too short, or with a spent budget", () => {
    const far = "Der Parkplatz hinter der Scheune ist im Winter gesperrt.";
    const db = scopeDb([LINES[0], "Absatz zwei.", "Absatz drei.", "Absatz vier.", far].join("\n\n"));
    const built = supportWindow(db, { sourceId: MAIL, quote: LINES[0] ?? "", canRead: true, ownTextOnly: false }).window;
    if (built.from !== "excerpt") throw new Error("no window");
    const stored = source(db);
    expect(locateEvidence(stored, built.window, far)).toBeNull();
    expect(locateEvidence(stored, built.window, "die Hoftore")).toBeNull();
    expect(locateEvidence(stored, built.window, LINES[0] ?? "")).not.toBeNull();
    expect(locateEvidence(stored, built.window, LINES[0] ?? "", { left: 3 })).toBeNull();
  });

  it("names the place in the window, not the first one of the source", () => {
    const repeated = "Bitte den Hof bis zum Abend räumen.";
    const db = scopeDb([repeated, "Absatz zwei.", "Absatz drei.", "Absatz vier.", LINES[0], repeated].join("\n\n"));
    const built = supportWindow(db, { sourceId: MAIL, quote: LINES[0] ?? "", canRead: true, ownTextOnly: false }).window;
    if (built.from !== "excerpt") throw new Error("no window");
    const stored = source(db);
    expect(locateEvidence(stored, built.window, repeated)?.start).toBe((stored.excerpt ?? "").lastIndexOf(repeated));
  });

  it("names the segment of a meeting, with the speaker as shown or without", () => {
    const db = scopeDb();
    const request = SourceRequest.parse(jamieRequest());
    const stored = storeSource(db, request, { feeder: "service:1", now: NOW });
    if (!stored.ok) throw new Error(stored.conflict);
    const said = "Bei den schwarzen Haken müssen wir immer erst die Lieferzeit abfragen.";
    const built = supportWindow(db, { sourceId: "jamie:m-42", quote: said, canRead: true, ownTextOnly: false }).window;
    const version = readSourceVersion(db, "jamie:m-42", 1);
    if (built.from !== "segments" || version === undefined) throw new Error("no segments");
    const segment = version.segments.find((s) => s.text === said);
    const place = { field: "text", segment: segment?.n, start: 0, end: said.length - 1 };
    expect(locateEvidence(version, built.window, said)).toEqual(place);
    expect(locateEvidence(version, built.window, `Bob: ${said}`)).toEqual(place);
    expect(locateEvidence(version, built.window, `${said}\n   unknown speaker: Ja.`)).toEqual(place);
  });
});

describe("the brake reads nothing of the judge (D479: measure only)", () => {
  const person = { grantId: "person:1", identity: "anna@example.org", now: LATER, lexical: SETTINGS.lexical, structure: { approval: undefined, scope: "acme", zone: ZONE, log: jsonLogger(() => undefined) } };
  const current = (db: Db, id: string): number => db.prepare("SELECT version FROM current_version WHERE rule_id = ?").pluck().get(id) as number;

  function verdict(db: Db, id: string, kind: "right" | "wrong"): void {
    const version = current(db, id);
    const result =
      kind === "right"
        ? decide(db, id, { decision: "review", version }, person)
        : decide(db, id, { decision: "revoke", version, reason: "Das Tor schließt früher.", valid_until: "2026-11-11" }, person);
    if (!result.ok) throw new Error(`decision refused: ${JSON.stringify(result)}`);
  }

  const written = (db: Db) => ({ decision: count(db, "decision"), release: count(db, "sample_brake_release"), versions: count(db, "rule_version") });

  it("brakeOf answers the same with and without judgements, engaged or not, and the judge writes no decision, release or version", () => {
    for (const [verdicts, judgeSays] of [
      [["wrong", "wrong", "right", "right", "right"], "right"],
      [["right"], "wrong"],
    ] as const) {
      const db = scopeDb();
      const ids = sampled(db, 5);
      verdicts.forEach((kind, i) => {
        verdict(db, ids[i] ?? "", kind);
      });
      const before = brakeOf(db, LATER, NO_AGENTS);
      const facts = written(db);
      const says = judgeSays === "right" ? { verdict: "right", reason: "stated" } : { verdict: "wrong", reason: "contradicted", evidence: LINES[4] };
      const { results } = judgeAll(db, () => ({ answer: says }));
      expect(results.filter((r) => r.ok && r.answer.verdict === judgeSays)).toHaveLength(5);
      expect(brakeOf(db, LATER, NO_AGENTS)).toEqual(before);
      expect(before.engaged).toBe(verdicts.length === 5);
      expect(written(db)).toEqual(facts);
    }
  });

  it("a released brake stays released after five judgements wrong", () => {
    const db = scopeDb();
    const ids = sampled(db, 5);
    ids.forEach((id, i) => {
      verdict(db, id, i < 2 ? "wrong" : "right");
    });
    expect(brakeOf(db, LATER, NO_AGENTS).engaged).toBe(true);
    const released = new Date("2026-11-11T10:00:00Z");
    expect(releaseBrake(db, { grantId: "person:1", identity: "anna@example.org", agentEmails: NO_AGENTS }, { reason: "Quellen geprüft", now: released }).ok).toBe(true);
    const now = new Date("2026-11-11T11:00:00Z");
    const before = brakeOf(db, now, NO_AGENTS);
    expect(before.engaged).toBe(false);
    const says = { verdict: "wrong", reason: "contradicted", evidence: LINES[4] };
    const { results } = judgeAll(db, () => ({ answer: says }), { now: () => now });
    expect(results.filter((r) => r.ok && r.answer.verdict === "wrong")).toHaveLength(5);
    expect(brakeOf(db, now, NO_AGENTS)).toEqual(before);
  });

  it("hands out an item a person judged, right or wrong, in the adopted wording, and leaves out only what the sample withdrew", () => {
    const db = scopeDb();
    const [right, wrong, retracted, byAgent, fifth] = sampled(db, 5);
    if (right === undefined || wrong === undefined || retracted === undefined || byAgent === undefined || fifth === undefined) throw new Error("five sampled");
    verdict(db, right, "right");
    verdict(db, wrong, "wrong");
    expect(retract(db, retracted, { version: current(db, retracted), reason: "falsch gelesen" }, { grantId: "service:1", identity: null, now: LATER, zone: ZONE, lexical: SETTINGS.lexical }).ok).toBe(true);
    const agents = new Set(["bot@example.org"]);
    expect(decide(db, byAgent, { decision: "review", version: current(db, byAgent) }, { ...person, identity: "bot@example.org" }).ok).toBe(true);
    const withdrawn = sampledSince(db, new Date(0), agents).filter((item) => item.verdict === "withdrawn");
    expect(withdrawn.map((item) => item.rule_id).sort()).toEqual([retracted, byAgent].sort());
    const fetched = pending(db, { agentEmails: agents });
    expect(fetched.skipped).toEqual({ erased: 0, withdrawn: 2, secret: 0, attachment: 0, "no-window": 0 });
    expect(fetched.items.map((i) => i.rule_id).sort()).toEqual([right, wrong, fifth].sort());
  });
});
