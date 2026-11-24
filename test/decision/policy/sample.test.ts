import { afterEach, describe, expect, it } from "vitest";
import { ApprovalConfig } from "../../../src/config/approval.js";
import { parseConfig } from "../../../src/config/file.js";
import type { Db } from "../../../src/db/connection.js";
import { rerunApproval } from "../../../src/decision/policy/approval-rerun.js";
import { decide } from "../../../src/decision/decide.js";
import { intake, resolveWithLimit } from "../../../src/decision/policy/intake.js";
import { retract } from "../../../src/decision/policy/retract.js";
import { brakeOf, sampledSince, sampleFacts, SAMPLE_BRAKE } from "../../../src/trust/sample.js";
import { drawSample, previousZoneWeek, releaseBrake } from "../../../src/decision/policy/sample.js";
import type { Classification } from "../../../src/decision/policy/classify.js";
import { RULESET } from "../../../src/decision/policy/ruleset.js";
import { absorbCorroborating } from "../../../src/domain/kinds/proposal-port.js";
import { ProposalRequest } from "../../../src/domain/proposal-schemas.js";
import { searchSettings } from "../../../src/domain/rules.js";
import { SourceRequest } from "../../../src/domain/source-schemas.js";
import { storeSource } from "../../../src/domain/sources.js";
import { jsonLogger } from "../../../src/log.js";
import { weeklyList } from "../../../src/trust/weekly.js";
import { mailRequest } from "../../domain/sources-fixtures.js";
import { tombstone } from "../../support/redaction.js";
import { closeStores, NOW, openStores, tempDir, type Stores } from "../../support/db.js";
import { validConfig } from "../../support/config.js";

// The weekly sample and its brake (docs/approval-modes.md §2 row 4b, D458, #404 part e). Mail, statements and names are
// invented.

const SETTINGS = searchSettings(parseConfig(validConfig()));
const NO_AGENTS: ReadonlySet<string> = new Set();
const ZONE = "Europe/Berlin";
const MAIL = "mail:<lager@example.org>";
const TRUSTED = "mx.example.org; dmarc=pass header.from=example.org";
const SHELVES = [
  "Besucher melden sich am Empfang im Erdgeschoss an.",
  "Paletten aus Holz stapeln wir höchstens vier hoch.",
  "Gabelstapler parken nachts in der Ladezone Süd.",
  "Kundenmuster lagern im Glasschrank neben der Küche.",
  "Schutzhelme hängen links vom Rolltor.",
  "Leere Kartons kommen in den blauen Container.",
  "Werkzeugkoffer gibt der Hausmeister gegen Unterschrift aus.",
  "Reklamierte Ware bekommt einen roten Aufkleber.",
  "Druckerpapier bestellt das Sekretariat beim Bürohändler.",
  "Batterien sammeln wir in der grauen Tonne am Ausgang.",
]
// NOW is Thursday 2026-11-05 (week 45); the tick of Monday 2026-11-09 draws from week 45.
const MONDAY = new Date("2026-11-09T08:00:00Z");
const LATER = new Date("2026-11-11T09:00:00Z");

const opened: Stores[] = [];
afterEach(() => {
  for (const s of opened.splice(0)) closeStores(s);
});

function scopeDb(): Db {
  const stores = openStores(tempDir());
  opened.push(stores);
  stores.scopes.create("acme");
  const db = stores.scopes.open("acme");
  const internal = mailRequest({ text: SHELVES.join("\n"), attachments: [] });
  const auth = { from: "lager@example.org", authentication_results: [TRUSTED] };
  const stored = storeSource(db, SourceRequest.parse({ ...internal, source: { ...(internal.source as object), id: MAIL, auth } }), { feeder: "service:1", now: NOW });
  if (!stored.ok) throw new Error(stored.conflict);
  return db;
}

function approval(mode: string): ApprovalConfig {
  return ApprovalConfig.parse({ mode, internal_senders: ["example.org"], authserv_ids: ["mx.example.org"], max_auto_per_day: 100 });
}

function proposal(i: number): ProposalRequest {
  return ProposalRequest.parse({
    scope: "acme",
    kind: "rule",
    statement: SHELVES[i],
    source: { kind: "mail", id: MAIL, quote: SHELVES[i], link: null },
    said_at: "2026-11-04T09:00:00Z",
    speaker: null,
    relations: [],
    keywords: [],
    valid_from: "2026-11-04",
    supersedes: null,
  }) as ProposalRequest;
}

function file(db: Db, i: number, mode: string, at: Date = NOW, logs: string[] = []): { id: string; adoption: string } {
  const result = intake(db, proposal(i), {
    channel: "mcp",
    grantId: "service:1",
    rights: ["read", "propose"],
    now: at,
    publicUrl: "https://groundnote.example.org",
    search: SETTINGS,
    approval: approval(mode),
    feeders: [],
    release: undefined, agentEmails: new Set<string>(),
    log: jsonLogger((line) => logs.push(line), () => at),
  });
  if (!result.ok) throw new Error(`refused: ${result.refusal}`);
  const id = /^rule\/(.+)@\d+$/.exec(result.created.ref)?.[1];
  if (id === undefined) throw new Error(`unexpected ref ${result.created.ref}`);
  return { id, adoption: result.created.adoption };
}

/** `n` statements adopted by mode `autonomous` in week 45. */
function adopted(db: Db, n: number): string[] {
  return Array.from({ length: n }, (_, i) => {
    const filed = file(db, i, "autonomous");
    const basis = db.prepare("SELECT basis FROM classification WHERE rule_id = ?").pluck().get(filed.id);
    expect({ adoption: filed.adoption, basis }).toEqual({ adoption: "auto", basis: "mode-autonomous" });
    return filed.id;
  });
}

const current = (db: Db, id: string): number => db.prepare("SELECT version FROM current_version WHERE rule_id = ?").pluck().get(id) as number;
const person = { grantId: "person:1", identity: "anna@example.org", now: LATER, lexical: SETTINGS.lexical, structure: { approval: undefined, scope: "acme", zone: ZONE, log: jsonLogger(() => undefined) } };

function judge(db: Db, id: string, verdict: "right" | "wrong"): void {
  const version = current(db, id);
  const result =
    verdict === "right"
      ? decide(db, id, { decision: "review", version }, person)
      : decide(db, id, { decision: "revoke", version, reason: "Die Kiste steht woanders.", valid_until: "2026-11-11" }, person);
  if (!result.ok) throw new Error(`decision refused: ${JSON.stringify(result)}`);
}

const draw = (db: Db, size = 10, random?: (max: number) => number) => drawSample(db, { size, zone: ZONE, now: MONDAY, ...(random === undefined ? {} : { random }) });

describe("the weekly draw", () => {
  it("names the zone week before, also across the change to winter time in Europe/Berlin", () => {
    expect(previousZoneWeek(MONDAY, ZONE)).toEqual({ week: "2026-W45", start: new Date("2026-11-01T23:00:00Z"), end: new Date("2026-11-08T23:00:00Z") });
    // Monday 2026-11-02 00:30 in Berlin is still Sunday in UTC; week 44 starts after the change of 2026-10-25 (CET).
    expect(previousZoneWeek(new Date("2026-11-01T23:30:00Z"), ZONE)).toEqual({ week: "2026-W44", start: new Date("2026-10-25T23:00:00Z"), end: new Date("2026-11-01T23:00:00Z") });
    // Week 43 spans the change: it starts in CEST and ends in CET, 169 hours.
    expect(previousZoneWeek(new Date("2026-10-26T06:00:00Z"), ZONE)).toEqual({ week: "2026-W43", start: new Date("2026-10-18T22:00:00Z"), end: new Date("2026-10-25T23:00:00Z") });
    expect(previousZoneWeek(new Date("2027-01-04T10:00:00Z"), ZONE).week).toBe("2026-W53");
  });

  it("draws at most size items once per week with the injected random source; a repeated tick writes nothing", () => {
    const db = scopeDb();
    const ids = adopted(db, 6);
    const picks: number[] = [];
    expect(draw(db, 4, (max) => (picks.push(max), 0))).toEqual({ week: "2026-W45", population: 6, drawn: 4 });
    expect(picks).toEqual([6, 5, 4, 3]);
    expect(sampledSince(db, new Date(0), NO_AGENTS).map((item) => item.rule_id).sort()).toEqual(ids.slice(0, 4).sort());
    expect(draw(db, 4)).toBeNull();
    expect(db.prepare("SELECT count(*) FROM auto_sample_item").pluck().get()).toBe(4);
  });

  it("stores population 0 for a week without adoptions, and nothing filed for review is drawn", () => {
    const db = scopeDb();
    expect(file(db, 0, "manual").adoption).toBe("review");
    expect(draw(db)).toEqual({ week: "2026-W45", population: 0, drawn: 0 });
    expect(db.prepare("SELECT population, size FROM auto_sample").get()).toEqual({ population: 0, size: 10 });
  });

  it("leaves out an adoption a person reviewed, retracted, revoked or that was superseded or redacted before the draw", () => {
    const db = scopeDb();
    const [reviewed, retracted, revoked, kept] = adopted(db, 4);
    if (reviewed === undefined || retracted === undefined || revoked === undefined || kept === undefined) throw new Error("four adopted");
    const before = { ...person, now: NOW };
    expect(decide(db, reviewed, { decision: "review", version: current(db, reviewed) }, before).ok).toBe(true);
    expect(retract(db, retracted, { version: current(db, retracted), reason: "falsch gelesen" }, { grantId: "service:1", identity: null, now: NOW, zone: ZONE, lexical: SETTINGS.lexical }).ok).toBe(true);
    expect(decide(db, revoked, { decision: "revoke", version: current(db, revoked), reason: "nicht mehr gültig", valid_until: "2026-11-05" }, before).ok).toBe(true);
    expect(draw(db)).toEqual({ week: "2026-W45", population: 1, drawn: 1 });
    expect(sampledSince(db, new Date(0), NO_AGENTS).map((item) => item.rule_id)).toEqual([kept]);
  });
});

describe("the verdict, read from the decisions after the draw (E-029: only a person's decision counts)", () => {
  it("right for a person's review, wrong for a person's revoke or retract, withdrawn for a service grant's retract, open without one", () => {
    const db = scopeDb();
    const [right, revoked, retractedByPerson, retractedByService, open] = adopted(db, 5);
    if (right === undefined || revoked === undefined || retractedByPerson === undefined || retractedByService === undefined || open === undefined) throw new Error("five adopted");
    draw(db);
    judge(db, right, "right");
    judge(db, revoked, "wrong");
    const retracting = { identity: "anna@example.org", now: LATER, zone: ZONE, lexical: SETTINGS.lexical };
    expect(retract(db, retractedByPerson, { version: current(db, retractedByPerson), reason: "falsch" }, { ...retracting, grantId: "person:1" }).ok).toBe(true);
    expect(retract(db, retractedByService, { version: current(db, retractedByService), reason: "falsch" }, { ...retracting, grantId: "service:1", identity: null }).ok).toBe(true);
    const verdicts = Object.fromEntries(sampledSince(db, new Date(0), NO_AGENTS).map((item) => [item.rule_id, item.verdict]));
    expect(verdicts).toEqual({ [right]: "right", [revoked]: "wrong", [retractedByPerson]: "wrong", [retractedByService]: "withdrawn", [open]: "open" });
  });
});

describe("the brake (row 4b)", () => {
  /** Five adoptions by mode drawn, `wrong` of them judged wrong and the rest right. */
  function judged(db: Db, wrong: number): string[] {
    const ids = adopted(db, 5);
    draw(db);
    ids.forEach((id, i) => {
      judge(db, id, i < wrong ? "wrong" : "right");
    });
    return ids;
  }

  it(`does not brake at one wrong of five (20 %), and brakes at two of five (40 %): fixed ${String(SAMPLE_BRAKE.min_judged)} judged, over ${String(SAMPLE_BRAKE.window_days)} days`, () => {
    const one = scopeDb();
    judged(one, 1);
    expect(brakeOf(one, LATER, NO_AGENTS)).toMatchObject({ engaged: false, judged: 5, wrong: 1 });
    const two = scopeDb();
    judged(two, 2);
    expect(brakeOf(two, LATER, NO_AGENTS)).toMatchObject({ engaged: true, judged: 5, wrong: 2, wrong_by_ground: 0 });
    // It holds until a person releases it, also after the wrong items left the 28 days (#409 R2).
    expect(brakeOf(two, new Date(MONDAY.getTime() + 60 * 86_400_000), NO_AGENTS)).toMatchObject({ engaged: true, judged: 5, wrong: 2 });
  });

  it("needs five judged: four with two wrong do not brake", () => {
    const db = scopeDb();
    const ids = adopted(db, 4);
    draw(db);
    ids.forEach((id, i) => {
      judge(db, id, i < 2 ? "wrong" : "right");
    });
    expect(brakeOf(db, LATER, NO_AGENTS)).toMatchObject({ engaged: false, judged: 4, wrong: 2 });
  });

  it("holds intake by mode with basis sample-brake and logs approval-brake once per engagement", () => {
    const db = scopeDb();
    judged(db, 2);
    const logs: string[] = [];
    const first = file(db, 6, "autonomous", LATER, logs);
    const second = file(db, 7, "autonomous", LATER, logs);
    expect([first.adoption, second.adoption]).toEqual(["review", "review"]);
    expect(db.prepare("SELECT DISTINCT basis FROM classification WHERE rule_id IN (?, ?)").pluck().all(first.id, second.id)).toEqual(["sample-brake"]);
    expect(logs.filter((line) => line.includes('"approval-brake"'))).toHaveLength(1);
    expect(logs.join("\n")).toContain('"judged":5');
  });

  it("holds the approval rerun by mode; the rerun keeps the proposal open and logs the brake once a run", () => {
    const db = scopeDb();
    judged(db, 2);
    const held = file(db, 8, "manual", LATER);
    expect(held.adoption).toBe("review");
    const logs: string[] = [];
    const answer = rerunApproval(
      db,
      "acme",
      { now: LATER, search: SETTINGS, approval: approval("autonomous"), feeders: [], release: undefined, agentEmails: new Set<string>(), log: jsonLogger((line) => logs.push(line), () => LATER), absorb: absorbCorroborating },
      { after: 0, dryRun: false, startedBy: "ops" },
    );
    expect(answer.adopted).toEqual([]);
    expect(answer.held).toEqual({ "sample-brake": 1 });
    expect(logs.filter((line) => line.includes('"approval-brake"'))).toHaveLength(1);
  });

  it("never holds a trust ground (row 2a): the ground's answer comes before row 4b", () => {
    const db = scopeDb();
    judged(db, 2);
    const neutral: Classification = { ruleset: RULESET, classes: [], exceptions: [], patterns: [], detector: [], sender: "internal", senderBasis: "sender-internal", error: null };
    const context = { approval: approval("autonomous"), zone: ZONE, now: LATER, onLimit: () => undefined, onBrake: () => undefined, agentEmails: new Set<string>() };
    expect(resolveWithLimit(db, neutral, "acme", "acme-0099", { ...context, ground: null })).toMatchObject({ outcome: "review", basis: "sample-brake" });
    expect(resolveWithLimit(db, neutral, "acme", "acme-0099", { ...context, ground: { holds: true, ground: "operator-self" } })).toMatchObject({ outcome: "auto", basis: "trust-operator-self" });
    // A mandatory exception stays what it is; the release below lifts the brake only, never an exception.
    expect(resolveWithLimit(db, { ...neutral, exceptions: ["quality-gate"] }, "acme", "acme-0099", { ...context, ground: null })).toMatchObject({ basis: "exception:quality-gate" });
  });

  it("a person's release lifts it until the next wrong verdict; refused while not engaged and with a secret in the reason", () => {
    const db = scopeDb();
    judged(db, 2);
    const release = { now: new Date(LATER.getTime() + 60_000) };
    const anna = { grantId: "person:1", identity: "anna@example.org", agentEmails: new Set(["bot@example.org"]) };
    expect(releaseBrake(db, { ...anna, grantId: "service:1" }, { ...release, reason: "geprüft" })).toEqual({ ok: false, status: 403, code: "not-a-person" });
    expect(releaseBrake(db, { ...anna, grantId: "person:2", identity: "Bot@example.org" }, { ...release, reason: "geprüft" })).toEqual({ ok: false, status: 403, code: "not-a-person" });
    expect(releaseBrake(db, anna, { ...release, reason: "token ghp_0123456789abcdefghijABCDEFGHIJ012345 drin" })).toEqual({ ok: false, status: 422, code: "secret-detected" });
    expect(releaseBrake(db, anna, { ...release, reason: "Einstellungen geprüft, Klasse pricing auf review." })).toMatchObject({ ok: true, judged: 5, wrong: 2 });
    expect(brakeOf(db, release.now, NO_AGENTS).engaged).toBe(false);
    expect(releaseBrake(db, anna, { ...release, reason: "noch einmal" })).toEqual({ ok: false, status: 409, code: "brake-not-engaged" });
    const next = file(db, 9, "autonomous", release.now);
    expect(next.adoption).toBe("auto");
    // The next wrong verdict engages it again: week 46 draws the new adoption, a person revokes it.
    expect(drawSample(db, { size: 10, zone: ZONE, now: new Date("2026-11-16T08:00:00Z") })).toEqual({ week: "2026-W46", population: 1, drawn: 1 });
    const later = { ...person, now: new Date("2026-11-17T08:00:00Z") };
    expect(decide(db, next.id, { decision: "revoke", version: current(db, next.id), reason: "Steht woanders.", valid_until: "2026-11-17" }, later).ok).toBe(true);
    expect(brakeOf(db, later.now, NO_AGENTS)).toMatchObject({ engaged: true, judged: 6, wrong: 3 });
    expect(() => db.prepare("UPDATE sample_brake_release SET reason = 'x'").run()).toThrow(/append-only/);
  });
});

describe("the verdict is bound to the rule and the adopted statement (#409 S2, R5, R7)", () => {
  /** A copy of the current version as the source refresh writes it (feeders.md §13.1). */
  function refreshCopy(db: Db, id: string, fields: { status: string; speaker: string | null; reason: string }, at: Date): void {
    const version = current(db, id);
    db.prepare(
      `INSERT INTO rule_version (rule_id, version, kind, statement, source_id, quote, timestamp_s, source_link,
         said_at, speaker, relations, keywords, valid_from, valid_until, expires_on, supersedes, superseded_by, status, reason,
         changed_by, changed_at, details, reading)
       SELECT rule_id, ?, kind, statement, source_id, quote, timestamp_s, source_link, said_at, ?, relations,
         keywords, valid_from, NULL, expires_on, supersedes, NULL, ?, ?, 'feeder-refresh@service:1', ?, details, reading
       FROM rule_version WHERE rule_id = ? AND version = ?`,
    ).run(version + 1, fields.speaker, fields.status, fields.reason, at.toISOString(), id, version);
  }
  const speaker = { status: "confirmed", speaker: "Anna Beispiel", reason: "source-refresh:speaker" };

  it("a copy that changes only the speaker keeps the adoption in the population and its verdict", () => {
    const db = scopeDb();
    const [id] = adopted(db, 1);
    if (id === undefined) throw new Error("one adopted");
    refreshCopy(db, id, speaker, NOW);
    expect(draw(db)).toMatchObject({ population: 1, drawn: 1 });
    refreshCopy(db, id, { ...speaker, speaker: "Bert Beispiel" }, LATER);
    expect(sampledSince(db, new Date(0), NO_AGENTS).map((item) => item.verdict)).toEqual(["open"]);
    judge(db, id, "right");
    expect(sampledSince(db, new Date(0), NO_AGENTS).map((item) => item.verdict)).toEqual(["right"]);
  });

  it("a demotion by the source refresh (3a) withdraws the item, and a person's later decision on it is no verdict", () => {
    const db = scopeDb();
    const [demotedBefore, demoted] = adopted(db, 2);
    if (demotedBefore === undefined || demoted === undefined) throw new Error("two adopted");
    refreshCopy(db, demotedBefore, { status: "proposed", speaker: null, reason: "source-refresh:review" }, NOW);
    expect(draw(db)).toMatchObject({ population: 1, drawn: 1 });
    refreshCopy(db, demoted, { status: "proposed", speaker: null, reason: "source-refresh:review" }, LATER);
    expect(sampledSince(db, new Date(0), NO_AGENTS).map((item) => item.verdict)).toEqual(["withdrawn"]);
    expect(decide(db, demoted, { decision: "reject", version: current(db, demoted), reason: "Stimmt nicht." }, person).ok).toBe(true);
    expect(sampledSince(db, new Date(0), NO_AGENTS).map((item) => [item.rule_id, item.verdict])).toEqual([[demoted, "withdrawn"]]);
  });

  it("a redaction withdraws the item and keeps a redacted adoption out of the population", () => {
    const db = scopeDb();
    const [before, after] = adopted(db, 2);
    if (before === undefined || after === undefined) throw new Error("two adopted");
    tombstone(db, `rule/${before}`);
    expect(draw(db)).toMatchObject({ population: 1, drawn: 1 });
    tombstone(db, `rule/${after}`);
    expect(sampledSince(db, new Date(0), NO_AGENTS).map((item) => [item.rule_id, item.verdict])).toEqual([[after, "withdrawn"]]);
  });

  it("a person's wrong verdict stays after a redaction or a later demotion: the engaged brake holds without a release (#409 R9)", () => {
    const db = scopeDb();
    const ids = adopted(db, 5);
    draw(db);
    ids.forEach((id, i) => {
      judge(db, id, i < 2 ? "wrong" : "right");
    });
    const [redacted, , demoted] = ids;
    if (redacted === undefined || demoted === undefined) throw new Error("five adopted");
    expect(brakeOf(db, LATER, NO_AGENTS)).toMatchObject({ engaged: true, judged: 5, wrong: 2 });
    tombstone(db, `rule/${redacted}`);
    refreshCopy(db, demoted, { status: "proposed", speaker: null, reason: "source-refresh:review" }, new Date(LATER.getTime() + 60_000));
    expect(brakeOf(db, new Date(LATER.getTime() + 120_000), NO_AGENTS)).toMatchObject({ engaged: true, judged: 5, wrong: 2 });
    // The display hides the redacted statement; its verdict still counts.
    const list = weeklyList([{ scope: "acme", db }], LATER, ZONE, "https://groundnote.example.org", NO_AGENTS);
    expect(list.sample.map((item) => item.ref)).not.toContainEqual(expect.stringContaining(redacted));
    expect(list.brakes[0]).toMatchObject({ engaged: true });
  });

  it("a retract by a person grant of an agent application (access.agent_emails, D431) is no verdict", () => {
    const db = scopeDb();
    const [id] = adopted(db, 1);
    if (id === undefined) throw new Error("one adopted");
    draw(db);
    const retracted = retract(db, id, { version: current(db, id), reason: "falsch" }, { grantId: "person:2", identity: "bot@example.org", now: LATER, zone: ZONE, lexical: SETTINGS.lexical });
    expect(retracted.ok).toBe(true);
    expect(sampledSince(db, new Date(0), new Set(["bot@example.org"])).map((item) => item.verdict)).toEqual(["withdrawn"]);
    expect(sampledSince(db, new Date(0), NO_AGENTS).map((item) => item.verdict)).toEqual(["wrong"]);
  });
});

describe("the weekly list carries the sample and the brake (architecture.md §17.7)", () => {
  it("names the newest sample's items with their verdicts and the brake of each scope file", () => {
    const db = scopeDb();
    const ids = adopted(db, 5);
    draw(db);
    ids.forEach((id, i) => {
      judge(db, id, i < 2 ? "wrong" : "right");
    });
    const list = weeklyList([{ scope: "acme", db }], LATER, ZONE, "https://groundnote.example.org", NO_AGENTS);
    expect(list.brakes).toEqual([{ scope: "acme", engaged: true, judged: 5, wrong: 2, wrong_by_ground: 0 }]);
    expect(list.sample).toHaveLength(5);
    expect(list.sample[0]).toMatchObject({ scope: "acme", week: "2026-W45", adopted_at: NOW.toISOString(), approval_url: expect.stringContaining("/approval/rules/") as unknown });
    expect(list.sample.map((item) => item.verdict).sort()).toEqual(["right", "right", "right", "wrong", "wrong"]);
  });
});

describe("the requests page and doctor show the same open items (#409 R1)", () => {
  it("an open item of an older sample stays in the list after a newer sample, and doctor counts it after 14 days", () => {
    const db = scopeDb();
    const [old] = adopted(db, 1);
    if (old === undefined) throw new Error("one adopted");
    draw(db);
    const next = file(db, 1, "autonomous", LATER);
    expect(drawSample(db, { size: 10, zone: ZONE, now: new Date("2026-11-16T08:00:00Z") })).toMatchObject({ week: "2026-W46", drawn: 1 });
    const at = new Date("2026-11-24T09:00:00Z");
    const list = weeklyList([{ scope: "acme", db }], at, ZONE, "https://groundnote.example.org", NO_AGENTS);
    expect(list.sample.map((item) => [item.week, item.verdict])).toEqual([["2026-W46", "open"], ["2026-W45", "open"]]);
    expect(list.sample.map((item) => item.ref.slice(5, item.ref.indexOf("@")))).toEqual([next.id, old]);
    expect(sampleFacts(db, at, NO_AGENTS).open_overdue).toBe(1);
  });
});

describe("scope 0067: the tables of the sample are append-only and checked", () => {
  const failure = (run: () => unknown): string => {
    try {
      run();
      return "";
    } catch (error) {
      return (error as Error).message;
    }
  };

  it("admits only an auto adoption as an item, at most min(size, population) a sample, one sample a week", () => {
    const db = scopeDb();
    const [first, second] = adopted(db, 2);
    if (first === undefined || second === undefined) throw new Error("two adopted");
    judge(db, second, "right");
    const auto = db.prepare("SELECT id, new_version FROM decision WHERE rule_id = ? AND origin = 'auto'").get(first) as { id: number; new_version: number };
    const review = db.prepare("SELECT id, version FROM decision WHERE rule_id = ? AND origin = 'grant'").get(second) as { id: number; version: number };
    const sample = Number(db.prepare("INSERT INTO auto_sample (week, drawn_at, population, size) VALUES ('2026-W45', ?, 1, 10)").run(MONDAY.toISOString()).lastInsertRowid);
    const item = db.prepare("INSERT INTO auto_sample_item (sample_id, rule_id, version, decision_id) VALUES (?, ?, ?, ?)");
    expect(failure(() => item.run(sample, second, review.version, review.id))).toBe("not-an-auto-adoption");
    item.run(sample, first, auto.new_version, auto.id);
    expect(failure(() => item.run(sample, second, auto.new_version, auto.id))).toBe("not-an-auto-adoption");
    expect(failure(() => db.prepare("INSERT INTO auto_sample (week, drawn_at, population, size) VALUES ('2026-W45', ?, 0, 10)").run(MONDAY.toISOString()))).toMatch(/UNIQUE/);
    expect(failure(() => db.prepare("INSERT INTO auto_sample (week, drawn_at, population, size) VALUES ('2026-45', ?, 0, 10)").run(MONDAY.toISOString()))).toMatch(/CHECK/);
    expect(failure(() => db.prepare("INSERT INTO auto_sample (week, drawn_at, population, size) VALUES ('2026-W46', ?, 0, 51)").run(MONDAY.toISOString()))).toMatch(/CHECK/);
    const full = Number(db.prepare("INSERT INTO auto_sample (week, drawn_at, population, size) VALUES ('2026-W47', ?, 1, 10)").run(MONDAY.toISOString()).lastInsertRowid);
    item.run(full, first, auto.new_version, auto.id);
    const other = db.prepare("SELECT id, new_version FROM decision WHERE rule_id = ? AND origin = 'auto'").get(second) as { id: number; new_version: number };
    expect(failure(() => item.run(full, second, other.new_version, other.id))).toBe("sample-full");
    for (const table of ["auto_sample", "auto_sample_item"]) {
      expect(failure(() => db.prepare(`DELETE FROM ${table}`).run()), table).toBe("append-only");
    }
    expect(failure(() => db.prepare("UPDATE auto_sample SET population = 5").run())).toBe("append-only");
    expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  });

  it("stores a release only by a person grant with a reason", () => {
    const db = scopeDb();
    const release = db.prepare("INSERT INTO sample_brake_release (released_at, released_by, released_by_identity, reason) VALUES (?, ?, 'anna@example.org', ?)");
    expect(failure(() => release.run(LATER.toISOString(), "service:1", "geprüft"))).toMatch(/CHECK/);
    expect(failure(() => release.run(LATER.toISOString(), "person:1", "   "))).toMatch(/CHECK/);
    release.run(LATER.toISOString(), "person:1", "geprüft");
    expect(failure(() => db.prepare("DELETE FROM sample_brake_release").run())).toBe("append-only");
  });
});
