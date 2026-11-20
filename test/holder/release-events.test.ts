import { describe, expect, it } from "vitest";
import { holderEvent, type EventInput } from "../../src/holder/event-schema.js";
import { BoundedOnce, heldEvents, OTHER_CODE, refusedEvents, releaseEvents, spoolBrokenEvents, unreportedEvents, UNSIGNED_ALARMS, type ReleaseAnswer } from "../../src/holder/events.js";
import type { Denied } from "../../src/holder/release.js";
import { outcomePorts } from "../../src/holder/run.js";
import { jsonLogger } from "../../src/log.js";
import { ReleaseTask } from "../../src/sealed/channel.js";
import { valueForms } from "./release-host-fixtures.js";

// The release events of the always-on holder as one pure mapping (architecture.md §16.18 4i-6b, w9, w11, w13, w15, w16,
// w24; S1 and S2 of the 4i-6a security review). Grants, refs, labels, subjects and values are invented.

const VALUE = "ERFUNDEN-WERT-8812";
const LABEL = "Erika Beispiel";
const SUBJECT = "entity/acme-e0042";
const OP = "op-aaaaaaaaaaa1";

const task = (over: Partial<ReleaseTask> = {}): ReleaseTask =>
  ReleaseTask.parse({
    scope: "acme",
    release_id: "rel-abcdefabcdef",
    asked: "groundnote:sealed/acme/s0001",
    ref: "groundnote:sealed/acme/s0001@1",
    n: 1,
    op: OP,
    sink: "endpoint:tax-office",
    requester: { grant: "person:1", asserted_by: "host" },
    requested_at: "2026-11-01T12:00:00Z",
    expires_at: "2026-11-01T12:05:00Z",
    tier: "standard",
    epoch: 1,
    blob_sha256: "a".repeat(64),
    blob: Buffer.from(VALUE, "utf8").toString("base64"),
    operation: { statement: JSON.stringify({ refs: [{ subject: { type: "entity", ref: SUBJECT }, subject_label: LABEL }] }), signature: "invented" },
    revocations: [],
    confirmation: { statement: JSON.stringify({ subject: { type: "entity", ref: SUBJECT }, subject_label: LABEL, value: VALUE }), signature: "invented" },
    valid_until: null,
    document_date: null,
    dates: null,
    maps: [],
    ...over,
  });

const denied = (code: string, alarm: Denied["alarm"] = null): ReleaseAnswer => ({ sink: "endpoint", result: { verdict: "denied", reason: "operation", code, alarm } });
const PLACE = { scope: "acme", op: OP, ref: "groundnote:sealed/acme/s0001@1" };

describe("the events of a release (w11, w9, w15, w16, w24)", () => {
  it("a release says sealed-release once per entry and requester in the process, also for another version (a6)", () => {
    const once = new BoundedOnce();
    const delivered: ReleaseAnswer = { sink: "endpoint", result: { verdict: "released", delivery: { delivered: true, at: "2026-11-01T12:00:01Z" }, report: "stored" } };
    expect(releaseEvents(task(), delivered, once)).toEqual([{ code: "sealed-release", ...PLACE }]);
    expect(releaseEvents(task(), delivered, once)).toEqual([]);
    expect(releaseEvents(task({ ref: "groundnote:sealed/acme/s0001@2", n: 2 }), delivered, once)).toEqual([]);
    expect(releaseEvents(task({ requester: { grant: "person:2", asserted_by: "host" } }), delivered, once)).toEqual([{ code: "sealed-release", ...PLACE }]);
    expect(releaseEvents(task({ ref: "groundnote:sealed/acme/s0002@1" }), delivered, once)).toEqual([{ code: "sealed-release", ...PLACE, ref: "groundnote:sealed/acme/s0002@1" }]);
  });

  it("an endpoint that failed, a report lost before the spool and a caller value not taken each give their event with the sink's code (w15, w16)", () => {
    const once = new BoundedOnce();
    once.first("release groundnote:sealed/acme/s0001 person:1");
    expect(releaseEvents(task(), { sink: "endpoint", result: { verdict: "released", delivery: { delivered: false, code: "sealed-endpoint-timeout" }, report: "none" } }, once)).toEqual([{ code: "sealed-endpoint-failed", ...PLACE, reason: "sealed-endpoint-timeout" }]);
    expect(releaseEvents(task(), { sink: "endpoint", result: { verdict: "released", delivery: { delivered: true, at: "2026-11-01T12:00:01Z" }, report: "lost" } }, once)).toEqual([{ code: "sealed-release-unreported", ...PLACE }]);
    // A report in the spool is not lost; one the spool drops is heard by the port `unreported` (issue #411).
    for (const report of ["spooled", "dropped"] as const) expect(releaseEvents(task(), { sink: "endpoint", result: { verdict: "released", delivery: { delivered: true, at: "2026-11-01T12:00:01Z" }, report } }, once)).toEqual([]);
    expect(releaseEvents(task({ sink: "caller" }), { sink: "caller", result: { verdict: "released", delivery: { delivered: false, code: "sealed-caller-store-full" } } }, once)).toEqual([{ code: "sealed-caller-undelivered", ...PLACE, reason: "sealed-caller-store-full" }]);
    expect(releaseEvents(task({ sink: "caller" }), { sink: "caller", result: { verdict: "released", delivery: { delivered: true } } }, once)).toEqual([]);
  });

  it("a denial names its code as reason, so an ssh-keygen that did not start is told from a missing confirmation, without an alarm (w24)", () => {
    const once = new BoundedOnce();
    expect(releaseEvents(task(), denied("sealed-release-confirm-unverified"), once)).toEqual([{ code: "sealed-release-denied", ...PLACE, reason: "sealed-release-confirm-unverified" }]);
    expect(releaseEvents(task(), denied("sealed-release-unconfirmed"), once)).toEqual([{ code: "sealed-release-denied", ...PLACE, reason: "sealed-release-unconfirmed" }]);
  });

  it("an alarm a host raises without a signature goes out once per operation and code; every other alarm each time (w9)", () => {
    const once = new BoundedOnce();
    const unsigned = ["sealed-dates-pin-behind", "sealed-blob-mismatch", "sealed-blob-structure", "sealed-dates-mismatch", "sealed-release-hash-pin"] as const;
    expect(new Set(unsigned)).toEqual(UNSIGNED_ALARMS);
    for (const alarm of unsigned) {
      const answer = denied(alarm, alarm);
      expect(releaseEvents(task(), answer, once)).toEqual([{ code: "sealed-release-denied", ...PLACE, reason: alarm }, { code: alarm, ...PLACE }]);
      expect(releaseEvents(task(), answer, once)).toEqual([{ code: "sealed-release-denied", ...PLACE, reason: alarm }]);
      expect(releaseEvents(task({ op: "op-bbbbbbbbbbb2" }), answer, once)).toEqual([{ code: "sealed-release-denied", ...PLACE, op: "op-bbbbbbbbbbb2", reason: alarm }, { code: alarm, ...PLACE, op: "op-bbbbbbbbbbb2" }]);
    }
    const revoked = denied("sealed-release-revoked", "sealed-release-revoked");
    for (let i = 0; i < 3; i += 1) expect(releaseEvents(task(), revoked, once)).toEqual([{ code: "sealed-release-denied", ...PLACE, reason: "sealed-release-revoked" }, { code: "sealed-release-revoked", ...PLACE }]);
  });

  it("the throttle of w9 holds at the bound of its memory: the oldest key goes first", () => {
    const once = new BoundedOnce(2);
    const answer = denied("sealed-blob-mismatch", "sealed-blob-mismatch");
    const alarms = (op: string): number => releaseEvents(task({ op }), answer, once).filter((event) => event.code === "sealed-blob-mismatch").length;
    expect([alarms("op-aaaaaaaaaaa1"), alarms("op-aaaaaaaaaaa2"), alarms("op-aaaaaaaaaaa1"), alarms("op-aaaaaaaaaaa3"), alarms("op-aaaaaaaaaaa1")]).toEqual([1, 1, 0, 1, 1]);
    expect(once.size).toBe(2);
  });

  it("a denial from the memory names and is throttled by the request that was checked, whatever op, scope or ref the host sends again (S1 of the 4i-6b security review)", () => {
    const once = new BoundedOnce();
    const kept: ReleaseAnswer = { sink: "endpoint", result: { verdict: "denied", reason: "blob-mismatch", code: "sealed-blob-mismatch", alarm: "sealed-blob-mismatch", checked: PLACE } };
    const events = ["op-bbbbbbbbbbb2", "op-bbbbbbbbbbb3", "op-bbbbbbbbbbb4"].flatMap((op) => releaseEvents(task({ op, scope: "beta", ref: "groundnote:sealed/beta/s0009@1" }), kept, once));
    expect(events).toEqual([
      { code: "sealed-release-denied", ...PLACE, reason: "sealed-blob-mismatch" },
      { code: "sealed-blob-mismatch", ...PLACE },
      { code: "sealed-release-denied", ...PLACE, reason: "sealed-blob-mismatch" },
      { code: "sealed-release-denied", ...PLACE, reason: "sealed-blob-mismatch" },
    ]);
    expect(once.size).toBe(1);
  });
});

describe("the events of the outcome's spool (w12, w13, w14; S1 of the 4i-6a security review)", () => {
  it("a 409 for a released outcome names the host's code only from the fixed list; a journal behind is its own event", () => {
    expect(refusedEvents({ release_id: "rel-abcdefabcdef", outcome: "released", code: "sealed-outcome-exists" })).toEqual([{ code: "sealed-release-outcome-refused", reason: "sealed-outcome-exists" }]);
    expect(refusedEvents({ release_id: "rel-abcdefabcdef", outcome: "denied", code: "sealed-outcome-journal-behind" })).toEqual([{ code: "sealed-holder-journal-behind" }]);
    expect(refusedEvents({ release_id: "rel-abcdefabcdef", outcome: "released", code: "sealed-outcome-journal-behind" })).toEqual([{ code: "sealed-holder-journal-behind" }]);
    expect(refusedEvents({ release_id: "rel-abcdefabcdef", outcome: "denied", code: "sealed-outcome-exists" })).toEqual([]);
    for (const code of ["sealed-invented-code", "x".repeat(5000), `sealed-outcome-exists ${VALUE}`, null]) {
      expect(refusedEvents({ release_id: "rel-abcdefabcdef", outcome: "released", code })).toEqual([{ code: "sealed-release-outcome-refused", reason: OTHER_CODE }]);
    }
  });

  it("an outcome held up by a 4xx gives one event per release id, the host's code bounded to the form of a code", () => {
    const once = new BoundedOnce();
    expect(heldEvents({ release_id: "rel-abcdefabcdef", status: 400, code: "sealed-outcome-part" }, once)).toEqual([{ code: "sealed-holder-outcome-held", reason: "sealed-outcome-part" }]);
    expect(heldEvents({ release_id: "rel-abcdefabcdef", status: 400, code: "sealed-outcome-part" }, once)).toEqual([]);
    expect(heldEvents({ release_id: "rel-abcdefabcde2", status: 400, code: `Wert ${VALUE}` }, once)).toEqual([{ code: "sealed-holder-outcome-held", reason: OTHER_CODE }]);
    expect(heldEvents({ release_id: "rel-abcdefabcde3", status: 413, code: "y".repeat(65) }, once)).toEqual([{ code: "sealed-holder-outcome-held", reason: OTHER_CODE }]);
  });

  it("a pass's dropped reports: the host's refusal under its own code, one event per code and reason, a count for several (#411 S1, V2)", () => {
    const one = { scope: "acme", op: OP };
    expect(unreportedEvents([{ ...one, by: "host", reason: "sealed-holder-report-expired" }])).toEqual([{ code: "sealed-release-report-refused", ...one, reason: "sealed-holder-report-expired" }]);
    expect(unreportedEvents([{ ...one, by: "holder", reason: "sealed-holder-report-expired" }])).toEqual([{ code: "sealed-release-unreported", ...one, reason: "sealed-holder-report-expired" }]);
    const many = Array.from({ length: 256 }, () => ({ ...one, by: "holder" as const, reason: "sealed-holder-report-expired" }));
    expect(unreportedEvents([...many, { scope: null, op: null, by: "holder", reason: "sealed-holder-report-spool-broken" }, { ...one, by: "host", reason: "Not An Event Code" }])).toEqual([
      { code: "sealed-release-unreported", reason: "sealed-holder-report-expired", count: 256 },
      { code: "sealed-release-unreported", reason: "sealed-holder-report-spool-broken" },
      { code: "sealed-release-report-refused", ...one, reason: OTHER_CODE },
    ]);
  });

  it("a broken spool gives one event per release id with the release's place (w12)", () => {
    const once = new BoundedOnce();
    expect(spoolBrokenEvents(task(), once)).toEqual([{ code: "sealed-holder-outcome-spool-broken", ...PLACE }]);
    expect(spoolBrokenEvents(task(), once)).toEqual([]);
  });

  it("the ports never throw, whatever the send or the host's code does (S2): the throw is logged by its class", () => {
    const logged: string[] = [];
    const ports = outcomePorts({
      send: () => {
        throw new TypeError("invented failure of the send");
      },
      once: new BoundedOnce(),
      log: jsonLogger((line) => logged.push(line)),
    });
    expect(() => {
      ports.refused({ release_id: "rel-abcdefabcdef", outcome: "released", code: "Q".repeat(10_000) });
    }).not.toThrow();
    expect(() => {
      ports.held({ release_id: "rel-abcdefabcdef", status: 400, code: null });
    }).not.toThrow();
    expect(() => {
      ports.unreported([{ scope: "acme", op: OP, by: "host", reason: "sealed-report-exists" }]);
    }).not.toThrow();
    expect(logged.map((line) => (JSON.parse(line) as { event: string; name: string }).name)).toEqual(["TypeError", "TypeError", "TypeError"]);
    expect(logged.join("")).not.toContain("invented failure");
  });
});

describe("no value, label or subject in any release event (a6)", () => {
  it("every event of every answer is a valid event and holds none of them, raw, base64, base64url or hex", () => {
    const once = new BoundedOnce();
    const answers: ReleaseAnswer[] = [
      { sink: "endpoint", result: { verdict: "released", delivery: { delivered: true, at: "2026-11-01T12:00:01Z" }, report: "lost" } },
      { sink: "endpoint", result: { verdict: "released", delivery: { delivered: false, code: "sealed-endpoint-key-mismatch" }, report: "none" } },
      { sink: "caller", result: { verdict: "released", delivery: { delivered: false, code: "sealed-caller-unsent" } } },
      denied("sealed-blob-structure", "sealed-blob-structure"),
      denied("sealed-release-label"),
      denied("sealed-release-dates-unverified"),
    ];
    const events: EventInput[] = [
      ...answers.flatMap((answer) => releaseEvents(task(), answer, once)),
      ...spoolBrokenEvents(task(), once),
      ...refusedEvents({ release_id: "rel-abcdefabcdef", outcome: "released", code: VALUE }),
      ...heldEvents({ release_id: "rel-abcdefabcdef", status: 400, code: LABEL }, once),
      ...unreportedEvents([{ scope: "acme", op: OP, by: "host", reason: VALUE }]),
      ...unreportedEvents([{ scope: null, op: null, by: "holder", reason: "sealed-holder-report-spool-broken" }]),
    ];
    expect(events.length).toBeGreaterThan(8);
    const text = events.map((event) => JSON.stringify(holderEvent(event, { instance: "inst-a", holder: "h-0000abcd", at: new Date("2026-11-01T12:00:02Z") }))).join("\n");
    for (const form of [...valueForms(VALUE), ...valueForms(LABEL), ...valueForms(SUBJECT)]) expect(text.includes(form.toString("utf8"))).toBe(false);
  });
});
