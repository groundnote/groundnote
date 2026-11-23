import { afterEach, describe, expect, it } from "vitest";
import { FakeQualityGate, FakeRelationJudge } from "../../src/contracts/fakes/index.js";
import type { RelationJudgePort } from "../../src/contracts/ports.js";
import type { Db } from "../../src/db/connection.js";
import type { GraphError } from "../../src/graph/errors.js";
import type { ProposableType } from "../../src/graph/link-types.js";
import { releaseLinksAt } from "../../src/structure/policy/adopt.js";
import { intakeLink, intakeProposalLink, type IntakeDeps } from "../../src/structure/policy/intake.js";
import { askHeld, RelationSettler, type RelationDeps } from "../../src/structure/policy/relation.js";
import { insert, jamieSource, NOW, ruleRow, version } from "../support/db.js";
import { linkSettlePortContract } from "../fixtures/contracts/conformance.js";
import { tombstone } from "../support/redaction.js";
import { closeIdentityFixtures, identityWorld, type IdentityWorld } from "../memory/identity/support.js";

afterEach(closeIdentityFixtures);

interface World extends IdentityWorld {
  db: Db;
  intake: IntakeDeps;
  waiting: Set<string>;
  paused: { on: boolean };
  deps: RelationDeps;
}

function world(mode: "autonomous" | "manual" = "autonomous"): World {
  const base = identityWorld(mode);
  const db = base.open("acme");
  insert(db, "source", jamieSource());
  const waiting = new Set<string>();
  const paused = { on: false };
  const gate = Object.assign(new FakeQualityGate(), { adoptionPaused: () => paused.on });
  const deps: RelationDeps = { open: (scope) => base.open(scope), approval: base.person.approval, zone: "Europe/Berlin", now: () => NOW, log: base.person.log, isWaiting: (ref) => waiting.has(ref), gate };
  return { ...base, db, intake: { approval: base.person.approval, log: base.person.log }, waiting, paused, deps };
}

/** A rule a person confirmed, of `kind`. */
function rule(w: World, statement: string): string {
  const { n } = w.db.prepare("SELECT coalesce(max(seq), 0) + 1 AS n FROM rule").get() as { n: number };
  insert(w.db, "rule", ruleRow(n));
  const id = `acme-${String(n).padStart(4, "0")}`;
  const text = `${statement} (Regel ${String(n)})`;
  insert(w.db, "rule_version", version({ rule_id: id, statement: text }));
  insert(w.db, "rule_version", version({ rule_id: id, statement: text, version: 2, status: "confirmed", reason: "confirmed", changed_by: "person:1" }));
  return `rule/${id}`;
}

function propose(w: World, from: string, to: string, type: ProposableType = "corroborates") {
  return intakeLink({ ...w.f.deps, db: w.db }, { from_ref: from, to_ref: to, type, confidence: 0.9, reason: "the same statement" }, w.intake);
}

describe("LinkSettlePort over the real settler", () => {
  linkSettlePortContract(() => {
    const w = world();
    const real = new RelationSettler(w.deps);
    const ids = new Map<string, { link: string; from: string }>();
    const key = (scope: string, name: string) => `${scope} ${name}`;
    const idOf = (scope: string, name: string) => ids.get(key(scope, name))?.link ?? name;
    return {
      port: { settle: (scope, name, verdict, waited) => real.settle(scope, idOf(scope, name), verdict, waited) },
      held: (scope, name) => {
        const from = rule(w, `Lieferzeit erfragen ${name}`);
        const answer = propose(w, from, rule(w, `Lieferzeit immer erst erfragen ${name}`));
        if (answer.reasons?.[0] !== "relation-pending" || answer.link.id === null) throw new Error(`not held: ${JSON.stringify(answer.reasons)}`);
        ids.set(key(scope, name), { link: answer.link.id, from });
      },
      // A person rejected another link between the same two ends: a deterministic check fails now.
      lost: (scope, name) => {
        const held = ids.get(key(scope, name));
        if (held === undefined) throw new Error(name);
        const other = w.db.prepare("SELECT to_ref FROM link WHERE id = ?").get(held.link) as { to_ref: string };
        const { n } = w.db.prepare("SELECT coalesce(max(seq), 0) + 1 AS n FROM link").get() as { n: number };
        const id = `acme-l${String(n).padStart(4, "0")}`;
        insert(w.db, "link", { follows_proposal: 0, seq: n, id, from_ref: held.from, to_ref: other.to_ref, type: "related", origin: "proposed", confidence: 0.6, reason: "x", evidence: null, valid_from: NOW.toISOString(), valid_to: null, created_at: NOW.toISOString(), created_by: "service:1" });
        insert(w.db, "review", { via: "single", seq: n, id: `acme-r${String(n).padStart(4, "0")}`, target: `link/${id}`, verdict: "reject", decided_by: "person:1", decided_by_identity: "anna@example.org", decided_at: NOW.toISOString(), reason: "no", new_version: null });
      },
      endWaits: (scope, name) => {
        const held = ids.get(key(scope, name));
        if (held !== undefined) w.waiting.add(held.from);
      },
      endSettled: (scope, name) => {
        const held = ids.get(key(scope, name));
        if (held !== undefined) w.waiting.delete(held.from);
      },
      gate: () => {
        w.paused.on = true;
      },
    };
  });
});

describe("a link that followed a proposal (D416, as D309)", () => {
  it("waits for its rule, and once a person confirmed the rule, the release hands it to the judge", () => {
    const w = world();
    const { n } = w.db.prepare("SELECT coalesce(max(seq), 0) + 1 AS n FROM rule").get() as { n: number };
    insert(w.db, "rule", ruleRow(n));
    const id = `acme-${String(n).padStart(4, "0")}`;
    insert(w.db, "rule_version", version({ rule_id: id, statement: "Lieferzeit erst erfragen (Vorschlag)" }));
    const answer = intakeProposalLink({ ...w.f.deps, db: w.db }, { from_ref: `rule/${id}`, to_ref: rule(w, "Lieferzeit immer erfragen"), type: "corroborates", reason: "Bitte die Lieferzeit erst abfragen." }, w.intake);
    expect(answer.reasons).toEqual(["end-unconfirmed"]);
    expect(w.db.prepare("SELECT count(*) AS n FROM relation_hold").get()).toEqual({ n: 0 });
    insert(w.db, "rule_version", version({ rule_id: id, statement: "Lieferzeit erst erfragen (Vorschlag)", version: 2, status: "confirmed", reason: "confirmed", changed_by: "person:1" }));
    releaseLinksAt(w.db, { approval: w.intake.approval, scope: "acme", now: NOW, zone: "Europe/Berlin", log: w.intake.log }, `rule/${id}`);
    expect(w.db.prepare("SELECT link_id, settled_at FROM relation_hold").all()).toEqual([{ link_id: answer.link.id, settled_at: null }]);
    expect(w.db.prepare("SELECT confidence, follows_proposal FROM link WHERE id = ?").get(answer.link.id)).toEqual({ confidence: null, follows_proposal: 1 });
  });
});

describe("intake of judged links", () => {
  it("holds a link that passes every check, adopts nothing, and answers relation-pending", () => {
    const w = world();
    const answer = propose(w, rule(w, "A"), rule(w, "B"));
    expect(answer).toMatchObject({ adoption: "review", reasons: ["relation-pending"] });
    expect(w.db.prepare("SELECT count(*) AS n FROM structure_adoption").get()).toEqual({ n: 0 });
    expect(w.db.prepare("SELECT settled_at FROM relation_hold").all()).toEqual([{ settled_at: null }]);
  });

  it("holds nothing in mode manual, and a link with an exception goes to a person at once", () => {
    const manual = world("manual");
    expect(propose(manual, rule(manual, "A"), rule(manual, "B")).reasons).toEqual(["mode"]);
    const w = world();
    const weak = intakeLink({ ...w.f.deps, db: w.db }, { from_ref: rule(w, "A"), to_ref: rule(w, "B"), type: "corroborates", confidence: 0.2, reason: "maybe" }, w.intake);
    expect(weak.reasons).toEqual(["uncertain"]);
    expect(w.db.prepare("SELECT count(*) AS n FROM relation_hold").get()).toEqual({ n: 0 });
  });

  it("askHeld sends both statements to the judge after the commit and adopts on a clear yes", async () => {
    const w = world();
    const answer = propose(w, rule(w, "Erst die Lieferzeit erfragen."), rule(w, "Lieferzeit vor der Bestellung klären."));
    const judge = new FakeRelationJudge({ relation: "agrees", confidence: 0.95 });
    const asked = await askHeld("acme", w.deps, judge, new RelationSettler(w.deps));
    expect(asked).toEqual([{ link: answer.link.id, result: { outcome: "adopted" } }]);
    expect(judge.requests.map((r) => [r.link_type, r.from.statement, r.to.statement])).toEqual([["corroborates", "Erst die Lieferzeit erfragen. (Regel 1)", "Lieferzeit vor der Bestellung klären. (Regel 2)"]]);
  });

  it("a hold whose link a person decided meanwhile is closed, the judge is not asked, and it blocks nothing behind it", async () => {
    const w = world();
    const decided = propose(w, rule(w, "A"), rule(w, "B"));
    insert(w.db, "review", { via: "single", seq: 1, id: "acme-r0001", target: `link/${decided.link.id ?? ""}`, verdict: "reject", decided_by: "person:1", decided_by_identity: "anna@example.org", decided_at: NOW.toISOString(), reason: "no", new_version: null });
    const open = propose(w, rule(w, "C"), rule(w, "D"));
    const judge = new FakeRelationJudge({ relation: "agrees", confidence: 0.95 });
    const asked = await askHeld("acme", w.deps, judge, new RelationSettler(w.deps), 1);
    expect(asked).toEqual([{ link: open.link.id, result: { outcome: "adopted" } }]);
    expect(judge.requests).toHaveLength(1);
    expect(w.db.prepare("SELECT outcome FROM relation_hold WHERE link_id = ?").get(decided.link.id)).toEqual({ outcome: "person" });
  });

  it("an end still waiting: the judge is not asked, and the clock starts anew", async () => {
    const w = world();
    const from = rule(w, "A");
    const held = propose(w, from, rule(w, "B"));
    w.waiting.add(from);
    const judge = new FakeRelationJudge({ relation: "agrees", confidence: 0.95 });
    expect(await askHeld("acme", w.deps, judge, new RelationSettler(w.deps))).toEqual([{ link: held.link.id, result: { outcome: "waiting" } }]);
    expect(judge.requests).toHaveLength(0);
  });

  it("hands the judge a stillSendable over both ends: an end erased while the port waits stops the send (D472)", async () => {
    for (const end of ["from", "to"] as const) {
      const w = world();
      const refs = { from: rule(w, "Erst die Lieferzeit erfragen."), to: rule(w, "Lieferzeit vor der Bestellung klären.") };
      propose(w, refs.from, refs.to);
      const seen: boolean[] = [];
      // stands for the port: it asks before the request, the erasure commits while it waits, it asks again before the retry
      const judge: RelationJudgePort = {
        judge: (request) => {
          seen.push(request.stillSendable());
          tombstone(w.db, refs[end]);
          seen.push(request.stillSendable());
          return Promise.resolve({ relation: "not-judged", reason: "failed" });
        },
      };
      await askHeld("acme", w.deps, judge, new RelationSettler(w.deps));
      expect(seen, end).toEqual([true, false]);
    }
  });

  it("a source end is its own target: its erasure while the port waits stops the send (D472)", async () => {
    const w = world();
    const { n } = w.db.prepare("SELECT coalesce(max(seq), 0) + 1 AS n FROM rule").get() as { n: number };
    insert(w.db, "rule", ruleRow(n));
    const id = `acme-${String(n).padStart(4, "0")}`;
    const details = JSON.stringify({ debtor: "entity/acme-e0001", creditor: null, due: "none", due_basis: "stated", state: "open", handoff: null });
    const commitment = { rule_id: id, kind: "commitment", statement: "Bernd schickt die Preisliste bis Freitag.", details };
    insert(w.db, "rule_version", version(commitment));
    insert(w.db, "rule_version", version({ ...commitment, version: 2, status: "confirmed", reason: "confirmed", changed_by: "person:1" }));
    const answer = propose(w, "source/jamie:m1", `rule/${id}`, "fulfils");
    expect(answer.reasons).toEqual(["relation-pending"]);
    const seen: boolean[] = [];
    const judge: RelationJudgePort = {
      judge: (request) => {
        seen.push(request.stillSendable());
        tombstone(w.db, "source/jamie:m1");
        seen.push(request.stillSendable());
        return Promise.resolve({ relation: "not-judged", reason: "failed" });
      },
    };
    await askHeld("acme", w.deps, judge, new RelationSettler(w.deps));
    expect(seen).toEqual([true, false]);
  });

  it("without the use switched on, nothing is adopted: a person gets it", async () => {
    const w = world();
    propose(w, rule(w, "A"), rule(w, "B"));
    const asked = await askHeld("acme", w.deps, new FakeRelationJudge({ relation: "not-judged", reason: "off" }), new RelationSettler(w.deps));
    expect(asked[0]?.result).toEqual({ outcome: "person", exception: "relation-support" });
  });
});

describe("ends of memory links (MEMORY_LINK_ENDS)", () => {
  it.each<[string, () => [string, string], ProposableType]>([
    ["an entity end for corroborates", () => ["rule/acme-0001", "entity/acme-e0001"], "corroborates"],
    ["a source end for answers", () => ["source/jamie:m1", "rule/acme-0001"], "answers"],
  ])("refuses %s", (_case, ends, type) => {
    const w = world();
    rule(w, "A");
    const [from, to] = ends();
    expect(() => propose(w, from, to, type)).toThrow();
  });

  it("refuses answers to an entry that is no question", () => {
    const w = world();
    let refused: GraphError | undefined;
    try {
      propose(w, rule(w, "A"), rule(w, "B"), "answers");
    } catch (error) {
      refused = error as GraphError;
    }
    expect(refused?.body).toMatchObject({ error: "validation-failed", message: "answers ends at question" });
  });
});
