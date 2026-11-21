import { chmodSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { applyChains } from "../../src/holder/pins.js";
import { DENIAL_MEMORY, DENIED_LINES_PER_OP, HOLDER_DENIED_LINES_PER_OP, HOLDER_POT_SUPPRESSED, HOST_POT_SUPPRESSED, POT_LINES_PER_OP, ReleaseDecisions, REQUEST_VERIFY_LIMIT, RESERVED_CODES, RESERVED_LINES_PER_OP, suppressedCode, VERIFIED_CONFIRMATIONS, VERIFIED_OPERATIONS, type Decided, type DecisionDeps, type Passed, type RecordOutcome, type ReservedCode } from "../../src/holder/release.js";
import { HeldRevocations, storeList, unlistedScopes, verifyBySshKeygen } from "../../src/holder/revocations.js";
import { openState, type OpenedState, type SignedLine } from "../../src/holder/state.js";
import { addStop } from "../../src/holder/stop.js";
import type { ReleaseTask } from "../../src/sealed/channel.js";
import { verifyOperation } from "../../src/sealed/operation.js";
import { SEALED_REF } from "../../src/sealed/ref.js";
import { KEYGEN, sshKey } from "../helpers/sealed-keys.js";
import { tempDir } from "../support/db.js";
import { chainKeys, strictSet } from "../support/sealed-chain.js";
import { AT, bench, epochOf, NOW, revocation, revocationList, signed, stateInput, type Bench } from "./direct-fixtures.js";

// The release decision of the always-on holder up to the kind floor (architecture.md §16.14 4i, §16.18 4i-2), against
// the holder state of the direct-path bench: scopes `acme` (signers of `keys`) and `beta` (of `other`) pinned. Every
// operation, request, grant and hash is invented; keys are made by ssh-keygen in a tmpdir.

const CLOCK = new Date(NOW.getTime() + 10 * 60_000);
const CREATED = new Date(NOW.getTime() + 6 * 60_000).toISOString();
const DAY = 24 * 60 * 60_000;
const entity = { type: "entity", ref: "entity/acme-e0001" } as const;

let ids = 0;
const releaseId = (): string => `rel-${String((ids += 1)).padStart(12, "0")}`;

function operationOf(b: Bench, over: Record<string, unknown> = {}, signer = b.keys.online): SignedLine {
  return signed(signer, "groundnote-sealed-op", {
    v: 1,
    instance: "inst-a",
    scope: "acme",
    op: "op-aaaaaaaaaaa1",
    purpose: { code: "tax-filing", note: "Erfundener Zweck" },
    refs: [{ ref: "groundnote:sealed/acme/s0001@1", kind: "tax-id", subject: entity, subject_label: "Erika Beispiel" }],
    requesters: ["service:3"],
    sinks: ["endpoint:tax-office", "restore"],
    max_releases: 2,
    not_after: new Date(CLOCK.getTime() + DAY).toISOString(),
    created_at: CREATED,
    ...over,
  });
}

function task(operation: SignedLine, over: Partial<ReleaseTask> = {}): ReleaseTask {
  return {
    scope: "acme",
    release_id: releaseId(),
    asked: "groundnote:sealed/acme/s0001@1",
    ref: "groundnote:sealed/acme/s0001@1",
    n: 1,
    op: "op-aaaaaaaaaaa1",
    sink: "endpoint:tax-office",
    requester: { grant: "service:3", asserted_by: "host" },
    requested_at: CLOCK.toISOString(),
    expires_at: new Date(CLOCK.getTime() + 5 * 60_000).toISOString(),
    tier: "standard",
    epoch: 1,
    blob_sha256: "b".repeat(64),
    blob: "AAAA",
    operation,
    revocations: [],
    confirmation: null,
    valid_until: null,
    document_date: null,
    dates: null,
    maps: [],
    ...over,
  };
}

interface Rig {
  b: Bench;
  state: OpenedState;
  held: HeldRevocations;
  deps: DecisionDeps;
  decisions: ReleaseDecisions;
  close(): Promise<void>;
}

/** Opens the bench's state as `run` would, out of `fresh`, with every dependency a test may replace. */
async function rig(over: Partial<DecisionDeps> = {}, given?: Bench): Promise<Rig> {
  const b = given ?? (await bench());
  const state = openState(stateInput(b));
  await state.setState({ ...state.current(), fresh: false });
  const held = new HeldRevocations(state);
  const deps: DecisionDeps = {
    instance: "inst-a",
    keygen: KEYGEN,
    state,
    held,
    caps: { entry: 3, scope: 20 },
    endpoints: [{ id: "tax-office", url: "https://127.0.0.1/inbox", spki_sha256: "a".repeat(64) }],
    verifyRevocation: verifyBySshKeygen,
    listed: () => Promise.resolve(true),
    gate: () => Promise.resolve("ok"),
    now: () => CLOCK,
    decrypt: () => Promise.reject(new Error("the decision up to the floor never decrypts")),
    ...over,
  };
  return {
    b,
    state,
    held,
    deps,
    decisions: new ReleaseDecisions(deps),
    close: async () => {
      await state.writer.run(() => undefined);
      state.release();
    },
  };
}

/** A stand-in for the steps of 4i-3: the `release` journal line with the sid of `task.ref`, in the same turn of the queue. */
function journalRelease(deps: DecisionDeps, t: ReleaseTask): (passed: Passed) => Promise<Passed> {
  return async (passed) => {
    const sid = SEALED_REF.exec(t.ref)?.[2] ?? "";
    await deps.state.appendJournal({ kind: "release", release_id: t.release_id, op: t.op, scope: t.scope, sid, n: t.n, sink: t.sink, requester: t.requester.grant, blob_sha256: t.blob_sha256, at: CLOCK.toISOString() });
    return passed;
  };
}

/** The outcome of 4i-4b is not the subject of most tests here; the test of j1 records its own. */
const noOutcome = (): Promise<void> => Promise.resolve();

async function decide(r: Rig, t: ReleaseTask, record: RecordOutcome = noOutcome): Promise<{ verdict: string; reason?: string; code?: string; alarm?: string | null }> {
  return r.decisions.decide(t, journalRelease(r.deps, t), record);
}

describe("one ReleaseDecisions per state (16.18 4i-6a, w3)", () => {
  it("a second instance for the same state throws sealed-holder-release-twice; another state gets its own", async () => {
    const r = await rig();
    let second: ReleaseDecisions | null = null;
    let thrown: unknown = null;
    try {
      second = new ReleaseDecisions({ ...r.deps });
    } catch (error) {
      thrown = error;
    }
    expect(second).toBeNull();
    expect(thrown).toMatchObject({ code: "sealed-holder-release-twice" });
    await r.close();
    const other = await rig();
    expect(other.decisions).toBeInstanceOf(ReleaseDecisions);
    await other.close();
  });
});

describe("the operation and the request (16.14 4i, 16.8)", () => {
  it("passes a request inside a signed operation and refuses each part outside it, every refusal with its reason and code", async () => {
    const r = await rig();
    const op = operationOf(r.b);
    expect(await decide(r, task(op))).toMatchObject({ verdict: "pass" });
    expect(await decide(r, task(op, { ref: "groundnote:sealed/acme/s0002@1", asked: "groundnote:sealed/acme/s0002@1" }))).toMatchObject({ verdict: "denied", reason: "operation", code: "sealed-release-ref" });
    expect(await decide(r, task(op, { ref: "groundnote:sealed/acme/s0001@2", n: 2 }))).toMatchObject({ reason: "operation", code: "sealed-release-ref" });
    expect(await decide(r, task(op, { n: 2 }))).toMatchObject({ reason: "operation", code: "sealed-release-ref" });
    expect(await decide(r, task(op, { requester: { grant: "service:4", asserted_by: "host" } }))).toMatchObject({ reason: "operation", code: "sealed-release-requester" });
    expect(await decide(r, task(op, { sink: "endpoint:other-office" }))).toMatchObject({ reason: "operation", code: "sealed-release-sink" });
    expect(await decide(r, task(op, { op: "op-aaaaaaaaaaa2" }))).toMatchObject({ reason: "operation", code: "sealed-release-op" });
    await r.close();
  });

  it("an unversioned signed ref admits the version here (the rollback rule follows in 4i-3)", async () => {
    const r = await rig();
    const op = operationOf(r.b, { refs: [{ ref: "groundnote:sealed/acme/s0001", kind: "tax-id", subject: entity, subject_label: "Erika Beispiel" }] });
    expect(await decide(r, task(op, { ref: "groundnote:sealed/acme/s0001@3", asked: "groundnote:sealed/acme/s0001", n: 3 }))).toMatchObject({ verdict: "pass" });
    await r.close();
  });

  it("no signed operation: another key, a broken signature or other bytes are refused with reason operation", async () => {
    const r = await rig();
    const good = operationOf(r.b);
    expect(await decide(r, task(operationOf(r.b, {}, r.b.other.online)))).toMatchObject({ reason: "operation", code: "sealed-operation-signer" });
    expect(await decide(r, task({ statement: good.statement, signature: operationOf(r.b, { max_releases: 3 }).signature }))).toMatchObject({ reason: "operation", code: "sealed-signature-invalid" });
    expect(await decide(r, task({ statement: good.statement.replace('"max_releases":2', '"max_releases":9'), signature: good.signature }))).toMatchObject({ reason: "operation", code: "sealed-signature-invalid" });
    await r.close();
  });

  it("the two scope tests of 16.8: an operation of scope A naming a ref of scope B, and one of A signed by B's signer", async () => {
    const r = await rig();
    const crossRef = operationOf(r.b, { refs: [{ ref: "groundnote:sealed/beta/s0001@1", kind: "tax-id", subject: entity, subject_label: "Erika Beispiel" }] });
    expect(await decide(r, task(crossRef))).toMatchObject({ reason: "operation", code: "sealed-operation-ref-scope" });
    expect(await decide(r, task(operationOf(r.b, {}, r.b.other.online)))).toMatchObject({ reason: "operation", code: "sealed-operation-signer" });
    const forBeta = task(operationOf(r.b), { scope: "beta", ref: "groundnote:sealed/beta/s0001@1", asked: "groundnote:sealed/beta/s0001@1" });
    expect(await decide(r, forBeta)).toMatchObject({ verdict: "denied", reason: "operation" });
    await r.close();
  });

  it("after not_after, and a lifetime beyond 7 days, are refused with reason operation", async () => {
    const r = await rig({ now: () => new Date(CLOCK.getTime() + 2 * DAY) });
    const op = operationOf(r.b, { not_after: new Date(CLOCK.getTime() + DAY).toISOString() });
    expect(await decide(r, task(op, { expires_at: new Date(CLOCK.getTime() + 3 * DAY).toISOString() }))).toMatchObject({ reason: "operation", code: "sealed-operation-expired" });
    await r.close();
    const long = await rig();
    const tooLong = operationOf(long.b, { not_after: new Date(CLOCK.getTime() + 8 * DAY).toISOString() });
    expect(await decide(long, task(tooLong))).toMatchObject({ reason: "operation", code: "sealed-operation-lifetime" });
    await long.close();
  });

  it("a request past expires_at and a strict blob are refused before the operation is verified, and journal nothing", async () => {
    let verified = 0;
    const r = await rig({ verifyOperation: (...args) => ((verified += 1), verifyOperation(...args)) });
    const op = operationOf(r.b);
    const late = task(op, { expires_at: new Date(CLOCK.getTime() - 1).toISOString() });
    expect(await decide(r, late)).toMatchObject({ reason: "operation", code: "sealed-release-expired" });
    const strict = task(op, { tier: "strict" });
    expect(await decide(r, strict)).toMatchObject({ reason: "blob-mismatch", code: "sealed-release-tier" });
    expect(verified).toBe(0);
    expect(r.state.journal().has(late.release_id) || r.state.journal().has(strict.release_id)).toBe(false);
    await r.close();
  });

  it("the sinks restore and display are always refused at the step tier on the always-on holder, though the operation signs them (S2)", async () => {
    const r = await rig();
    const op = operationOf(r.b, { sinks: ["endpoint:tax-office", "restore", "display"] });
    expect(await decide(r, task(op, { sink: "restore" }))).toMatchObject({ reason: "operation", code: "sealed-release-restore" });
    expect(await decide(r, task(op, { sink: "display" }))).toMatchObject({ reason: "operation", code: "sealed-release-display" });
    await r.close();
  });

  it("a scope without a pinned strict epoch is refused before any process", async () => {
    let verified = 0;
    const r = await rig({ verifyOperation: (...args) => ((verified += 1), verifyOperation(...args)) });
    const t = task(operationOf(r.b), { scope: "gamma", ref: "groundnote:sealed/gamma/s0001@1", asked: "groundnote:sealed/gamma/s0001@1" });
    expect(await decide(r, t)).toMatchObject({ reason: "operation", code: "sealed-release-scope-unpinned" });
    expect(verified).toBe(0);
    await r.close();
  });
});

describe("a flood of one operation (S1 of the 4i-2 review)", () => {
  it("100 requests of one signed operation with a wrong sink: one operation check, no revocation check, a bounded journal", async () => {
    let operations = 0;
    let revocations = 0;
    const r = await rig({
      verifyOperation: (...args) => ((operations += 1), verifyOperation(...args)),
      verifyRevocation: (...args) => ((revocations += 1), verifyBySshKeygen(...args)),
    });
    const op = operationOf(r.b);
    const carried = Array.from({ length: 3 }, () => ({ ...revocation(r.b.keys.online), received_at: AT }));
    const flood = Array.from({ length: 100 }, () => task(op, { sink: "endpoint:other-office", revocations: carried }));
    for (const t of flood) expect(await decide(r, t)).toMatchObject({ reason: "operation", code: "sealed-release-sink" });
    expect(operations).toBe(1);
    expect(revocations).toBe(0);
    expect(r.state.journal().deniedCount({ op: "op-aaaaaaaaaaa1" })).toBe(DENIED_LINES_PER_OP + 1);
    expect(flood.filter((t) => r.state.journal().has(t.release_id))).toHaveLength(DENIED_LINES_PER_OP + 1);
    await r.close();
  });

  it("after 8 sink denials one summary line stands for the rest of that code; a requester denial and a stop are still journaled", async () => {
    const r = await rig();
    const op = operationOf(r.b);
    const cheap = Array.from({ length: DENIED_LINES_PER_OP + 3 }, () => task(op, { sink: "endpoint:other-office" }));
    for (const t of cheap) expect(await decide(r, t)).toMatchObject({ code: "sealed-release-sink" });
    const journal = r.state.journal();
    expect(journal.deniedCount({ op: "op-aaaaaaaaaaa1", codes: new Set(["sealed-release-sink"]) })).toBe(DENIED_LINES_PER_OP);
    expect(journal.deniedCount({ op: "op-aaaaaaaaaaa1", codes: new Set([suppressedCode("sealed-release-sink")]) })).toBe(1);
    expect(journal.has(cheap[DENIED_LINES_PER_OP]?.release_id ?? "")).toBe(true);
    expect(cheap.slice(DENIED_LINES_PER_OP + 1).filter((t) => journal.has(t.release_id))).toHaveLength(0);
    const requester = task(op, { requester: { grant: "service:4", asserted_by: "host" } });
    expect(await decide(r, requester)).toMatchObject({ code: "sealed-release-requester" });
    expect(journal.has(requester.release_id)).toBe(true);
    addStop(r.state.dir, { reason: "invented", by: "person", now: CLOCK });
    const stopped = task(op);
    expect(await decide(r, stopped)).toMatchObject({ reason: "stopped", code: "sealed-holder-stop" });
    expect(journal.has(stopped.release_id)).toBe(true);
    await r.close();
  });

  it("an endpoint the operation names and release.endpoints does not is a host-caused denial before the line, spending nothing (4i-4c)", async () => {
    const r = await rig();
    const op = operationOf(r.b, { sinks: ["endpoint:tax-office", "endpoint:side-office"] });
    const unlisted = Array.from({ length: DENIED_LINES_PER_OP + 3 }, () => task(op, { sink: "endpoint:side-office" }));
    for (const t of unlisted) expect(await decide(r, t)).toMatchObject({ verdict: "denied", reason: "operation", code: "sealed-release-endpoint-unlisted" });
    const journal = r.state.journal();
    expect(journal.releaseCount({ op: "op-aaaaaaaaaaa1" })).toBe(0);
    expect(journal.deniedCount({ op: "op-aaaaaaaaaaa1", codes: new Set(["sealed-release-endpoint-unlisted"]) })).toBe(DENIED_LINES_PER_OP);
    expect(journal.deniedCount({ op: "op-aaaaaaaaaaa1", codes: new Set([suppressedCode("sealed-release-endpoint-unlisted")]) })).toBe(1);
    expect(await decide(r, task(op))).toMatchObject({ verdict: "pass" });
    await r.close();
  });

  it(`a stop has the bound of ${String(RESERVED_LINES_PER_OP)} per code and one summary line, and leaves the bound of another code untouched`, async () => {
    const r = await rig();
    const op = operationOf(r.b);
    addStop(r.state.dir, { reason: "invented", by: "person", now: CLOCK });
    const stopped = Array.from({ length: RESERVED_LINES_PER_OP + 3 }, () => task(op));
    for (const t of stopped) expect(await decide(r, t)).toMatchObject({ reason: "stopped", code: "sealed-holder-stop" });
    const journal = r.state.journal();
    expect(journal.deniedCount({ op: "op-aaaaaaaaaaa1", codes: new Set(["sealed-holder-stop"]) })).toBe(RESERVED_LINES_PER_OP);
    expect(journal.deniedCount({ op: "op-aaaaaaaaaaa1", codes: new Set([suppressedCode("sealed-holder-stop")]) })).toBe(1);
    expect(stopped.slice(RESERVED_LINES_PER_OP + 1).filter((t) => journal.has(t.release_id))).toHaveLength(0);
    const wrongSink = task(op, { sink: "endpoint:other-office" });
    expect(await decide(r, wrongSink)).toMatchObject({ code: "sealed-release-sink" });
    expect(journal.deniedCount({ op: "op-aaaaaaaaaaa1", codes: new Set(["sealed-release-sink"]) })).toBe(1);
    await r.close();
  });

  it("a denial kept in memory answers the same release id again without a new check", async () => {
    let operations = 0;
    const r = await rig({ verifyOperation: (...args) => ((operations += 1), verifyOperation(...args)) });
    const unsigned = task(operationOf(r.b, {}, r.b.other.online));
    expect(await decide(r, unsigned)).toMatchObject({ reason: "operation", code: "sealed-operation-signer" });
    expect(await decide(r, { ...unsigned })).toMatchObject({ reason: "operation", code: "sealed-operation-signer" });
    expect(operations).toBe(1);
    expect(r.state.journal().has(unsigned.release_id)).toBe(false);
    await r.close();
  });

  it("a denial from the memory carries scope, op and ref of the request that was checked, whatever a request with its id names later (S1 of the 4i-6b security review)", async () => {
    const r = await rig();
    const unsigned = task(operationOf(r.b, {}, r.b.other.online));
    expect(await decide(r, unsigned)).toMatchObject({ code: "sealed-operation-signer" });
    const checked = { scope: unsigned.scope, op: unsigned.op, ref: unsigned.ref };
    expect(await decide(r, { ...unsigned, op: "op-bbbbbbbbbbb2", ref: "groundnote:sealed/acme/s0002@1" })).toMatchObject({ code: "sealed-operation-signer", checked });
    await r.close();
  });
});

describe("replay, counts and caps from the journal (B1, B2, proposal §5.7)", () => {
  it("a journaled release id is replay; a denial after the operation verified is journaled, one before it is not", async () => {
    const r = await rig();
    const op = operationOf(r.b);
    const first = task(op);
    expect(await decide(r, first)).toMatchObject({ verdict: "pass" });
    expect(await decide(r, { ...first })).toMatchObject({ reason: "replay", code: "sealed-release-replay" });
    const wrongSink = task(op, { sink: "endpoint:other-office" });
    await decide(r, wrongSink);
    expect(r.state.journal().has(wrongSink.release_id)).toBe(true);
    expect(await decide(r, { ...wrongSink })).toMatchObject({ reason: "replay" });
    const unsigned = task(operationOf(r.b, {}, r.b.other.online));
    await decide(r, unsigned);
    expect(r.state.journal().has(unsigned.release_id)).toBe(false);
    await r.close();
  });

  it("j1 of 16.19: every journaled denied line has its outcome recorded in the decision's turn, a denial without a line has none", async () => {
    const r = await rig();
    const recorded: Decided[] = [];
    const record: RecordOutcome = (decided) => {
      recorded.push(decided);
      return Promise.resolve();
    };
    const op = operationOf(r.b);
    const wrongSink = task(op, { sink: "endpoint:other-office" });
    expect(await decide(r, wrongSink, record)).toMatchObject({ verdict: "denied", code: "sealed-release-sink" });
    const unsigned = task(operationOf(r.b, {}, r.b.other.online));
    expect(await decide(r, unsigned, record)).toMatchObject({ verdict: "denied", code: "sealed-operation-signer" });
    expect(r.state.journal().has(wrongSink.release_id)).toBe(true);
    expect(r.state.journal().has(unsigned.release_id)).toBe(false);
    const journaled = recorded.filter((decided) => decided.journaled).map((decided) => decided.task.release_id);
    expect(journaled).toEqual([wrongSink.release_id]);
    expect(recorded.find((decided) => decided.task.release_id === wrongSink.release_id)?.verdict).toMatchObject({ verdict: "denied", code: "sealed-release-sink" });
    await r.close();
  });

  it("j1 of 16.19: a turn of the queue for work that is no release waits for the decision in flight and journals nothing", async () => {
    const r = await rig();
    const t = task(operationOf(r.b));
    const order: string[] = [];
    const deciding = r.decisions.decide(t, async (passed) => {
      await Promise.resolve();
      order.push("decision");
      return passed;
    }, noOutcome);
    const turned = r.decisions.turn(() => {
      order.push("turn");
      return Promise.resolve(r.state.journal().head());
    });
    await deciding;
    const head = await turned;
    expect(order).toEqual(["decision", "turn"]);
    expect(head).toEqual(r.state.journal().head());
    expect(r.state.journal().has(t.release_id)).toBe(false);
    await r.close();
  });

  it("N requests at once for one operation with max_releases 2: exactly 2 pass the decision, whose stand-in for 4i-3 journals them; one release id twice at once passes once", async () => {
    const r = await rig();
    const op = operationOf(r.b);
    const results = await Promise.all(Array.from({ length: 6 }, () => decide(r, task(op))));
    expect(results.filter((result) => result.verdict === "pass")).toHaveLength(2);
    expect(results.filter((result) => result.code === "sealed-release-max")).toHaveLength(4);
    const other = await rig();
    const twice = task(operationOf(other.b));
    const both = await Promise.all([decide(other, twice), decide(other, { ...twice })]);
    expect(both.map((result) => result.verdict).sort()).toEqual(["denied", "pass"]);
    expect(both.find((result) => result.verdict === "denied")).toMatchObject({ reason: "replay" });
    await r.close();
    await other.close();
  });

  it("caps per entry and per scope in 24 hours at the boundary; a release older than 24 hours no longer counts", async () => {
    const r = await rig({ caps: { entry: 2, scope: 3 } });
    const line = (id: string, sid: string, at: string): Parameters<OpenedState["appendJournal"]>[0] => ({ kind: "release", release_id: id, op: "op-bbbbbbbbbbb1", scope: "acme", sid, n: 1, sink: "endpoint:tax-office", requester: "service:3", blob_sha256: "c".repeat(64), at });
    await r.state.appendJournal(line(releaseId(), "s0001", new Date(CLOCK.getTime() - DAY).toISOString()));
    await r.state.appendJournal(line(releaseId(), "s0001", new Date(CLOCK.getTime() - DAY - 1).toISOString()));
    const op = operationOf(r.b, { max_releases: 50 });
    // The line exactly 24 hours back counts, the one a millisecond older does not: one of two is spent.
    expect(await decide(r, task(op))).toMatchObject({ verdict: "pass" });
    expect(await decide(r, task(op))).toMatchObject({ reason: "cap", code: "sealed-release-cap-entry" });
    await r.close();
    const s = await rig({ caps: { entry: 3, scope: 2 } });
    await s.state.appendJournal(line(releaseId(), "s0002", CLOCK.toISOString()));
    const opS = operationOf(s.b, { max_releases: 50 });
    expect(await decide(s, task(opS))).toMatchObject({ verdict: "pass" });
    expect(await decide(s, task(opS))).toMatchObject({ reason: "cap", code: "sealed-release-cap-scope" });
    await s.close();
  });
});

describe("stop, fresh state, lists and the integrity gate (T1, U2, V1, 16.16)", () => {
  it("a stop set by a second process while the state is held refuses the next request with stopped (T1)", async () => {
    const r = await rig();
    const op = operationOf(r.b, { max_releases: 50 });
    expect(await decide(r, task(op))).toMatchObject({ verdict: "pass" });
    addStop(r.state.dir, { reason: "invented", by: "person", now: CLOCK });
    expect(await decide(r, task(op))).toMatchObject({ reason: "stopped", code: "sealed-holder-stop" });
    await r.close();
  });

  it("nothing while fresh is true; an operation created before the state plus 5 minutes is refused (U2, V3)", async () => {
    const r = await rig();
    await r.state.setState({ ...r.state.current(), fresh: true });
    expect(await decide(r, task(operationOf(r.b)))).toMatchObject({ reason: "stopped", code: "sealed-holder-fresh" });
    await r.state.setState({ ...r.state.current(), fresh: false });
    const early = operationOf(r.b, { created_at: new Date(NOW.getTime() + 5 * 60_000 - 1).toISOString() });
    expect(await decide(r, task(early))).toMatchObject({ reason: "operation", code: "sealed-operation-before-state" });
    const atBound = operationOf(r.b, { created_at: new Date(NOW.getTime() + 5 * 60_000).toISOString() });
    expect(await decide(r, task(atBound))).toMatchObject({ verdict: "pass" });
    await r.close();
  });

  it("a scope without its list for the current state_id releases nothing, a scope with its list releases (V1)", async () => {
    const b = await bench();
    const holderState = openState(stateInput(b));
    const listedFor = (state: OpenedState, held: HeldRevocations) => async (scope: string): Promise<boolean> =>
      (await unlistedScopes({ state, held, keygen: KEYGEN, instance: "inst-a", holder: b.holder }, [scope])).length === 0;
    await storeList(holderState, holderState.current().state_id, "acme", revocationList(b.keys.online, { holder: b.holder, state_id: holderState.current().state_id, revoke_sha256: [] }));
    await holderState.writer.run(() => undefined);
    holderState.release();
    const r = await rig({}, b);
    r.deps.listed = listedFor(r.state, r.held);
    expect(await decide(r, task(operationOf(b)))).toMatchObject({ verdict: "pass" });
    const betaOp = operationOf(b, { scope: "beta", refs: [{ ref: "groundnote:sealed/beta/s0001@1", kind: "tax-id", subject: { type: "entity", ref: "entity/beta-e0001" }, subject_label: "Erika Beispiel" }] }, b.other.online);
    expect(await decide(r, task(betaOp, { scope: "beta", ref: "groundnote:sealed/beta/s0001@1", asked: "groundnote:sealed/beta/s0001@1" }))).toMatchObject({ reason: "stopped", code: "sealed-holder-fresh-unlisted" });
    await r.close();
  });

  it("the integrity gate: refused, busy and off are pre-check, whatever else passes", async () => {
    const refused = await rig({ gate: () => Promise.resolve("refused") });
    expect(await decide(refused, task(operationOf(refused.b)))).toMatchObject({ reason: "pre-check", code: "sealed-integrity-gate" });
    await refused.close();
    // A gate whose request met 503 keyholder-busy refuses as any other refusal (#417, D462).
    const busy = await rig({ gate: () => Promise.resolve("busy") });
    expect(await decide(busy, task(operationOf(busy.b)))).toMatchObject({ reason: "pre-check", code: "sealed-integrity-gate" });
    await busy.close();
    const off = await rig({ gate: () => Promise.resolve("off") });
    expect(await decide(off, task(operationOf(off.b)))).toMatchObject({ reason: "pre-check", code: "sealed-integrity-gate-off" });
    await off.close();
  });

  it("an unreadable stop.d/ counts as a stop (fail-closed)", async () => {
    const r = await rig();
    addStop(r.state.dir, { reason: "invented", by: "person", now: CLOCK });
    chmodSync(join(r.state.dir, "stop.d"), 0o000);
    try {
      expect(await decide(r, task(operationOf(r.b)))).toMatchObject({ reason: "stopped", code: "sealed-holder-stop" });
    } finally {
      chmodSync(join(r.state.dir, "stop.d"), 0o700);
    }
    rmSync(join(r.state.dir, "stop.d"), { recursive: true });
    expect(await decide(r, task(operationOf(r.b)))).toMatchObject({ verdict: "pass" });
    await r.close();
  });
});

describe("revocations (P14, B2)", () => {
  const revoke = (b: Bench, action: string, at: string, signer = b.keys.online): SignedLine & { received_at: string } => ({ ...revocation(signer, { action, target: "s0001", at }), received_at: AT });

  it("lock, unlock and delete in the request from invented signers: a valid lock binds, a later unlock opens, delete holds, a foreign signer's lock is left out", async () => {
    const r = await rig({ caps: { entry: 10, scope: 100 } });
    const op = operationOf(r.b, { max_releases: 50 });
    const lock = revoke(r.b, "lock", "2026-11-17T09:58:00.000Z");
    expect(await decide(r, task(op, { revocations: [lock] }))).toMatchObject({ reason: "operation", code: "sealed-release-locked" });
    const unlock = revoke(r.b, "unlock", "2026-11-17T09:59:00.000Z");
    expect(await decide(r, task(op, { revocations: [lock, unlock] }))).toMatchObject({ verdict: "pass" });
    const del = revoke(r.b, "delete", "2026-11-17T09:57:00.000Z");
    expect(await decide(r, task(op, { revocations: [lock, unlock, del] }))).toMatchObject({ reason: "operation", code: "sealed-release-deleted" });
    const foreign = revoke(r.b, "lock", "2026-11-17T09:59:30.000Z", r.b.other.online);
    expect(await decide(r, task(op, { revocations: [foreign] }))).toMatchObject({ verdict: "pass" });
    const revokeOp = { ...revocation(r.b.keys.online, { action: "revoke-op", target: "op-aaaaaaaaaaa1" }), received_at: AT };
    expect(await decide(r, task(op, { revocations: [revokeOp] }))).toMatchObject({ reason: "operation", code: "sealed-release-revoked" });
    await r.close();
  });

  it("the request's revocations are checked only after the operation verified: a host without one starts no process", async () => {
    let spawned = 0;
    const r = await rig({ verifyRevocation: (...args) => ((spawned += 1), verifyBySshKeygen(...args)) });
    const others = Array.from({ length: 3 }, () => ({ ...revocation(r.b.keys.online), received_at: AT }));
    expect(await decide(r, task(operationOf(r.b, {}, r.b.other.online), { revocations: others }))).toMatchObject({ reason: "operation", code: "sealed-operation-signer" });
    expect(spawned).toBe(0);
    expect(await decide(r, task(operationOf(r.b), { revocations: others }))).toMatchObject({ verdict: "pass" });
    expect(spawned).toBe(3);
    await r.close();
  });

  it(`more than ${String(REQUEST_VERIFY_LIMIT)} revocations left to check deny before any process and the operation's signature, unjournaled; exactly that many are checked`, async () => {
    let spawned = 0;
    let operations = 0;
    const r = await rig({
      verifyRevocation: (...args) => ((spawned += 1), verifyBySshKeygen(...args)),
      verifyOperation: (...args) => ((operations += 1), verifyOperation(...args)),
    });
    const many = Array.from({ length: REQUEST_VERIFY_LIMIT + 1 }, () => ({ ...revocation(r.b.keys.online), received_at: AT }));
    const bounded = task(operationOf(r.b), { revocations: many });
    expect(await decide(r, bounded)).toMatchObject({ reason: "operation", code: "sealed-release-revocations-bound" });
    expect(spawned).toBe(0);
    expect(operations).toBe(0);
    expect(r.state.journal().has(bounded.release_id)).toBe(false);
    expect(await decide(r, task(operationOf(r.b), { revocations: many.slice(1) }))).toMatchObject({ verdict: "pass" });
    expect(spawned).toBe(REQUEST_VERIFY_LIMIT);
    await r.close();
  });

  it("a held lock denies before the operation is checked and journals nothing (R1)", async () => {
    let verified = 0;
    const r = await rig({ verifyOperation: (...args) => ((verified += 1), verifyOperation(...args)) });
    await r.held.hold(revocation(r.b.keys.online, { action: "lock", target: "s0001", at: "2026-11-17T09:58:00.000Z" }));
    const t = task(operationOf(r.b));
    expect(await decide(r, t)).toMatchObject({ reason: "operation", code: "sealed-release-locked" });
    expect(verified).toBe(0);
    expect(r.state.journal().has(t.release_id)).toBe(false);
    await r.close();
  });

  it("a held lock and a later valid unlock in the request stay locked: the held revocations decide first (R6, fail-closed)", async () => {
    const r = await rig();
    await r.held.hold(revocation(r.b.keys.online, { action: "lock", target: "s0001", at: "2026-11-17T09:58:00.000Z" }));
    const unlock = revoke(r.b, "unlock", "2026-11-17T09:59:00.000Z");
    expect(await decide(r, task(operationOf(r.b), { revocations: [unlock] }))).toMatchObject({ reason: "operation", code: "sealed-release-locked" });
    await r.close();
  });

  it("a held revocation the request carries again starts no process; a revoke-op of beta signed by beta does not bind the acme operation (R3)", async () => {
    let spawned = 0;
    const r = await rig({ verifyRevocation: (...args) => ((spawned += 1), verifyBySshKeygen(...args)) });
    const other = revocation(r.b.keys.online);
    await r.held.hold(other);
    expect(await decide(r, task(operationOf(r.b), { revocations: [{ ...other, received_at: AT }] }))).toMatchObject({ verdict: "pass" });
    expect(spawned).toBe(0);
    const fromBeta = { ...revocation(r.b.other.online, { scope: "beta", action: "revoke-op", target: "op-aaaaaaaaaaa1" }), received_at: AT };
    expect(await decide(r, task(operationOf(r.b), { revocations: [fromBeta] }))).toMatchObject({ verdict: "pass" });
    expect(spawned).toBe(0);
    await r.close();
  });

  it("ssh-keygen ended by a signal from elsewhere gives no verdict: the request is denied, the revocation never left out", async () => {
    const dir = tempDir("holder-release-signal-");
    const keygen = join(dir, "ssh-keygen");
    writeFileSync(keygen, "#!/bin/sh\nkill -TERM $$\n", { mode: 0o700 });
    const r = await rig({ verifyRevocation: (ctx, ...rest) => verifyBySshKeygen({ ...ctx, keygen }, ...rest) });
    const lock = revoke(r.b, "lock", "2026-11-17T09:58:00.000Z");
    expect(await decide(r, task(operationOf(r.b), { revocations: [lock] }))).toMatchObject({ reason: "operation", code: "sealed-release-revocation-unverified" });
    await r.close();
  });

  it("a revocation whose check runs out of time fails closed", async () => {
    const r = await rig({ verifyRevocation: () => Promise.resolve("timeout") });
    const lock = revoke(r.b, "lock", "2026-11-17T09:58:00.000Z");
    expect(await decide(r, task(operationOf(r.b), { revocations: [lock] }))).toMatchObject({ reason: "operation", code: "sealed-release-revocation-unverified" });
    await r.close();
  });

  it("after a restart a held revocation and a stop still bind, though the host now withholds them (B2)", async () => {
    const b = await bench();
    const first = await rig({}, b);
    await first.held.hold(revocation(b.keys.online, { action: "lock", target: "s0001", at: "2026-11-17T09:58:00.000Z" }));
    await first.close();
    const again = await rig({}, b);
    expect(await decide(again, task(operationOf(b)))).toMatchObject({ reason: "operation", code: "sealed-release-locked" });
    await again.close();
    const c = await bench();
    const before = await rig({}, c);
    addStop(before.state.dir, { reason: "invented", by: "person", now: CLOCK });
    await before.close();
    const after = await rig({}, c);
    expect(await decide(after, task(operationOf(c)))).toMatchObject({ reason: "stopped", code: "sealed-holder-stop" });
    await after.close();
  });
});

/** A bench whose pinned strict epoch floors `tax-id` to strict, so every standard request of it meets the kind floor. */
async function floorBench(): Promise<Bench> {
  const keys = await chainKeys();
  const holder = keys.alwaysOn.kind === "always-on" ? keys.alwaysOn.holder : "";
  const dir = join(tempDir("holder-release-"), "state");
  const state = openState(stateInput({ dir, holder }));
  await applyChains({ ctx: { keygen: KEYGEN, instance: "inst-a" }, holder, state, answer: { scopes: [{ scope: "acme", epochs: [epochOf(strictSet(keys, 1, { "tax-id": "strict" }), keys.online)] }] }, firstUse: { scope: "acme", compare: () => undefined } });
  await state.writer.run(() => undefined);
  state.release();
  return { keys, other: keys, holder, signing: keys.online, dir };
}

describe("the kind floor (R1)", () => {
  it("a standard blob of a kind the pinned strict epoch floors is refused with the alarm, and nothing after the floor runs", async () => {
    const b = await floorBench();
    const r = await rig({}, b);
    let after = 0;
    const t = task(operationOf(b));
    const result = await r.decisions.decide(t, () => Promise.resolve((after += 1)), noOutcome);
    expect(result).toMatchObject({ verdict: "denied", reason: "blob-mismatch", code: "sealed-blob-floor", alarm: "sealed-blob-floor" });
    expect(after).toBe(0);
    expect(r.state.journal().has(t.release_id)).toBe(true);
    await r.close();
  });

  it("cap denials past their bound of one operation do not stop the floor's alarm denial of it from being journaled", async () => {
    const r = await rig({ caps: { entry: 3, scope: 20 } }, await floorBench());
    const op = operationOf(r.b);
    await spendEntryCap(r);
    const capped = Array.from({ length: HOLDER_DENIED_LINES_PER_OP + 3 }, () => task(op));
    for (const t of capped) expect(await decide(r, t)).toMatchObject({ reason: "cap", code: "sealed-release-cap-entry" });
    const journal = r.state.journal();
    expect(journal.deniedCount({ op: "op-aaaaaaaaaaa1", codes: new Set(["sealed-release-cap-entry"]) })).toBe(HOLDER_DENIED_LINES_PER_OP);
    expect(journal.deniedCount({ op: "op-aaaaaaaaaaa1", codes: new Set([suppressedCode("sealed-release-cap-entry")]) })).toBe(1);
    r.deps.caps.entry = 10;
    const floored = task(op);
    expect(await decide(r, floored)).toMatchObject({ code: "sealed-blob-floor", alarm: "sealed-blob-floor" });
    expect(journal.has(floored.release_id)).toBe(true);
    await r.close();
  });

  it(`50 equal alarm denials of one operation journal ${String(RESERVED_LINES_PER_OP)} lines and one summary line, and each still answers with its alarm`, async () => {
    const r = await rig({}, await floorBench());
    const op = operationOf(r.b);
    const floored = Array.from({ length: 50 }, () => task(op));
    const results = [];
    for (const t of floored) results.push(await decide(r, t));
    expect(results.filter((result) => result.alarm === "sealed-blob-floor")).toHaveLength(50);
    const journal = r.state.journal();
    expect(journal.deniedCount({ op: "op-aaaaaaaaaaa1", codes: new Set(["sealed-blob-floor"]) })).toBe(RESERVED_LINES_PER_OP);
    expect(journal.deniedCount({ op: "op-aaaaaaaaaaa1", codes: new Set([suppressedCode("sealed-blob-floor")]) })).toBe(1);
    expect(journal.deniedCount({ op: "op-aaaaaaaaaaa1" })).toBe(RESERVED_LINES_PER_OP + 1);
    await r.close();
  });

  it(`the cap pot of one operation stops at ${String(POT_LINES_PER_OP)} lines with one pot summary line, and a host-caused and an alarm denial after it are still journaled`, async () => {
    const r = await rig({ caps: { entry: 3, scope: 20 } }, await floorBench());
    const op = operationOf(r.b);
    await spendEntryCap(r);
    for (let i = 0; i < HOLDER_DENIED_LINES_PER_OP + 1; i += 1) expect(await decide(r, task(op))).toMatchObject({ code: "sealed-release-cap-entry" });
    r.deps.caps.entry = 10;
    await releaseLines(r, "s0002", 17);
    for (let i = 0; i < HOLDER_DENIED_LINES_PER_OP + 3; i += 1) expect(await decide(r, task(op))).toMatchObject({ code: "sealed-release-cap-scope" });
    const journal = r.state.journal();
    const capLines = journal.deniedCount({ op: "op-aaaaaaaaaaa1", codes: new Set(["sealed-release-cap-entry", suppressedCode("sealed-release-cap-entry"), "sealed-release-cap-scope", suppressedCode("sealed-release-cap-scope")]) });
    expect(capLines).toBe(POT_LINES_PER_OP);
    expect(journal.deniedCount({ op: "op-aaaaaaaaaaa1", codes: new Set([HOLDER_POT_SUPPRESSED]) })).toBe(1);
    const wrongSink = task(op, { sink: "endpoint:other-office" });
    expect(await decide(r, wrongSink)).toMatchObject({ code: "sealed-release-sink" });
    expect(journal.deniedCount({ op: "op-aaaaaaaaaaa1", codes: new Set(["sealed-release-sink"]) })).toBe(1);
    expect(journal.deniedCount({ op: "op-aaaaaaaaaaa1", codes: new Set([HOST_POT_SUPPRESSED]) })).toBe(0);
    r.deps.caps.scope = 100;
    const floored = task(op);
    expect(await decide(r, floored)).toMatchObject({ code: "sealed-blob-floor", alarm: "sealed-blob-floor" });
    expect(journal.has(floored.release_id)).toBe(true);
    await r.close();
  });
});

describe("the host pot (decision a of the orchestrator, 2026-11-18)", () => {
  it("the nine host-caused codes fill the host pot: one pot summary line and never a second, and a stop after it is still journaled", async () => {
    const r = await rig({ verifyRevocation: () => Promise.resolve("timeout") });
    const op = operationOf(r.b, { sinks: ["endpoint:tax-office", "restore", "display"] });
    const tooLong = operationOf(r.b, { not_after: new Date(CLOCK.getTime() + 8 * DAY).toISOString() });
    const early = operationOf(r.b, { created_at: new Date(NOW.getTime() + 5 * 60_000 - 1).toISOString() });
    const expired = operationOf(r.b, { not_after: new Date(CLOCK.getTime() - 60_000).toISOString() });
    const kinds: [() => ReleaseTask, string][] = [
      [() => task(op, { sink: "endpoint:other-office" }), "sealed-release-sink"],
      [() => task(op, { requester: { grant: "service:4", asserted_by: "host" } }), "sealed-release-requester"],
      [() => task(op, { n: 2 }), "sealed-release-ref"],
      [() => task(tooLong), "sealed-operation-lifetime"],
      [() => task(early), "sealed-operation-before-state"],
      [() => task(op, { sink: "restore" }), "sealed-release-restore"],
      [() => task(op, { sink: "display" }), "sealed-release-display"],
    ];
    for (const [make, code] of kinds) for (let i = 0; i < DENIED_LINES_PER_OP + 1; i += 1) expect(await decide(r, make())).toMatchObject({ code });
    const journal = r.state.journal();
    expect(journal.deniedCount({ op: "op-aaaaaaaaaaa1" })).toBe(7 * 9);
    const unverified = task(op, { revocations: [{ ...revocation(r.b.keys.online), received_at: AT }] });
    expect(await decide(r, unverified)).toMatchObject({ code: "sealed-release-revocation-unverified" });
    expect(journal.has(unverified.release_id)).toBe(true);
    const late = Array.from({ length: 4 }, () => task(expired));
    for (const t of late) expect(await decide(r, t)).toMatchObject({ code: "sealed-operation-expired" });
    expect(journal.deniedCount({ op: "op-aaaaaaaaaaa1", codes: new Set(["sealed-operation-expired"]) })).toBe(0);
    expect(journal.deniedCount({ op: "op-aaaaaaaaaaa1", codes: new Set([HOST_POT_SUPPRESSED]) })).toBe(1);
    expect(journal.has(late[0]?.release_id ?? "")).toBe(true);
    expect(late.slice(1).filter((t) => journal.has(t.release_id))).toHaveLength(0);
    addStop(r.state.dir, { reason: "invented", by: "person", now: CLOCK });
    const stopped = task(op);
    expect(await decide(r, stopped)).toMatchObject({ code: "sealed-holder-stop" });
    expect(journal.deniedCount({ op: "op-aaaaaaaaaaa1", codes: new Set(["sealed-holder-stop"]) })).toBe(1);
    expect(journal.deniedCount({ op: "op-aaaaaaaaaaa1", codes: new Set([HOLDER_POT_SUPPRESSED]) })).toBe(0);
    await r.close();
  });
});

/** A `denied` line of `op` with `code` at `at`, written as an earlier decision would have. */
async function journalDenied(r: Rig, op: string, code: string, at: Date): Promise<void> {
  await r.state.appendJournal({ kind: "denied", release_id: releaseId(), op, scope: "acme", sid: "s0001", n: 1, sink: "endpoint:tax-office", requester: "service:3", blob_sha256: "b".repeat(64), at: at.toISOString(), reason: "operation", code });
}

describe("what the bounds count (R10 of the review of the fix round)", () => {
  it("lines of another operation and lines older than 24 hours do not count toward a code's bound", async () => {
    const r = await rig();
    const op = operationOf(r.b);
    for (let i = 0; i < DENIED_LINES_PER_OP; i += 1) await journalDenied(r, "op-aaaaaaaaaaa1", "sealed-release-sink", new Date(CLOCK.getTime() - DAY - 1));
    for (let i = 0; i < DENIED_LINES_PER_OP; i += 1) await journalDenied(r, "op-aaaaaaaaaaa2", "sealed-release-sink", CLOCK);
    const fresh = Array.from({ length: DENIED_LINES_PER_OP }, () => task(op, { sink: "endpoint:other-office" }));
    for (const t of fresh) expect(await decide(r, t)).toMatchObject({ code: "sealed-release-sink" });
    const since = new Date(CLOCK.getTime() - DAY);
    const journal = r.state.journal();
    expect(journal.deniedCount({ op: "op-aaaaaaaaaaa1", since, codes: new Set(["sealed-release-sink"]) })).toBe(DENIED_LINES_PER_OP);
    expect(journal.deniedCount({ op: "op-aaaaaaaaaaa1", codes: new Set([suppressedCode("sealed-release-sink")]) })).toBe(0);
    await r.close();
  });

  it("lines of the reserved codes, their summary lines and a pot summary line take no room in the cap pot", async () => {
    const r = await rig();
    await spendEntryCap(r);
    for (let i = 0; i < POT_LINES_PER_OP - 1; i += 1) await journalDenied(r, "op-aaaaaaaaaaa1", i % 2 === 0 ? "sealed-release-max" : "sealed-release-cap-scope", CLOCK);
    for (const code of RESERVED_CODES) {
      for (let i = 0; i < RESERVED_LINES_PER_OP; i += 1) await journalDenied(r, "op-aaaaaaaaaaa1", code, CLOCK);
      await journalDenied(r, "op-aaaaaaaaaaa1", suppressedCode(code), CLOCK);
    }
    await journalDenied(r, "op-aaaaaaaaaaa1", HOST_POT_SUPPRESSED, CLOCK);
    expect(await decide(r, task(operationOf(r.b)))).toMatchObject({ code: "sealed-release-cap-entry" });
    const journal = r.state.journal();
    expect(journal.deniedCount({ op: "op-aaaaaaaaaaa1", codes: new Set(["sealed-release-cap-entry"]) })).toBe(1);
    expect(journal.deniedCount({ op: "op-aaaaaaaaaaa1", codes: new Set([HOLDER_POT_SUPPRESSED]) })).toBe(0);
    await r.close();
  });

  it("the bounds as decided: 8, 32, 10, 64, the sixteen reserved codes and at most 306 lines per operation and day (R12, 4i-3)", () => {
    expect([DENIED_LINES_PER_OP, HOLDER_DENIED_LINES_PER_OP, RESERVED_LINES_PER_OP, POT_LINES_PER_OP]).toEqual([8, 32, 10, 64]);
    expect([...RESERVED_CODES].sort()).toEqual([
      "sealed-blob-floor",
      "sealed-blob-mismatch",
      "sealed-blob-structure",
      "sealed-dates-mismatch",
      "sealed-dates-pin-behind",
      "sealed-holder-fresh",
      "sealed-holder-fresh-unlisted",
      "sealed-holder-stop",
      "sealed-integrity-gate",
      "sealed-integrity-gate-off",
      "sealed-release-confirm-older",
      "sealed-release-deleted",
      "sealed-release-hash-pin",
      "sealed-release-locked",
      "sealed-release-revoked",
      "sealed-release-rollback",
    ]);
    expect(2 * (POT_LINES_PER_OP + 1) + (RESERVED_LINES_PER_OP + 1) * RESERVED_CODES.size).toBe(306);
    expect([DENIAL_MEMORY, VERIFIED_OPERATIONS, VERIFIED_CONFIRMATIONS]).toEqual([1024, 64, 64]);
  });

  it("an alarm of a denial before the journal line is a reserved code by its type (R22/S1): the compiler refuses another", () => {
    // @ts-expect-error a host-caused code is no reserved code
    const hostCaused: ReservedCode = "sealed-release-sink";
    // @ts-expect-error a cap code is no reserved code
    const cap: ReservedCode = "sealed-release-cap-entry";
    const reserved: ReservedCode = "sealed-blob-floor";
    expect(RESERVED_CODES.has(reserved) && !RESERVED_CODES.has(hostCaused) && !RESERVED_CODES.has(cap)).toBe(true);
  });
});

describe("caps the host steers through released releases (decision a of the orchestrator, 2026-11-18)", () => {
  it("33 cap-entry and 31 cap-scope lines fill the cap pot, and a stop after them stands with its own code", async () => {
    const r = await rig();
    for (let i = 0; i < HOLDER_DENIED_LINES_PER_OP; i += 1) await journalDenied(r, "op-aaaaaaaaaaa1", "sealed-release-cap-entry", CLOCK);
    await journalDenied(r, "op-aaaaaaaaaaa1", suppressedCode("sealed-release-cap-entry"), CLOCK);
    for (let i = 0; i < POT_LINES_PER_OP - HOLDER_DENIED_LINES_PER_OP - 1; i += 1) await journalDenied(r, "op-aaaaaaaaaaa1", "sealed-release-cap-scope", CLOCK);
    addStop(r.state.dir, { reason: "invented", by: "person", now: CLOCK });
    expect(await decide(r, task(operationOf(r.b)))).toMatchObject({ code: "sealed-holder-stop" });
    const journal = r.state.journal();
    expect(journal.deniedCount({ op: "op-aaaaaaaaaaa1", codes: new Set(["sealed-holder-stop"]) })).toBe(1);
    expect(journal.deniedCount({ op: "op-aaaaaaaaaaa1", codes: new Set([HOLDER_POT_SUPPRESSED]) })).toBe(0);
    await r.close();
  });
});

describe("the memories of a process (R11 of the review of the fix round)", () => {
  it(`the denial memory keeps ${String(DENIAL_MEMORY)} release ids and lets the least recently used go`, async () => {
    let operations = 0;
    const r = await rig({ verifyOperation: () => ((operations += 1), Promise.resolve({ ok: false, code: "sealed-operation-signer" })) });
    const op = operationOf(r.b);
    const tasks = Array.from({ length: DENIAL_MEMORY + 1 }, () => task(op));
    for (const t of tasks) await decide(r, t);
    expect(operations).toBe(DENIAL_MEMORY + 1);
    await decide(r, { ...tasks[1] } as ReleaseTask);
    await decide(r, { ...tasks[DENIAL_MEMORY] } as ReleaseTask);
    expect(operations).toBe(DENIAL_MEMORY + 1);
    await decide(r, { ...tasks[0] } as ReleaseTask);
    expect(operations).toBe(DENIAL_MEMORY + 2);
    await r.close();
  });

  it("a release id read from the denial memory outlasts the next eviction; the least recently used goes instead (R19)", async () => {
    let operations = 0;
    const r = await rig({ verifyOperation: () => ((operations += 1), Promise.resolve({ ok: false, code: "sealed-operation-signer" })) });
    const op = operationOf(r.b);
    const tasks = Array.from({ length: DENIAL_MEMORY + 1 }, () => task(op));
    for (const t of tasks.slice(0, DENIAL_MEMORY)) await decide(r, t);
    await decide(r, { ...tasks[0] } as ReleaseTask);
    expect(operations).toBe(DENIAL_MEMORY);
    await decide(r, { ...tasks[DENIAL_MEMORY] } as ReleaseTask);
    await decide(r, { ...tasks[0] } as ReleaseTask);
    expect(operations).toBe(DENIAL_MEMORY + 1);
    await decide(r, { ...tasks[1] } as ReleaseTask);
    expect(operations).toBe(DENIAL_MEMORY + 2);
    await r.close();
  });

  it(`the operation memory keeps ${String(VERIFIED_OPERATIONS)} operations and lets the least recently used go`, async () => {
    let operations = 0;
    const r = await rig({ verifyOperation: (...args) => ((operations += 1), verifyOperation(...args)) });
    const ops = Array.from({ length: VERIFIED_OPERATIONS + 1 }, (_, i) => operationOf(r.b, { purpose: { code: "tax-filing", note: `Erfundener Zweck ${String(i)}` } }));
    const tasks = ops.map((op) => task(op, { sink: "endpoint:other-office" }));
    for (const t of tasks) await decide(r, t);
    expect(operations).toBe(VERIFIED_OPERATIONS + 1);
    await decide(r, { ...tasks[1], release_id: releaseId() } as ReleaseTask);
    await decide(r, { ...tasks[VERIFIED_OPERATIONS], release_id: releaseId() } as ReleaseTask);
    expect(operations).toBe(VERIFIED_OPERATIONS + 1);
    await decide(r, { ...tasks[0], release_id: releaseId() } as ReleaseTask);
    expect(operations).toBe(VERIFIED_OPERATIONS + 2);
    await r.close();
  });

  it("a kept operation counts no more once a new strict epoch drops its signer", async () => {
    const r = await rig();
    const op = operationOf(r.b);
    expect(await decide(r, task(op))).toMatchObject({ verdict: "pass" });
    const newcomer = sshKey();
    const epoch2 = { ...strictSet(r.b.keys, 2), signers: [{ key: newcomer.publicKey, role: "online" as const }, { key: r.b.keys.recovery.publicKey, role: "recovery" as const }] };
    const report = await applyChains({ ctx: { keygen: KEYGEN, instance: "inst-a" }, holder: r.b.holder, state: r.state, answer: { scopes: [{ scope: "acme", epochs: [epochOf(strictSet(r.b.keys, 1), r.b.keys.online), epochOf(epoch2, r.b.keys.recovery)] }] } });
    expect(report.pinned).toHaveLength(1);
    expect(await decide(r, task(op))).toMatchObject({ verdict: "denied", reason: "operation", code: "sealed-operation-signer" });
    await r.close();
  });
});

/** Three `release` lines of another operation for `acme/s0001`, so the entry cap of 3 is spent for every operation. */
async function spendEntryCap(r: Rig): Promise<void> {
  await releaseLines(r, "s0001", 3);
}

/** `count` `release` lines of another operation for `acme/<sid>`, as earlier releases would have written them. */
async function releaseLines(r: Rig, sid: string, count: number): Promise<void> {
  for (let i = 0; i < count; i += 1) await r.state.appendJournal({ kind: "release", release_id: releaseId(), op: "op-aaaaaaaaaaa2", scope: "acme", sid, n: 1, sink: "endpoint:tax-office", requester: "service:3", blob_sha256: "b".repeat(64), at: CLOCK.toISOString() });
}
