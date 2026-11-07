import { afterEach, describe, expect, it } from "vitest";
import { decide } from "../../src/decision/decide.js";
import { NOW } from "../support/db.js";
import { SourceRequest } from "../../src/domain/source-schemas.js";
import { approval, closeRefreshers, jamieSource, meeting, QUOTE, refresher, SETTINGS, type Refresher } from "./policy/refresh-fixture.js";
import { DECIDE_STRUCTURE } from "../memory/identity/support.js";

afterEach(closeRefreshers);

const CONTEXT = { grantId: "person:1", identity: "anna@example.org", now: NOW, lexical: SETTINGS.lexical, structure: DECIDE_STRUCTURE };

const OTHER_SOURCE = "jamie:m-8";

/** A proposal on a second meeting, whose quote the follow-up of the first does not touch. */
function proposeElsewhere(r: Refresher): string {
  const request = jamieSource(meeting("Bob Gast"));
  const stored = r.store(SourceRequest.parse({ ...request, source: { ...request.source, id: OTHER_SOURCE } }));
  expect(stored.ok).toBe(true);
  return r.propose({ statement: "Vor Bestellungen die Lieferzeit bei Haken klären.", valid_from: "2026-03-01", source: { kind: "jamie", id: OTHER_SOURCE, quote: QUOTE, timestamp_s: 120, link: null } });
}

/** X confirmed, Y supersedes X and is confirmed by a person, then Y's quote is lost: Y is `proposed`, X stays superseded by it. */
function demoted(): { r: Refresher; x: string; y: string; version: number } {
  const r = refresher(approval("manual"));
  const x = r.propose({ statement: "Vor Bestellungen die Lieferzeit der Haken abfragen." });
  r.person(x, "confirm", 1);
  const y = r.propose({ supersedes: x });
  r.person(y, "confirm", 1);
  expect(r.status(x)).toBe("superseded");
  const stored = r.store(jamieSource(meeting("Bob Gast", "Ganz andere Worte, das Zitat ist weg.")));
  expect(stored.ok && stored.refresh?.rules.find((e) => e.ref.startsWith(`rule/${y}@`))?.action).toBe("quote-lost");
  const version = r.versions(y).at(-1)?.version ?? 0;
  expect(r.status(y)).toBe("proposed");
  return { r, x, y, version };
}

describe("decide() on a demoted rule with supersedes (docs/feeders.md §13.4)", () => {
  it("confirm: no second version of the predecessor, no predecessor-not-confirmed", () => {
    const { r, x, y, version } = demoted();
    const before = r.versions(x);
    const result = decide(r.db, y, { decision: "confirm", version }, CONTEXT);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.decided.refs).toEqual([`rule/${y}@${String(version + 1)}`]);
    expect(r.status(y)).toBe("confirmed");
    expect(r.versions(x)).toEqual(before);
    expect(r.status(x)).toBe("superseded");
  });

  it("the predecessor is not re-checked for valid_from: the person may move the start before it", () => {
    const { r, y, version } = demoted();
    const result = decide(r.db, y, { decision: "confirm", version, change: { valid_from: "2020-01-01" } }, CONTEXT);
    expect(result.ok).toBe(true);
  });

  it("another change.supersedes takes the normal path: a confirmed one is replaced", () => {
    const { r, y, version } = demoted();
    const other = proposeElsewhere(r);
    r.person(other, "confirm", 1);
    const result = decide(r.db, y, { decision: "confirm", version, change: { supersedes: other } }, CONTEXT);
    expect(result.ok).toBe(true);
    expect(r.status(other)).toBe("superseded");
  });

  it("another change.supersedes that is not confirmed: 409 predecessor-not-confirmed as today", () => {
    const { r, y, version } = demoted();
    const open = proposeElsewhere(r);
    const result = decide(r.db, y, { decision: "confirm", version, change: { supersedes: open } }, CONTEXT);
    expect(result).toMatchObject({ ok: false, error: { status: 409, code: "predecessor-not-confirmed" } });
  });

  it("a predecessor superseded by a third rule still answers 409: only its own replacement is exempt", () => {
    const r = refresher(approval("manual"));
    const x = r.propose({ statement: "Vor Bestellungen die Lieferzeit der Haken abfragen." });
    r.person(x, "confirm", 1);
    const first = r.propose({ supersedes: x, statement: "Vor Bestellungen die Lieferzeit bei Haken klären." });
    const second = r.propose({ supersedes: x });
    r.person(first, "confirm", 1);
    expect(decide(r.db, second, { decision: "confirm", version: 1 }, CONTEXT)).toMatchObject({ ok: false, error: { code: "predecessor-not-confirmed" } });
  });

  it("a revoked predecessor still answers 409", () => {
    const r = refresher(approval("manual"));
    const x = r.propose({ statement: "Vor Bestellungen die Lieferzeit der Haken abfragen." });
    r.person(x, "confirm", 1);
    const y = r.propose({ supersedes: x });
    expect(decide(r.db, x, { decision: "revoke", version: 2, valid_until: "2026-04-01", reason: "gilt nicht mehr" }, CONTEXT).ok).toBe(true);
    expect(decide(r.db, y, { decision: "confirm", version: 1 }, CONTEXT)).toMatchObject({ ok: false, error: { code: "predecessor-not-confirmed" } });
  });

  it("reject leaves the predecessor superseded", () => {
    const { r, x, y, version } = demoted();
    const before = r.versions(x);
    expect(decide(r.db, y, { decision: "reject", version, reason: "stimmt nicht" }, CONTEXT).ok).toBe(true);
    expect(r.status(y)).toBe("rejected");
    expect(r.versions(x)).toEqual(before);
  });

  it("while it waits, neither rule counts as valid", () => {
    const { r, x, y } = demoted();
    expect([r.status(x), r.status(y)]).toEqual(["superseded", "proposed"]);
  });
});
