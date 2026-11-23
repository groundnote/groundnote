import { describe, expect, it } from "vitest";
import { MemoryConfig } from "../../../src/config/memory/index.js";
import { quoteSupportEffect } from "../../../src/contracts/extraction.js";
import { FakeProposalPort } from "../../../src/contracts/fakes/index.js";
import type { EntryProposal } from "../../../src/contracts/ports.js";
import { jsonLogger } from "../../../src/log.js";
import { PARTIAL_FROM, QuoteSupportJudge, SUPPORT_QUESTION, SUPPORTED_FROM, verdictOf, type SupportAsk } from "../../../src/extraction/support.js";
import { READING } from "./setup.js";

type AskInput = Parameters<SupportAsk["ask"]>[0];

class RecordingAsk implements SupportAsk {
  readonly calls: AskInput[] = [];
  constructor(public answer: Awaited<ReturnType<SupportAsk["ask"]>> | Error = { ok: true, score: 0.9 }) {}
  ask(input: AskInput): ReturnType<SupportAsk["ask"]> {
    this.calls.push(input);
    return this.answer instanceof Error ? Promise.reject(this.answer) : Promise.resolve(this.answer);
  }
}

const ON = MemoryConfig.parse({ scopes: { acme: { jev_uses: ["support"] } } });
const OFF = MemoryConfig.parse({});
const logs: string[] = [];

function judge(ask: SupportAsk, memory = ON): QuoteSupportJudge {
  return new QuoteSupportJudge({ memory, ask, log: jsonLogger((l) => logs.push(l), () => new Date(0)), now: () => 0 });
}

const REQUEST = { scope: "acme", statement: "Bernd schickt die Preisliste bis Freitag.", from: "segments" as const, window: "Bernd: die Preisliste geht bis Freitag raus.", stillSendable: () => true };

describe("QuoteSupportJudge", () => {
  it("answers not-judged/off and sends nothing where the scope's jev_uses lacks support (the default)", async () => {
    const ask = new RecordingAsk();
    expect(await judge(ask, OFF).judge(REQUEST)).toEqual({ support: "not-judged", reason: "off" });
    expect(ask.calls).toEqual([]);
  });

  it("never sends attachment text", async () => {
    const ask = new RecordingAsk();
    expect(await judge(ask).judge({ scope: "acme", statement: REQUEST.statement, from: "attachment", stillSendable: REQUEST.stillSendable })).toEqual({ support: "not-judged", reason: "attachment" });
    expect(ask.calls).toEqual([]);
  });

  it("sends the fixed question, the window as state and the statement as the one item, no ids", async () => {
    const ask = new RecordingAsk();
    expect(await judge(ask).judge(REQUEST)).toMatchObject({ support: "supported" });
    expect(ask.calls[0]).toMatchObject({ scope: "acme", question: SUPPORT_QUESTION.question, state: REQUEST.window, item: REQUEST.statement });
  });

  it("hands the caller's stillSendable to the ask, which asks it before each request (D471)", async () => {
    const ask = new RecordingAsk();
    const stillSendable = (): boolean => false;
    await judge(ask).judge({ ...REQUEST, stillSendable });
    expect(ask.calls[0]?.stillSendable).toBe(stillSendable);
  });

  it("clips a long window to 4000 code points", async () => {
    const ask = new RecordingAsk();
    await judge(ask).judge({ ...REQUEST, window: "ä".repeat(5000) });
    expect(Array.from(ask.calls[0]?.state ?? "")).toHaveLength(4000);
  });

  it.each([
    [{ ok: false as const, reason: "budget" as const }, { support: "not-judged", reason: "budget" }],
    [{ ok: false as const, reason: "failed" as const }, { support: "not-judged", reason: "failed" }],
    [new Error("network"), { support: "not-judged", reason: "failed" }],
    [{ ok: true as const, score: Number.NaN }, { support: "not-judged", reason: "failed" }],
  ])("a judge that gives no answer is not-judged, so the proposal waits", async (answer, verdict) => {
    expect(await judge(new RecordingAsk(answer)).judge(REQUEST)).toEqual(verdict);
  });
});

describe("verdictOf", () => {
  it.each([
    [1, "supported"],
    [SUPPORTED_FROM, "supported"],
    [0.55, "partial"],
    [PARTIAL_FROM, "partial"],
    [0.1, "unsupported"],
    [-3, "unsupported"],
  ])("score %s is %s", (score, support) => {
    expect(verdictOf(score).support).toBe(support);
  });

  it("only supported lets a proposal pass; partial and unsupported hold it for a person", () => {
    expect(quoteSupportEffect(verdictOf(0.95))).toBe("none");
    expect(quoteSupportEffect(verdictOf(0.55))).toBe("person");
    expect(quoteSupportEffect(verdictOf(0.05))).toBe("person");
  });
});

describe("with ProposalPort.settle (Bewertung Maßnahme 3)", () => {
  const proposal: EntryProposal = {
    scope: "acme",
    body: {
      kind: "note",
      details: null,
      statement: "Die Preisliste geht bis Freitag an den Einkauf.",
      said_at: "2026-03-12T09:00:12.000Z",
      speaker: "Bernd Muster",
      relations: [],
      keywords: [],
      valid_from: "2026-03-12",
      valid_until: null,
      supersedes: null,
      reading: { ...READING, applies_when: "bei der Preisliste" } as EntryProposal["body"]["reading"],
    },
    source: { id: "jamie:m1", version: 1, quote: "die Preisliste geht bis Freitag an den Einkauf raus", timestamp_s: 12, link: null },
    origin: { by: "extraction", job: "acme-j0001", profile_hash: "a".repeat(64) },
    corroborates: [],
    answers: [],
    motivated_by: [],
    fulfils: [],
  };

  async function settled(answer: Awaited<ReturnType<SupportAsk["ask"]>>, waited = 0) {
    const port = new FakeProposalPort(judge(new RecordingAsk(answer)), () => false, () => true);
    port.storeSegments("jamie:m1", "Bernd Muster: Ja, mache ich, die Preisliste geht bis Freitag an den Einkauf raus.");
    const first = await port.propose(proposal);
    if (first.outcome !== "waiting") throw new Error("not waiting");
    return port.settle(first.ref, waited);
  }

  it("supported: the mode decides, no exception", async () => {
    expect(await settled({ ok: true, score: 0.9 })).toMatchObject({ outcome: "created", exception: null });
  });

  it("unsupported and partial: the exception quote-support", async () => {
    expect(await settled({ ok: true, score: 0.1 })).toMatchObject({ outcome: "created", exception: "quote-support" });
    expect(await settled({ ok: true, score: 0.5 })).toMatchObject({ outcome: "created", exception: "quote-support" });
  });

  it("no answer: waits within the window, then goes to a person", async () => {
    expect(await settled({ ok: false, reason: "budget" })).toMatchObject({ outcome: "waiting" });
    expect(await settled({ ok: false, reason: "failed" }, 24)).toMatchObject({ outcome: "created", exception: "quote-support" });
  });
});
