import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { applyChains } from "../../src/holder/pins.js";
import { decideRelease, REQUEST_VERIFY_LIMIT, type DecisionDeps, type Passed } from "../../src/holder/release.js";
import { HeldRevocations, storeList, unlistedScopes, verifyBySshKeygen } from "../../src/holder/revocations.js";
import { openState, SerialWriter, type OpenedState, type SignedLine } from "../../src/holder/state.js";
import { addStop } from "../../src/holder/stop.js";
import type { ReleaseTask } from "../../src/sealed/channel.js";
import { verifyOperation } from "../../src/sealed/operation.js";
import { KEYGEN } from "../helpers/sealed-keys.js";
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
    ...over,
  };
}

interface Rig {
  b: Bench;
  state: OpenedState;
  held: HeldRevocations;
  deps: DecisionDeps;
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
    queue: new SerialWriter(),
    verifyRevocation: verifyBySshKeygen,
    listed: () => Promise.resolve(true),
    gate: () => Promise.resolve("ok"),
    now: () => CLOCK,
    ...over,
  };
  return {
    b,
    state,
    held,
    deps,
    close: async () => {
      await state.writer.run(() => undefined);
      state.release();
    },
  };
}

/** The steps of 4i-3 in a test: the `release` journal line, written in the same turn of the queue. */
function journalRelease(deps: DecisionDeps, t: ReleaseTask): (passed: Passed) => Promise<Passed> {
  return async (passed) => {
    await deps.state.appendJournal({ kind: "release", release_id: t.release_id, op: t.op, scope: t.scope, sid: "s0001", n: t.n, sink: t.sink, requester: t.requester.grant, blob_sha256: t.blob_sha256, at: CLOCK.toISOString() });
    return passed;
  };
}

async function decide(r: Rig, t: ReleaseTask): Promise<{ verdict: string; reason?: string; code?: string; alarm?: string | null }> {
  return decideRelease(r.deps, t, journalRelease(r.deps, t));
}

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

  it("the sink restore is always refused at the step tier, though the operation signs it", async () => {
    const r = await rig();
    expect(await decide(r, task(operationOf(r.b), { sink: "restore" }))).toMatchObject({ reason: "operation", code: "sealed-release-restore" });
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

  it("N requests at once for one operation with max_releases 2 give exactly 2; one release id twice at once gives one", async () => {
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

  it("the integrity gate: refused and off are pre-check, whatever else passes", async () => {
    const refused = await rig({ gate: () => Promise.resolve("refused") });
    expect(await decide(refused, task(operationOf(refused.b)))).toMatchObject({ reason: "pre-check", code: "sealed-integrity-gate" });
    await refused.close();
    const off = await rig({ gate: () => Promise.resolve("off") });
    expect(await decide(off, task(operationOf(off.b)))).toMatchObject({ reason: "pre-check", code: "sealed-integrity-gate-off" });
    await off.close();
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

  it(`more than ${String(REQUEST_VERIFY_LIMIT)} revocations left to check deny before any process; exactly that many are checked`, async () => {
    let spawned = 0;
    const r = await rig({ verifyRevocation: (...args) => ((spawned += 1), verifyBySshKeygen(...args)) });
    const many = Array.from({ length: REQUEST_VERIFY_LIMIT + 1 }, () => ({ ...revocation(r.b.keys.online), received_at: AT }));
    expect(await decide(r, task(operationOf(r.b), { revocations: many }))).toMatchObject({ reason: "operation", code: "sealed-release-revocations-bound" });
    expect(spawned).toBe(0);
    expect(await decide(r, task(operationOf(r.b), { revocations: many.slice(1) }))).toMatchObject({ verdict: "pass" });
    expect(spawned).toBe(REQUEST_VERIFY_LIMIT);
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

describe("the kind floor (R1)", () => {
  it("a standard blob of a kind the pinned strict epoch floors is refused with the alarm, and nothing after the floor runs", async () => {
    const keys = await chainKeys();
    const holder = keys.alwaysOn.kind === "always-on" ? keys.alwaysOn.holder : "";
    const dir = join(tempDir("holder-release-"), "state");
    const state = openState(stateInput({ dir, holder }));
    await applyChains({ ctx: { keygen: KEYGEN, instance: "inst-a" }, holder, state, answer: { scopes: [{ scope: "acme", epochs: [epochOf(strictSet(keys, 1, { "tax-id": "strict" }), keys.online)] }] }, firstUse: { scope: "acme", compare: () => undefined } });
    await state.writer.run(() => undefined);
    state.release();
    const b: Bench = { keys, other: keys, holder, signing: keys.online, dir };
    const r = await rig({}, b);
    let after = 0;
    const t = task(operationOf(b));
    const result = await decideRelease(r.deps, t, () => Promise.resolve((after += 1)));
    expect(result).toMatchObject({ verdict: "denied", reason: "blob-mismatch", code: "sealed-blob-floor", alarm: "sealed-blob-floor" });
    expect(after).toBe(0);
    expect(r.state.journal().has(t.release_id)).toBe(true);
    await r.close();
  });
});
