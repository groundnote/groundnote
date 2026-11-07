import { afterEach, describe, expect, it } from "vitest";
import type { Db } from "../../../src/db/connection.js";
import { writeEntryState } from "../../../src/decision/decide.js";
import { KindsEntryStatePort } from "../../../src/domain/kinds/state-port.js";
import { entryStatePortContract } from "../../fixtures/contracts/conformance.js";
import { insert, jamieSource, ruleRow, version, type Stores } from "../../support/db.js";
import { tombstone } from "../../support/redaction.js";
import { closeAll, kindsScope, SETTINGS } from "./fixture.js";

const opened: Stores[] = [];
afterEach(() => {
  closeAll(opened);
});

const SOURCE = "mail:<m1@example.org>";
/** The suite's source cause quotes the second sentence, the test below the third. */
const MAIL_TEXT = "Bernd schickt die Preisliste bis Freitag an den Einkauf. Die Preisliste ist beim Einkauf angekommen. Die Frage hat sich erledigt.";
const NOW = new Date("2026-03-20T12:00:00.000Z");
const COMMITMENT_DETAILS = { debtor: "entity/acme-e0002", creditor: null, due: "none", due_basis: "stated", state: "open", handoff: null };
const QUESTION_DETAILS = { asked_by: "entity/acme-e0001", asked_of: null, state: "open", answered_by: null };

/** Version 1 proposed and, unless `proposed`, version 2 confirmed by a person, as the decision path leaves them. */
function seedEntry(db: Db, seq: number, kind: string, details: object | null, proposed = false): void {
  const id = `acme-${String(seq).padStart(4, "0")}`;
  insert(db, "rule", ruleRow(seq));
  const base = { rule_id: id, kind, source_id: SOURCE, quote: "Bernd schickt die Preisliste bis Freitag an den Einkauf.", timestamp_s: null, details: details === null ? null : JSON.stringify(details) };
  insert(db, "rule_version", version(base));
  if (proposed) return;
  insert(db, "rule_version", version({ ...base, version: 2, status: "confirmed", reason: "confirmed", changed_at: "2026-03-12T11:00:00Z" }));
  insert(db, "decision", { rule_id: id, version: 1, kind: "confirm", origin: "grant", decided_by: "person:1", decided_by_identity: "anna@example.org", decided_at: "2026-03-12T11:00:00Z", reason: null, new_version: 2 });
}

function scope(): { db: Db; port: KindsEntryStatePort } {
  const db = kindsScope(opened);
  insert(db, "source", jamieSource({ id: SOURCE, kind: "mail", title: "Preisliste", excerpt: MAIL_TEXT }));
  seedEntry(db, 1, "commitment", COMMITMENT_DETAILS);
  seedEntry(db, 2, "question", QUESTION_DETAILS);
  seedEntry(db, 3, "note", null);
  return { db, port: new KindsEntryStatePort({ open: () => db, now: () => NOW, lexical: SETTINGS.lexical }) };
}

entryStatePortContract(() => scope().port);

const PERSON = { by: "person", grant: "person:1" } as const;
const versions = (db: Db, id: string) =>
  db.prepare("SELECT version, status, details, reason, changed_by, statement FROM rule_version WHERE rule_id = ? ORDER BY version").all(id) as {
    version: number;
    status: string;
    details: string | null;
    reason: string;
    changed_by: string;
    statement: string;
  }[];

describe("KindsEntryStatePort on the real tables", () => {
  it("writes a state change as a new confirmed version with only details changed and no decision row", async () => {
    const { db, port } = scope();
    expect(await port.setCommitmentState("acme", "rule/acme-0001", "done", PERSON)).toEqual({ outcome: "changed", ref: "rule/acme-0001" });
    const [, confirmed, changed] = versions(db, "acme-0001");
    expect(changed).toMatchObject({ version: 3, status: "confirmed", changed_by: "person:1", statement: confirmed?.statement, reason: "state done; cause person person:1" });
    expect(JSON.parse(changed?.details ?? "null")).toEqual({ ...COMMITMENT_DETAILS, state: "done" });
    expect(db.prepare("SELECT count(*) FROM decision WHERE rule_id = 'acme-0001'").pluck().get()).toBe(1);
  });

  it("keeps the quote of a source cause out of the reason, which a source tombstone would not clear", async () => {
    const { db, port } = scope();
    await port.setQuestionState("acme", "rule/acme-0002", "dropped", { by: "source", ref: `source/${SOURCE}`, quote: "Die Frage hat sich erledigt." });
    const last = versions(db, "acme-0002").at(-1);
    expect(last?.reason).toBe(`state dropped; cause source source/${SOURCE}`);
    expect(last?.changed_by).toBe(`source/${SOURCE}`);
  });

  it("refuses a source cause whose quote the stored source does not hold, and a handoff of a closed commitment", async () => {
    const { port } = scope();
    const invented = { by: "source", ref: `source/${SOURCE}`, quote: "Der Auftrag ist storniert worden." } as const;
    expect(await port.setCommitmentState("acme", "rule/acme-0001", "dropped", invented)).toEqual({ outcome: "refused", code: "cause-unproven" });
    expect(await port.setQuestionState("acme", "rule/acme-0002", "dropped", invented)).toEqual({ outcome: "refused", code: "cause-unproven" });
    await port.setCommitmentState("acme", "rule/acme-0001", "done", PERSON);
    expect(await port.markHandedOff("acme", "rule/acme-0001", { system: "clickup", ref: "task-1" })).toEqual({ outcome: "refused", code: "not-open" });
  });

  it("refuses a proposal, another kind, a redacted entry, an unknown source and a ref of another scope", async () => {
    const { db, port } = scope();
    seedEntry(db, 4, "commitment", COMMITMENT_DETAILS, true);
    expect(await port.setCommitmentState("acme", "rule/acme-0004", "done", PERSON)).toEqual({ outcome: "refused", code: "not-confirmed" });
    expect(await port.setCommitmentState("acme", "rule/acme-0002", "done", PERSON)).toEqual({ outcome: "refused", code: "wrong-kind" });
    expect(await port.setCommitmentState("acme", "rule/acme-0001", "done", { by: "source", ref: "source/mail:<x@example.org>", quote: "Erledigt, sagt Bernd." })).toEqual({ outcome: "refused", code: "source-unknown" });
    expect(await port.setCommitmentState("beta", "rule/acme-0001", "done", PERSON)).toEqual({ outcome: "refused", code: "not-found" });
    tombstone(db, "rule/acme-0001");
    expect(await port.setCommitmentState("acme", "rule/acme-0001", "done", PERSON)).toEqual({ outcome: "refused", code: "redacted" });
  });

  it("takes an event only from the task the commitment went to, and a second, other handoff not at all", async () => {
    const { port } = scope();
    await port.markHandedOff("acme", "rule/acme-0001", { system: "clickup", ref: "task-1" });
    expect(await port.markHandedOff("acme", "rule/acme-0001", { system: "clickup", ref: "task-2" })).toEqual({ outcome: "refused", code: "already-handed-off" });
    const foreign = { by: "event", system: "clickup", external_ref: "task-2", at: "2026-03-13T10:30:00.000Z" } as const;
    expect(await port.setCommitmentState("acme", "rule/acme-0001", "done", foreign)).toEqual({ outcome: "refused", code: "event-foreign" });
  });

  it("sets answered_by with answered and clears it when the question opens again", async () => {
    const { db, port } = scope();
    expect((await port.answerQuestion("acme", "rule/acme-0002", "rule/acme-0003@2", PERSON)).outcome).toBe("changed");
    expect(JSON.parse(versions(db, "acme-0002").at(-1)?.details ?? "null")).toMatchObject({ state: "answered", answered_by: "rule/acme-0003@2" });
    expect((await port.setQuestionState("acme", "rule/acme-0002", "open", PERSON)).outcome).toBe("changed");
    expect(JSON.parse(versions(db, "acme-0002").at(-1)?.details ?? "null")).toEqual(QUESTION_DETAILS);
    expect(await port.answerQuestion("acme", "rule/acme-0002", "rule/acme-0002", PERSON)).toEqual({ outcome: "refused", code: "answer-unknown" });
  });

  it("changes nothing but the owner fields: status, statement, quote, source and scope stay, any other write is refused", async () => {
    const { db, port } = scope();
    const columns = "kind, statement, source_id, quote, timestamp_s, said_at, speaker, relations, keywords, valid_from, valid_until, expires_on, supersedes, status, reading";
    const row = (v: number): unknown => db.prepare(`SELECT ${columns} FROM rule_version WHERE rule_id = 'acme-0001' AND version = ?`).get(v);
    // The scope is the file and the id's prefix; the rule row holds it and no state change writes that row.
    const ruleRowNow = (): unknown => db.prepare("SELECT seq, id, created_at, created_by FROM rule WHERE id = 'acme-0001'").get();
    const before = ruleRowNow();
    await port.markHandedOff("acme", "rule/acme-0001", { system: "clickup", ref: "task-1" });
    await port.setCommitmentState("acme", "rule/acme-0001", "done", PERSON);
    expect(row(3)).toEqual(row(2));
    expect(row(4)).toEqual(row(2));
    expect(ruleRowNow()).toEqual(before);
    const context = { now: NOW, lexical: SETTINGS.lexical };
    const write = (details: object): ReturnType<typeof writeEntryState> =>
      writeEntryState(db, "acme-0001", { details: JSON.stringify(details), reason: "test", changedBy: "person:1" }, context);
    const stored = JSON.parse(String(db.prepare("SELECT details FROM current_version WHERE rule_id = 'acme-0001'").pluck().get())) as Record<string, unknown>;
    expect(write({ ...stored, debtor: "entity/acme-e0001" })).toEqual({ ok: false, code: "not-owner-field" });
    expect(write({ ...stored, due: "2026-04-01" })).toEqual({ ok: false, code: "not-owner-field" });
    expect(write({ ...stored, statement: "Eine andere Aussage." })).toEqual({ ok: false, code: "not-owner-field" });
    expect(write(Object.fromEntries(Object.entries(stored).filter(([key]) => key !== "handoff")))).toEqual({ ok: false, code: "not-owner-field" });
    expect(writeEntryState(db, "acme-0003", { details: JSON.stringify({ state: "done" }), reason: "test", changedBy: "person:1" }, context)).toEqual({ ok: false, code: "not-owner-field" });
    expect(db.prepare("SELECT max(version) FROM rule_version WHERE rule_id = 'acme-0001'").pluck().get()).toBe(4);
  });
});
