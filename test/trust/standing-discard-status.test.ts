import { afterEach, describe, expect, it } from "vitest";
import type { Db } from "../../src/db/connection.js";
import { heldByBound, SAME_HEADS } from "../../src/decision/policy/duplicate-original.js";
import { keyStatements } from "../../src/decision/policy/statement-keys.js";
import { checkDiscardPolicies } from "../../src/ops/doctor/approval-checks.js";
import { OpsStatus, type Finding, type StandingDiscards } from "../../src/ops/schemas.js";
import { DISCARD_DAILY_LIMIT, standingDiscardsByDay } from "../../src/trust/standing-discard.js";
import { closeStores, openStores, tempDir, type Stores } from "../support/db.js";
import { opsFixture, type OpsFixture } from "../support/ops.js";
import { attest, confirm, copied, file, journal, LINES, reject, revoke, seed } from "../support/standing-discard.js";

// What the standing discard policy shows before anyone attests it (docs/approval-modes.md §17.8, D480, S5 of
// docs/proposals/standing-discard-step2.md): the ops status per policy and per zone day, doctor's `approval-discard`, and
// the measure of P-10702. Rows are SQL fixtures, since only S6 attests. Invented names only.

const ZONE = "Europe/Berlin";
const opened: Stores[] = [];
const fixtures: OpsFixture[] = [];
afterEach(() => {
  for (const s of opened.splice(0)) closeStores(s);
  for (const f of fixtures.splice(0)) closeStores(f.stores);
});

function scopeDb(): { db: Db; ids: string[] } {
  const stores = openStores(tempDir());
  opened.push(stores);
  stores.scopes.create("acme");
  const db = stores.scopes.open("acme");
  return { db, ids: seed(db) };
}

/** `duplicate` rejected behind `original` at `at` under `policy`, as the writer stores it (scope 0073 binds both times). */
function discard(db: Db, policy: number, original: string, duplicate: string, at: string, by: readonly [string, string] = ["person:1", "anna@example.org"]): void {
  journal(db, reject(db, duplicate, `discard-policy:standing-${String(policy)}:duplicate`, by, at), policy, "duplicate", duplicate, original, at);
}

function expectFinding(finding: Finding, status: Finding["status"], message: string, remedy: string | null): void {
  expect(finding.status).toBe(status);
  expect(finding.message).toContain(message);
  if (remedy === null) expect(finding.remedy).toBeNull();
  else expect(finding.remedy).toContain(remedy);
}

const total = (days: readonly { day: string; discarded: { duplicate?: number } }[]): Record<string, number> =>
  Object.fromEntries(days.map((d) => [d.day, d.discarded.duplicate ?? 0]));

describe("standingDiscardsByDay: seven days of the zone, each present (D480, S5)", () => {
  it("counts by the Berlin day in summer, not by the UTC day", () => {
    const { db, ids } = scopeDb();
    const policy = attest(db, "duplicate", undefined, "2026-07-01T00:00:00.000Z");
    discard(db, policy, ids[0] ?? "", ids[1] ?? "", "2026-07-14T21:59:59.000Z");
    discard(db, policy, ids[0] ?? "", ids[2] ?? "", "2026-07-14T22:00:00.000Z");
    const days = standingDiscardsByDay(db, ZONE, new Date("2026-07-15T12:00:00Z")).get(policy) ?? [];
    expect(days.map((d) => d.day)).toEqual(["2026-07-09", "2026-07-10", "2026-07-11", "2026-07-12", "2026-07-13", "2026-07-14", "2026-07-15"]);
    expect(total(days)).toMatchObject({ "2026-07-14": 1, "2026-07-15": 1, "2026-07-13": 0 });
  });

  it("counts by the Berlin day in winter, and leaves out what lies before the seventh day", () => {
    const { db, ids } = scopeDb();
    const policy = attest(db, "duplicate", undefined, "2026-01-01T00:00:00.000Z");
    discard(db, policy, ids[0] ?? "", ids[1] ?? "", "2026-01-08T22:59:59.000Z");
    discard(db, policy, ids[0] ?? "", ids[2] ?? "", "2026-01-14T22:59:59.000Z");
    discard(db, policy, ids[0] ?? "", ids[3] ?? "", "2026-01-14T23:00:00.000Z");
    const days = standingDiscardsByDay(db, ZONE, new Date("2026-01-15T12:00:00Z")).get(policy) ?? [];
    expect(days[0]?.day).toBe("2026-01-09");
    expect(total(days)).toEqual({ "2026-01-09": 0, "2026-01-10": 0, "2026-01-11": 0, "2026-01-12": 0, "2026-01-13": 0, "2026-01-14": 1, "2026-01-15": 1 });
  });

  it("counts the 23 hours of the day the clocks go forward as one day", () => {
    const { db, ids } = scopeDb();
    const policy = attest(db, "duplicate", undefined, "2026-03-01T00:00:00.000Z");
    discard(db, policy, ids[0] ?? "", ids[1] ?? "", "2026-03-28T23:00:00.000Z");
    discard(db, policy, ids[0] ?? "", ids[2] ?? "", "2026-03-29T21:59:59.000Z");
    discard(db, policy, ids[0] ?? "", ids[3] ?? "", "2026-03-29T22:00:00.000Z");
    expect(total(standingDiscardsByDay(db, ZONE, new Date("2026-03-31T10:00:00Z")).get(policy) ?? [])).toMatchObject({ "2026-03-28": 0, "2026-03-29": 2, "2026-03-30": 1 });
  });

  it("counts the 25 hours of the day the clocks go back as one day (review R2)", () => {
    const { db, ids } = scopeDb();
    const policy = attest(db, "duplicate", undefined, "2026-10-01T00:00:00.000Z");
    discard(db, policy, ids[0] ?? "", ids[1] ?? "", "2026-10-24T21:59:59.000Z");
    discard(db, policy, ids[0] ?? "", ids[2] ?? "", "2026-10-24T22:00:00.000Z");
    discard(db, policy, ids[0] ?? "", ids[3] ?? "", "2026-10-25T22:59:59.000Z");
    expect(total(standingDiscardsByDay(db, ZONE, new Date("2026-10-27T10:00:00Z")).get(policy) ?? [])).toMatchObject({ "2026-10-24": 1, "2026-10-25": 2, "2026-10-26": 0 });
  });
});

describe("heldByBound: what a call's bound holds (P-10702)", () => {
  it("counts the open proposals whose pair key more than SAME_HEADS others share, by the keyed rows only", () => {
    const { db } = scopeDb();
    for (let i = 0; i < SAME_HEADS - 3; i += 1) file(db, `Lager Nord Nummer ${String(i)}.`, "rule", LINES[0]);
    expect(heldByBound(db, ZONE, new Date("2026-03-12T12:00:00Z"))).toBe(0);
    keyStatements(db, "acme");
    const share = (): void => void db.prepare("UPDATE statement_key SET key_hash = 'geteilt'").run();
    share();
    // SAME_HEADS + 1 rows: one proposal and SAME_HEADS others, which a call still reads in full.
    expect(db.prepare("SELECT count(*) FROM statement_key").pluck().get()).toBe(SAME_HEADS + 1);
    expect(heldByBound(db, ZONE, new Date("2026-03-12T12:00:00Z"))).toBe(0);
    file(db, "Lager Nord Nummer letzte.", "rule", LINES[0]);
    keyStatements(db, "acme");
    share();
    expect(heldByBound(db, ZONE, new Date("2026-03-12T12:00:00Z"))).toBe(SAME_HEADS + 2);
    // A confirmed head still shares the key and so still fills the bound, but it is no open proposal the bound holds.
    const first = db.prepare("SELECT rule_id FROM open_proposal ORDER BY rule_id LIMIT 1").pluck().get() as string;
    confirm(db, first);
    keyStatements(db, "acme");
    share();
    expect(db.prepare("SELECT count(*) FROM statement_key k JOIN current_version c ON c.rule_id = k.rule_id AND c.version = k.version").pluck().get()).toBe(SAME_HEADS + 2);
    expect(heldByBound(db, ZONE, new Date("2026-03-12T12:00:00Z"))).toBe(SAME_HEADS + 1);
  });
});

describe("OpsStatus.standing_discards and doctor's approval-discard (D480, S5)", () => {
  async function setup(now: Date): Promise<{ f: OpsFixture; db: Db; ids: string[]; anna: readonly [string, string] }> {
    const f = opsFixture({ now: () => now });
    fixtures.push(f);
    f.stores.scopes.create("acme");
    expect((await f.post("/ops/grants", { kind: "person", email: "anna@example.org", scopes: ["acme"], rights: ["read", "decide"] })).status).toBe(201);
    const grant = f.stores.ops.listGrants().find((g) => g.identity === "anna@example.org");
    const db = f.stores.scopes.open("acme");
    return { f, db, ids: seed(db), anna: [grant?.id ?? "", "anna@example.org"] };
  }

  const standingOf = async (f: OpsFixture): Promise<{ status: OpsStatus; standing: StandingDiscards | undefined }> => {
    const status = OpsStatus.parse(await (await f.get("/ops/status")).json());
    return { status, standing: status.scopes.find((s) => s.scope === "acme")?.standing_discards };
  };

  it("shows an empty list without a policy, and doctor has nothing to warn about", async () => {
    const { f } = await setup(new Date("2026-07-15T12:00:00Z"));
    const { status, standing } = await standingOf(f);
    expect(standing).toEqual({ policies: [], behind_fallen: 0, held_by_bound: 0 });
    expect(checkDiscardPolicies(status)).toMatchObject({ status: "skip", message: "no attested discard policy" });
  });

  it("shows per policy its hits, rejections and the last seven Berlin days; warns once the attester no longer decides", async () => {
    const now = new Date("2026-07-15T12:00:00Z");
    const { f, db, ids, anna } = await setup(now);
    const policy = attest(db, "duplicate+volume", anna, "2026-07-10T08:00:00.000Z");
    discard(db, policy, ids[0] ?? "", ids[1] ?? "", "2026-07-14T21:59:59.000Z", anna);
    discard(db, policy, ids[0] ?? "", ids[2] ?? "", "2026-07-14T22:00:00.000Z", anna);
    const { status, standing } = await standingOf(f);
    expect(standing?.policies).toHaveLength(1);
    expect(standing?.policies[0]).toMatchObject({ id: policy, state: "active", hits: ["duplicate", "volume"], discarded: { duplicate: 2 }, attester_active: true, halted: null });
    expect(standing?.policies[0]?.by_day.slice(-2)).toEqual([
      { day: "2026-07-14", discarded: { duplicate: 1 } },
      { day: "2026-07-15", discarded: { duplicate: 1 } },
    ]);
    expect(standing).toMatchObject({ behind_fallen: 0, held_by_bound: 0 });
    expect(checkDiscardPolicies(status)).toEqual({
      id: "approval-discard",
      status: "ok",
      message: `acme standing policy ${String(policy)} (active) rejected duplicate 2, volume 0; per day since 2026-07-09: 0/0/0/0/0/1/1`,
      remedy: null,
    });
    expect((await f.post(`/ops/grants/${anna[0]}/disable`, {})).status).toBe(200);
    const halted = await standingOf(f);
    expect(halted.standing?.policies[0]).toMatchObject({ attester_active: false, halted: "attester-inactive" });
    expectFinding(checkDiscardPolicies(halted.status), "warn", "(active, halted: attester-inactive)", "re-enable the grant");
  });

  it("counts what was rejected behind an original a person rejected since, and doctor warns with the page to read", async () => {
    const { f, db, ids, anna } = await setup(new Date("2026-07-15T12:00:00Z"));
    const policy = attest(db, "duplicate", anna, "2026-07-10T08:00:00.000Z");
    discard(db, policy, ids[0] ?? "", ids[1] ?? "", "2026-07-14T10:00:00.000Z", anna);
    discard(db, policy, ids[0] ?? "", ids[2] ?? "", "2026-07-14T11:00:00.000Z", anna);
    reject(db, ids[0] ?? "", "doch nicht", anna, "2026-07-15T09:00:00.000Z");
    const { status, standing } = await standingOf(f);
    expect(standing?.behind_fallen).toBe(2);
    expectFinding(checkDiscardPolicies(status), "warn", "acme: 2 rejected behind an original that no longer stands", "/approval/discard-policies");
  });

  it("warns on a policy halted by the shared daily limit, and names the bound's measure without warning", async () => {
    const { f, db, anna } = await setup(new Date("2026-07-15T12:00:00Z"));
    attest(db, "duplicate", anna, "2026-07-10T08:00:00.000Z");
    const { status } = await standingOf(f);
    const scope = status.scopes.find((s) => s.scope === "acme");
    const standing = scope?.standing_discards;
    if (scope === undefined || standing === undefined) throw new Error("no standing facts");
    const limited = { ...status, scopes: [{ ...scope, standing_discards: { ...standing, policies: standing.policies.map((p) => ({ ...p, halted: "daily-limit" as const })) } }] };
    expectFinding(checkDiscardPolicies(OpsStatus.parse(limited)), "warn", "halted: daily-limit", "at most 1000 proposals a zone day");
    const bound = { ...status, scopes: [{ ...scope, standing_discards: { ...standing, held_by_bound: 3 } }] };
    expectFinding(checkDiscardPolicies(OpsStatus.parse(bound)), "ok", "acme: 3 held, their pair key shared beyond the bound", null);
  });

  it("reads held_by_bound from the scope file through the service's measure", async () => {
    const { f, db } = await setup(new Date("2026-07-15T12:00:00Z"));
    for (let i = 0; i < SAME_HEADS - 2; i += 1) file(db, `Lager Nord Nummer ${String(i)}.`, "rule", LINES[0]);
    keyStatements(db, "acme");
    db.prepare("UPDATE statement_key SET key_hash = 'geteilt'").run();
    expect((await standingOf(f)).standing?.held_by_bound).toBe(SAME_HEADS + 2);
  });

  it("halts at the shared daily limit on the real count: from the 1000th rejection of the Berlin day, the attester first, a revoked policy never", async () => {
    let now = new Date("2026-07-15T12:00:00Z");
    const f = opsFixture({ now: () => now });
    fixtures.push(f);
    f.stores.scopes.create("acme");
    expect((await f.post("/ops/grants", { kind: "person", email: "anna@example.org", scopes: ["acme"], rights: ["read", "decide"] })).status).toBe(201);
    const grant = f.stores.ops.listGrants().find((g) => g.identity === "anna@example.org")?.id ?? "";
    const db = f.stores.scopes.open("acme");
    const [template = ""] = seed(db);
    const policy = attest(db, "volume", [grant, "anna@example.org"], "2026-07-10T08:00:00.000Z");
    // The count reads the journal rows, not how a proposal came in: filing 1000 by intake took 25 s locally and 70 s in CI,
    // each intake slower as the scope grows, so the proposals are copies by SQL and only their rejections are real rows.
    const discardVolume = (n: number, from: number): void => {
      db.transaction(() => {
        for (let i = from; i < from + n; i += 1) {
          const id = copied(db, template, `Lager Nord Posten ${String(i)}.`);
          journal(db, reject(db, id, `discard-policy:standing-${String(policy)}:volume`, [grant, "anna@example.org"], "2026-07-15T08:00:00.000Z"), policy, "volume", id, null, "2026-07-15T08:00:00.000Z");
        }
      })();
    };
    discardVolume(DISCARD_DAILY_LIMIT - 1, 0);
    expect((await standingOf(f)).standing?.policies[0]).toMatchObject({ discarded: { volume: DISCARD_DAILY_LIMIT - 1 }, attester_active: true, halted: null });
    discardVolume(1, DISCARD_DAILY_LIMIT);
    const limited = await standingOf(f);
    expect(limited.standing?.policies[0]).toMatchObject({ attester_active: true, halted: "daily-limit" });
    expectFinding(checkDiscardPolicies(limited.status), "warn", "(active, halted: daily-limit)", "at most 1000 proposals a zone day");
    // 22:30 UTC is already the next day in Berlin (summer time): the limit counts anew.
    now = new Date("2026-07-15T22:30:00Z");
    expect((await standingOf(f)).standing?.policies[0]).toMatchObject({ halted: null });
    now = new Date("2026-07-15T12:00:00Z");
    expect((await f.post(`/ops/grants/${grant}/disable`, {})).status).toBe(200);
    expect((await standingOf(f)).standing?.policies[0]).toMatchObject({ attester_active: false, halted: "attester-inactive" });
    revoke(db, policy);
    expect((await standingOf(f)).standing?.policies[0]).toMatchObject({ state: "revoked", attester_active: null, halted: null });
  });
});
