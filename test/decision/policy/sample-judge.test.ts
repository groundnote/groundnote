import { afterEach, describe, expect, it } from "vitest";
import { ApprovalConfig } from "../../../src/config/approval.js";
import { parseConfig } from "../../../src/config/file.js";
import { FakeSampleJudgePort } from "../../../src/contracts/fakes/index.js";
import type { SampleJudgeRequest, SampleJudgeResult } from "../../../src/contracts/ports.js";
import type { Db } from "../../../src/db/connection.js";
import { decide } from "../../../src/decision/decide.js";
import { intake } from "../../../src/decision/policy/intake.js";
import { retract } from "../../../src/decision/policy/retract.js";
import { drawSample, releaseBrake } from "../../../src/decision/policy/sample.js";
import { judgeSample, SAMPLE_JUDGE_ATTEMPTS, SAMPLE_JUDGE_DAILY_LIMIT, type SampleJudgeDeps } from "../../../src/decision/policy/sample-judge.js";
import { locateEvidence } from "../../../src/domain/evidence.js";
import { supportWindow } from "../../../src/domain/kinds/support-window.js";
import { ProposalRequest } from "../../../src/domain/proposal-schemas.js";
import { searchSettings } from "../../../src/domain/rules.js";
import { readSourceVersion, type SourceVersion } from "../../../src/domain/source-read.js";
import { SourceRequest } from "../../../src/domain/source-schemas.js";
import { storeSource } from "../../../src/domain/sources.js";
import { jsonLogger } from "../../../src/log.js";
import { brakeOf, sampledSince } from "../../../src/trust/sample.js";
import { jamieRequest, mailRequest } from "../../domain/sources-fixtures.js";
import { tombstone } from "../../support/redaction.js";
import { closeStores, NOW, openStores, tempDir, type Stores } from "../../support/db.js";
import { validConfig } from "../../support/config.js";

// The sample judge (D479, measure only) with a fake port: classes and checked evidence positions are stored, never the
// model's text; an erased source is never sent; a budget halts; the brake reads nothing of it. Mail, statements and names
// are invented.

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

function deps(port: FakeSampleJudgePort, overrides: Partial<SampleJudgeDeps> = {}): SampleJudgeDeps {
  return { enabled: () => true, judge: port, budgetShare: () => 0, agentEmails: NO_AGENTS, now: () => LATER, ...overrides };
}

const answerBy = (byStatement: Record<string, unknown>) => (request: SampleJudgeRequest): SampleJudgeResult => ({ judged: true, answer: byStatement[request.statement] });

interface Row {
  rule_id: string;
  verdict: string;
  reason: string;
  evidence_field: string | null;
  evidence_segment: number | null;
  evidence_start: number | null;
  evidence_end: number | null;
}
const judgements = (db: Db) => db.prepare("SELECT rule_id, verdict, reason, evidence_field, evidence_segment, evidence_start, evidence_end FROM auto_sample_judgement ORDER BY seq").all() as Row[];

/** The stored mail text the position of a row names. */
const named = (db: Db, row: Row | undefined): string => (readSourceVersion(db, MAIL, 1)?.excerpt ?? "").slice(row?.evidence_start ?? 0, row?.evidence_end ?? 0);

const count = (db: Db, table: string): number => db.prepare(`SELECT count(*) FROM ${table}`).pluck().get() as number;

describe("the sample judge stores class, reason and the checked evidence position", () => {
  it("stores the four classes with their reasons, wrong and advert with the evidence as a position in the mail text, never the model's text", async () => {
    const db = scopeDb();
    const ids = sampled(db, 4);
    const port = new FakeSampleJudgePort(
      answerBy({
        [LINES[0] ?? ""]: { verdict: "right", reason: "stated" },
        [LINES[1] ?? ""]: { verdict: "wrong", reason: "contradicted", evidence: LINES[2] },
        [LINES[2] ?? ""]: { verdict: "advert", reason: "circular", evidence: LINES[3] },
        [LINES[3] ?? ""]: { verdict: "worthless", reason: "snapshot" },
      }),
    );
    const answer = await judgeSample(db, "acme", deps(port), { dryRun: false });
    expect(answer).toMatchObject({ examined: 4, judged: 4, halted: null, left: 0, verdicts: { right: 1, wrong: 1, advert: 1, worthless: 1, failed: 0 } });
    expect(port.sent.map((r) => r.window).every((w) => w.includes(LINES[0] ?? "-"))).toBe(true);
    const rows = judgements(db);
    expect(rows.map((r) => [r.rule_id, r.verdict, r.reason]).sort()).toEqual(
      [
        [ids[0], "right", "stated"],
        [ids[1], "wrong", "contradicted"],
        [ids[2], "advert", "circular"],
        [ids[3], "worthless", "snapshot"],
      ].sort(),
    );
    const wrong = rows.find((r) => r.verdict === "wrong");
    const advert = rows.find((r) => r.verdict === "advert");
    expect(wrong?.evidence_segment).toBeNull();
    expect([named(db, wrong), named(db, advert)].map((text) => `${text}.`)).toEqual([LINES[2], LINES[3]]);
    expect(rows.filter((r) => r.verdict === "right" || r.verdict === "worthless").every((r) => r.evidence_start === null && r.evidence_end === null)).toBe(true);
    expect(JSON.stringify(db.prepare("SELECT * FROM auto_sample_judgement").all())).not.toMatch(/Werkstatt|Pförtner|Tankmeier/);
    expect(db.prepare("SELECT examined, judged, failed, halted FROM auto_sample_judge_run").all()).toEqual([{ examined: 4, judged: 4, failed: 0, halted: null }]);
    // A final judgement is never asked again.
    const again = await judgeSample(db, "acme", deps(port), { dryRun: false });
    expect({ examined: again.examined, sent: port.sent.length }).toEqual({ examined: 0, sent: 4 });
  });

  it("an evidence outside the source or an unreadable answer is failed, never right, and asked again in the next run", async () => {
    const db = scopeDb();
    sampled(db, 2);
    const port = new FakeSampleJudgePort(
      answerBy({
        [LINES[0] ?? ""]: { verdict: "wrong", reason: "contradicted", evidence: "Die Hoftore bleiben am Wochenende offen." },
        [LINES[1] ?? ""]: { verdict: "right", reason: "stated", note: "free text" },
      }),
    );
    const answer = await judgeSample(db, "acme", deps(port), { dryRun: false });
    expect(answer.verdicts).toEqual({ right: 0, wrong: 0, advert: 0, worthless: 0, failed: 2 });
    expect(judgements(db).map((r) => [r.verdict, r.reason, r.evidence_start]).sort()).toEqual([
      ["failed", "answer-invalid", null],
      ["failed", "evidence-unchecked", null],
    ]);
    port.answer = () => ({ judged: true, answer: { verdict: "right", reason: "stated" } });
    expect((await judgeSample(db, "acme", deps(port), { dryRun: false })).verdicts.right).toBe(2);
  });
});

describe("an erased source never leaves", () => {
  it("sends nothing for an item whose source or rule is erased before the run", async () => {
    const db = scopeDb();
    const [first] = sampled(db, 2);
    tombstone(db, `rule/${first ?? ""}`);
    const port = new FakeSampleJudgePort();
    const answer = await judgeSample(db, "acme", deps(port), { dryRun: false });
    expect(answer).toMatchObject({ examined: 2, judged: 1, skipped: { erased: 1 } });
    expect(port.sent.map((r) => r.statement)).toEqual([LINES[1]]);
  });

  it("sends nothing of items never asked before whose source is erased", async () => {
    const db = scopeDb();
    sampled(db, 2);
    tombstone(db, `source/${MAIL}`);
    const port = new FakeSampleJudgePort();
    expect(await judgeSample(db, "acme", deps(port), { dryRun: false })).toMatchObject({ examined: 2, judged: 0, skipped: { erased: 2 } });
    expect(port.calls).toBe(0);
  });

  it("sends nothing after a wait in which the source was erased, neither that item nor any later one", async () => {
    const db = scopeDb();
    sampled(db, 3);
    const port = new FakeSampleJudgePort(undefined, async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      tombstone(db, `source/${MAIL}`);
    });
    const answer = await judgeSample(db, "acme", deps(port), { dryRun: false });
    expect(port.sent).toEqual([]);
    expect(port.calls).toBe(1);
    expect(answer).toMatchObject({ judged: 0, judged_today: 0, verdicts: { failed: 0 }, skipped: { erased: 3 } });
    expect(count(db, "auto_sample_judgement")).toBe(0);
  });

  it("keeps no judgement of an item erased while its request was on the wire", async () => {
    const db = scopeDb();
    sampled(db, 1);
    const port = new FakeSampleJudgePort(() => {
      tombstone(db, `source/${MAIL}`);
      return { judged: true, answer: { verdict: "right", reason: "stated" } };
    });
    expect(await judgeSample(db, "acme", deps(port), { dryRun: false })).toMatchObject({ judged: 0, skipped: { erased: 1 } });
    expect(count(db, "auto_sample_judgement")).toBe(0);
  });
});

describe("halts are named in the answer and in the run row", () => {
  it("halts before the first call once the grant service:sample-judge spent its monthly cap", async () => {
    const db = scopeDb();
    sampled(db, 3);
    const port = new FakeSampleJudgePort();
    const answer = await judgeSample(db, "acme", deps(port, { budgetShare: () => 1 }), { dryRun: false });
    expect(answer).toMatchObject({ halted: "budget", judged: 0, left: 3, budget_share: 1, daily_limit: SAMPLE_JUDGE_DAILY_LIMIT });
    expect(port.calls).toBe(0);
    expect(db.prepare("SELECT halted FROM auto_sample_judge_run").pluck().all()).toEqual(["budget"]);
  });

  it("halts when the port refuses for a cap, and stores no judgement for that item", async () => {
    const db = scopeDb();
    sampled(db, 2);
    const port = new FakeSampleJudgePort(() => ({ judged: false, reason: "budget" }));
    const answer = await judgeSample(db, "acme", deps(port), { dryRun: false });
    expect(answer).toMatchObject({ halted: "budget", judged: 0, left: 2 });
    expect(count(db, "auto_sample_judgement")).toBe(0);
  });
});

describe("what the judge is not asked", () => {
  async function skipped(db: Db): Promise<unknown> {
    const port = new FakeSampleJudgePort();
    const answer = await judgeSample(db, "acme", deps(port), { dryRun: false });
    expect(port.calls).toBe(0);
    return answer.skipped;
  }

  it("a quote that stands in an attachment only, a window cut for a secret, a statement with a secret", async () => {
    const attached = scopeDb();
    sampled(attached, 1);
    store(attached, "Siehe Anhang.", [{ filename: "hof.pdf", media_type: "application/pdf", size: 10, external: null, text: LINES[0], text_origin: "text-layer" }]);
    expect(await skipped(attached)).toEqual({ erased: 0, withdrawn: 0, secret: 0, attachment: 1, "no-window": 0 });
    const cut = scopeDb();
    sampled(cut, 1);
    store(cut, `${LINES[0] ?? ""}\nDas Passwort: Hund1234!`);
    expect(await skipped(cut)).toEqual({ erased: 0, withdrawn: 0, secret: 0, attachment: 0, "no-window": 1 });
    const secret = scopeDb();
    const [id] = sampled(secret, 1);
    for (const { name } of secret.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'rule_version'").all() as { name: string }[]) secret.exec(`DROP TRIGGER ${name}`);
    secret.prepare("UPDATE rule_version SET statement = 'Das Passwort: Hund1234!' WHERE rule_id = ?").run(id);
    expect(await skipped(secret)).toEqual({ erased: 0, withdrawn: 0, secret: 1, attachment: 0, "no-window": 0 });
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

  it("stores wrong as not-stated without evidence, and refuses it with one", async () => {
    const db = scopeDb();
    sampled(db, 2);
    const port = new FakeSampleJudgePort(
      answerBy({ [LINES[0] ?? ""]: { verdict: "wrong", reason: "not-stated" }, [LINES[1] ?? ""]: { verdict: "wrong", reason: "not-stated", evidence: LINES[2] } }),
    );
    await judgeSample(db, "acme", deps(port), { dryRun: false });
    expect(judgements(db).map((r) => [r.verdict, r.reason, r.evidence_field]).sort()).toEqual([["failed", "answer-invalid", null], ["wrong", "not-stated", null]]);
  });
});

describe("limits and parallel runs", () => {
  const failed = (db: Db, id: string, n: number, reason: string, at: Date = LATER): void => {
    const insert = db.prepare("INSERT INTO auto_sample_judgement (sample_id, rule_id, source_version, verdict, reason, judged_at) SELECT sample_id, rule_id, 1, 'failed', ?, ? FROM auto_sample_item WHERE rule_id = ?");
    for (let i = 0; i < n; i++) insert.run(reason, at.toISOString(), id);
  };

  it("halts at the daily limit, counted from the file before each call, and goes on the next UTC day", async () => {
    const db = scopeDb();
    const [first = ""] = sampled(db, 4);
    failed(db, first, SAMPLE_JUDGE_DAILY_LIMIT - 2, "judge-failed");
    // Another process judges one while the first call waits: the second call is then over the limit.
    const port = new FakeSampleJudgePort(undefined, () => {
      failed(db, first, 1, "judge-failed");
      return Promise.resolve();
    });
    expect(await judgeSample(db, "acme", deps(port), { dryRun: false })).toMatchObject({ halted: "daily-limit", judged: 1, judged_today: SAMPLE_JUDGE_DAILY_LIMIT, left: 2 });
    expect(port.calls).toBe(1);
    const next = new FakeSampleJudgePort();
    expect(await judgeSample(db, "acme", deps(next, { now: () => new Date("2026-11-12T09:00:00Z") }), { dryRun: false })).toMatchObject({ halted: null, judged: 3 });
  });

  it("asks an item at most three times for an unusable answer, and after three outages not again that day", async () => {
    const db = scopeDb();
    sampled(db, 2);
    const port = new FakeSampleJudgePort((request) => (request.statement === LINES[0] ? { judged: true, answer: "nonsense" } : { judged: false, reason: "failed" }));
    const answers = [];
    for (let i = 0; i < SAMPLE_JUDGE_ATTEMPTS + 2; i++) answers.push(await judgeSample(db, "acme", deps(port), { dryRun: false }));
    expect(answers.map((a) => a.judged)).toEqual([2, 2, 2, 0, 0]);
    expect(answers[4]?.exhausted).toBe(1);
    const tomorrow = await judgeSample(db, "acme", deps(new FakeSampleJudgePort(), { now: () => new Date("2026-11-12T09:00:00Z") }), { dryRun: false });
    expect(tomorrow).toMatchObject({ judged: 1, exhausted: 1 });
  });

  it("runs once per scope file at a time, and keeps no second final judgement", async () => {
    const db = scopeDb();
    sampled(db, 2);
    const port = new FakeSampleJudgePort(undefined, () => new Promise((resolve) => setTimeout(resolve, 5)));
    const [one, two] = await Promise.all([judgeSample(db, "acme", deps(port), { dryRun: false }), judgeSample(db, "acme", deps(port), { dryRun: false })]);
    expect([one.judged, one.halted, two.judged, two.halted, two.run]).toEqual([2, null, 0, "running", null]);
    expect([port.calls, count(db, "auto_sample_judgement")]).toEqual([2, 2]);
    expect((await judgeSample(db, "acme", deps(port), { dryRun: false })).halted).toBeNull();
    // Another process gave the item its final judgement while the call waited.
    const other = scopeDb();
    sampled(other, 1);
    const late = new FakeSampleJudgePort(undefined, () => {
      other.prepare("INSERT INTO auto_sample_judgement (sample_id, rule_id, source_version, verdict, reason, judged_at) SELECT sample_id, rule_id, 1, 'worthless', 'snapshot', ? FROM auto_sample_item").run(LATER.toISOString());
      return Promise.resolve();
    });
    expect(await judgeSample(other, "acme", deps(late), { dryRun: false })).toMatchObject({ judged: 0, halted: null });
    expect(judgements(other).map((r) => r.verdict)).toEqual(["worthless"]);
  });

  it("halts on a budget share that is negative, not below one or no number", async () => {
    const db = scopeDb();
    sampled(db, 1);
    for (const [share, told] of [[Number.NaN, null], [1.2, 1.2], [1, 1], [-0.1, null], [Number.POSITIVE_INFINITY, null], [Number.NEGATIVE_INFINITY, null]] as const) {
      const port = new FakeSampleJudgePort();
      expect(await judgeSample(db, "acme", deps(port, { budgetShare: () => share }), { dryRun: false })).toMatchObject({ halted: "budget", budget_share: told });
      expect(port.calls).toBe(0);
    }
  });

  it("halts when the port says it is off, without a judgement", async () => {
    const db = scopeDb();
    sampled(db, 2);
    expect(await judgeSample(db, "acme", deps(new FakeSampleJudgePort(() => ({ judged: false, reason: "off" }))), { dryRun: false })).toMatchObject({ halted: "judge-off", judged: 0, left: 2 });
    expect(count(db, "auto_sample_judgement")).toBe(0);
    expect(db.prepare("SELECT halted FROM auto_sample_judge_run").pluck().all()).toEqual(["judge-off"]);
  });
});

describe("off without the operator's word", () => {
  it("sends and stores nothing while enabled says no, and stops a run when it turns off", async () => {
    const db = scopeDb();
    sampled(db, 2);
    const port = new FakeSampleJudgePort();
    expect(await judgeSample(db, "acme", deps(port, { enabled: () => false }), { dryRun: false })).toMatchObject({ halted: "judge-off", run: null, examined: 0 });
    expect(port.calls).toBe(0);
    expect(count(db, "auto_sample_judgement") + count(db, "auto_sample_judge_run")).toBe(0);
    let on = true;
    const stopped = new FakeSampleJudgePort(undefined, () => {
      on = false;
      return Promise.resolve();
    });
    expect(await judgeSample(db, "acme", deps(stopped, { enabled: () => on }), { dryRun: false })).toMatchObject({ halted: "judge-off", judged: 1, left: 1 });
  });

  it("a dry run calls no judge and stores nothing", async () => {
    const db = scopeDb();
    sampled(db, 2);
    const port = new FakeSampleJudgePort();
    const answer = await judgeSample(db, "acme", deps(port), { dryRun: true });
    expect(answer).toMatchObject({ dry_run: true, examined: 2, judged: 0, run: null, halted: null });
    expect(port.calls).toBe(0);
    expect(count(db, "auto_sample_judgement") + count(db, "auto_sample_judge_run")).toBe(0);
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

  it("brakeOf answers the same with and without judgements, engaged or not, and the judge writes no decision, release or version", async () => {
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
      const answer = await judgeSample(db, "acme", deps(new FakeSampleJudgePort(() => ({ judged: true, answer: says }))), { dryRun: false });
      expect(answer.verdicts[judgeSays]).toBe(5);
      expect(brakeOf(db, LATER, NO_AGENTS)).toEqual(before);
      expect(before.engaged).toBe(verdicts.length === 5);
      expect(written(db)).toEqual(facts);
    }
  });

  it("a released brake stays released after five judgements wrong", async () => {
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
    expect((await judgeSample(db, "acme", deps(new FakeSampleJudgePort(() => ({ judged: true, answer: says })), { now: () => now }), { dryRun: false })).verdicts.wrong).toBe(5);
    expect(brakeOf(db, now, NO_AGENTS)).toEqual(before);
  });

  it("asks about an item a person judged, right or wrong, in the adopted wording, and leaves out only what the sample withdrew", async () => {
    const db = scopeDb();
    const [right, wrong, retracted, byAgent] = sampled(db, 5);
    if (right === undefined || wrong === undefined || retracted === undefined || byAgent === undefined) throw new Error("five sampled");
    verdict(db, right, "right");
    verdict(db, wrong, "wrong");
    expect(retract(db, retracted, { version: current(db, retracted), reason: "falsch gelesen" }, { grantId: "service:1", identity: null, now: LATER, zone: ZONE, lexical: SETTINGS.lexical }).ok).toBe(true);
    const agents = new Set(["bot@example.org"]);
    expect(decide(db, byAgent, { decision: "review", version: current(db, byAgent) }, { ...person, identity: "bot@example.org" }).ok).toBe(true);
    const withdrawn = sampledSince(db, new Date(0), agents).filter((item) => item.verdict === "withdrawn");
    expect(withdrawn.map((item) => item.rule_id).sort()).toEqual([retracted, byAgent].sort());
    const port = new FakeSampleJudgePort();
    const dry = await judgeSample(db, "acme", deps(port, { agentEmails: agents }), { dryRun: true });
    const answer = await judgeSample(db, "acme", deps(port, { agentEmails: agents }), { dryRun: false });
    expect(dry.skipped).toEqual(answer.skipped);
    expect(answer).toMatchObject({ examined: 5, judged: 3, skipped: { erased: 0, withdrawn: 2, secret: 0, attachment: 0, "no-window": 0 } });
    expect(port.sent.map((r) => r.statement).sort()).toEqual([LINES[0], LINES[1], LINES[4]].sort());
  });
});
