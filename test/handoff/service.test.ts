import { describe, expect, it } from "vitest";
import type { HandoffConnector } from "../../src/contracts/connector.js";
import { FakeEntryStatePort, FakeHandoffConnector, type FakeCommitment } from "../../src/contracts/fakes/index.js";
import type { EntryRef } from "../../src/contracts/kinds.js";
import type { EntryReadPort, RenderableEntry } from "../../src/contracts/ports.js";
import { HandoffService } from "../../src/handoff/service.js";
import { reconcileHandoffs } from "../../src/handoff/run.js";
import { graphFixture, seedEntity } from "../graph/support.js";
import { handoffPortContract } from "../fixtures/contracts/conformance.js";
import { NOW } from "../support/db.js";

/** Entries by ref, replaced on `add`, as the integration's store would hold one commitment. */
class Entries implements EntryReadPort {
  readonly byRef = new Map<string, RenderableEntry>();
  list(): Promise<readonly RenderableEntry[]> {
    return Promise.resolve([...this.byRef.values()]);
  }
  get(_scope: string, ref: EntryRef): Promise<RenderableEntry | null> {
    return Promise.resolve(this.byRef.get(ref) ?? null);
  }
}

function subject(target: HandoffConnector | null, statusMap: Record<string, "open" | "done" | "dropped"> = {}) {
  const f = graphFixture();
  seedEntity(f.db, { name: "Anna" });
  seedEntity(f.db, { name: "Bernd Braun", type: "person" });
  const entries = new Entries();
  const state = new FakeEntryStatePort();
  const service = new HandoffService({ scopes: f.stores.scopes, entries, state, now: () => NOW, target: (scope) => (scope === "acme" && target !== null ? { id: "acme-tasks", system: "clickup", connector: target, statusMap } : null) });
  const add = (commitment: EntryRef, value: FakeCommitment): void => {
    entries.byRef.set(commitment, {
      line: { ref: commitment, kind: "commitment", statement: value.item.statement, said_at: "2026-03-12T09:00:00.000Z", source_kind: "mail", origin: value.confirmed ? "person-confirmed" : "proposed", recheck: false, corroborated_by: 0, via: null, trust: value.confirmed ? { level: "confirmed", basis: "person", conflicts: [] } : { level: "unconfirmed", basis: null, conflicts: [] } },
      details: { debtor: value.item.debtor.entity, creditor: null, due: value.item.due ?? "none", due_basis: "stated", state: value.open ? "open" : "done", handoff: null },
      reading: null,
      speaker: null,
      sourceTitle: null,
    });
  };
  return { service: Object.assign(service, { add }), state, db: f.db };
}

handoffPortContract((target) => subject(target).service, () => new FakeHandoffConnector());

const ITEM = { statement: "Bernd schickt die Preisliste an den Einkauf.", due: "2026-03-13", debtor: { entity: "entity/acme-e0002", name: "x" }, ref: "rule/acme-0001@1" };

describe("handoff service", () => {
  it("sends statement, due, debtor from the graph and the ref, marks the commitment, and logs no text", async () => {
    const target = new FakeHandoffConnector();
    const { service, state, db } = subject(target);
    service.add("rule/acme-0001@1", { item: ITEM, confirmed: true, open: true });
    expect((await service.handoff("acme", "rule/acme-0001@1")).outcome).toBe("created");
    expect(target.created.map((t) => t.item)).toEqual([{ ...ITEM, debtor: { entity: "entity/acme-e0002", name: "Bernd Braun" } }]);
    expect(state.changes.map((c) => c.state)).toEqual(["handed-off:clickup:task-1"]);
    expect(JSON.stringify(db.prepare("SELECT * FROM outbound_log").all())).not.toContain("Preisliste");
  });

  it("turns a mapped status into state through the port, and nothing else", async () => {
    const target = new FakeHandoffConnector();
    const { service, state } = subject(target, { complete: "done" });
    service.add("rule/acme-0001@1", { item: ITEM, confirmed: true, open: true });
    await service.handoff("acme", "rule/acme-0001@1");
    const at = "2026-03-14T10:00:00.000Z";
    await service.statusChanged("acme", { system: "clickup", external_ref: "task-1", change: { field: "status", value: "in progress" }, at });
    await service.statusChanged("acme", { system: "clickup", external_ref: "task-1", change: { field: "due", value: "2026-04-01" }, at });
    await service.statusChanged("acme", { system: "clickup", external_ref: "task-9", change: { field: "status", value: "complete" }, at });
    await service.statusChanged("acme", { system: "clickup", external_ref: "task-1", change: { field: "status", value: "Complete" }, at });
    expect(state.changes.map((c) => [c.ref, c.state, c.cause])).toEqual([
      ["rule/acme-0001@1", "handed-off:clickup:task-1", null],
      ["rule/acme-0001", "done", { by: "event", system: "clickup", external_ref: "task-1", at }],
    ]);
  });

  it("keeps the connector's own task against a report, and takes status only from its own tasks", async () => {
    const target = new FakeHandoffConnector();
    const { service, state, db } = subject(target, { complete: "done" });
    service.add("rule/acme-0001@1", { item: ITEM, confirmed: true, open: true });
    service.add("rule/acme-0002@1", { item: { ...ITEM, ref: "rule/acme-0002@1" }, confirmed: true, open: true });
    await service.handoff("acme", "rule/acme-0001@1");
    await service.report("acme", "rule/acme-0001@1", { system: "clickup", ref: "foreign-1" });
    await service.report("acme", "rule/acme-0002@1", { system: "clickup", ref: "foreign-2" });
    expect(db.prepare("SELECT key, connector, external_ref FROM outbound_log ORDER BY key").all()).toEqual([
      { key: "groundnote:acme:rule/acme-0001", connector: "acme-tasks", external_ref: "task-1" },
      { key: "groundnote:acme:rule/acme-0002", connector: "report:clickup", external_ref: "foreign-2" },
    ]);
    const at = "2026-03-14T10:00:00.000Z";
    await service.statusChanged("acme", { system: "clickup", external_ref: "foreign-1", change: { field: "status", value: "complete" }, at });
    await service.statusChanged("acme", { system: "clickup", external_ref: "foreign-2", change: { field: "status", value: "complete" }, at });
    expect(state.changes.map((c) => c.state)).toEqual(["handed-off:clickup:task-1", "handed-off:clickup:foreign-2"]);
  });

  it("keeps a handoff in flight against a report that arrives meanwhile", async () => {
    const target = new FakeHandoffConnector();
    const { service, db } = subject(target, { complete: "done" });
    service.add("rule/acme-0001@1", { item: ITEM, confirmed: true, open: true });
    const findByKey = target.findByKey.bind(target);
    target.findByKey = async (key) => {
      await service.report("acme", "rule/acme-0001@1", { system: "clickup", ref: "foreign-1" });
      return findByKey(key);
    };
    expect((await service.handoff("acme", "rule/acme-0001@1")).outcome).toBe("created");
    expect(db.prepare("SELECT connector, state, external_ref FROM outbound_log").all()).toEqual([{ connector: "acme-tasks", state: "created", external_ref: "task-1" }]);
  });

  it("repeats the mark when a run failed after the ledger said created, and ignores a status named like a prototype key", async () => {
    const target = new FakeHandoffConnector();
    const { service, state } = subject(target, { complete: "done" });
    service.add("rule/acme-0001@1", { item: ITEM, confirmed: true, open: true });
    const mark = state.markHandedOff.bind(state);
    state.markHandedOff = () => Promise.reject(new Error("port down"));
    await expect(service.handoff("acme", "rule/acme-0001@1")).rejects.toThrow("port down");
    state.markHandedOff = mark;
    expect(await service.handoff("acme", "rule/acme-0001@1")).toEqual({ outcome: "already-there", external_ref: "task-1" });
    expect(state.changes.map((c) => c.state)).toEqual(["handed-off:clickup:task-1"]);
    for (const value of ["constructor", "__proto__", "toString"]) {
      await service.statusChanged("acme", { system: "clickup", external_ref: "task-1", change: { field: "status", value }, at: "2026-03-14T10:00:00.000Z" });
    }
    expect(state.changes).toHaveLength(1);
  });

  it("reconciles every created task of the scope's target", async () => {
    const target = new FakeHandoffConnector();
    const { service, state } = subject(target, { complete: "done" });
    service.add("rule/acme-0001@1", { item: ITEM, confirmed: true, open: true });
    await service.handoff("acme", "rule/acme-0001@1");
    const result = await reconcileHandoffs(service, "acme", "clickup", (ref) => Promise.resolve(ref === "task-1" ? { status: "complete", due: null } : null), () => NOW);
    expect(result).toEqual({ read: 1, failed: [] });
    expect(state.changes.at(-1)?.state).toBe("done");
  });
});
