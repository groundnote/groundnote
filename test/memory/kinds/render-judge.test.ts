import { describe, expect, it } from "vitest";
import { linkRelationEffect, RELATION_MIN_CONFIDENCE, type RelationVerdict } from "../../../src/contracts/extraction.js";
import { ENTRY_KINDS, type EntryKind } from "../../../src/contracts/kinds.js";
import { EntryLine } from "../../../src/contracts/output.js";
import type { RenderableEntry } from "../../../src/contracts/ports.js";
import { JevRelationJudge, type JevAsk, type JevAskInput, type JevAskResult } from "../../../src/domain/kinds/relation-judge.js";
import { kindRenderers } from "../../../src/domain/kinds/render.js";
import { relationJudgeContract } from "../../fixtures/contracts/conformance.js";
import { validFixture } from "../../fixtures/contracts/index.js";

function entry(kind: EntryKind, details: unknown): RenderableEntry {
  return { line: { ...validFixture("output/entry-line", "confirmed", EntryLine), kind, statement: "Bernd schickt die Preisliste." }, details, reading: null, speaker: null, sourceTitle: null };
}

describe("kind renderers", () => {
  const renderers = kindRenderers();

  it("has one per kind, each naming its kind", () => {
    expect(Object.keys(renderers).sort()).toEqual([...ENTRY_KINDS].sort());
    for (const kind of ENTRY_KINDS) expect(renderers[kind].kind).toBe(kind);
  });

  it("adds what code knows and never 'overdue'", () => {
    const line = renderers.commitment.line(entry("commitment", { debtor: "entity/acme-e0002", creditor: null, due: "2026-03-20", due_basis: "derived", state: "open", handoff: null }));
    expect(line).toBe("Commitment: Bernd schickt die Preisliste. [due 2026-03-20 (derived); open]");
    expect(line).not.toMatch(/overdue/i);
    expect(renderers.fact.line(entry("fact", { subject: "entity/acme-e0100", key: "headcount", value: "40" }))).toContain("[headcount: 40]");
    expect(renderers.resolution.line(entry("resolution", { rationale_state: "not-stated" }))).toContain("rationale not stated");
    expect(renderers.rule.line(entry("rule", null))).toBe("Rule: Bernd schickt die Preisliste.");
  });

  it("survives details that no longer parse, as after a redaction", () => {
    for (const kind of ENTRY_KINDS) expect(() => renderers[kind].line(entry(kind, null))).not.toThrow();
  });

  it("says the fields are redacted instead of guessing a state", () => {
    const tombstone = { ref: "source/mail:<abc@example.org>", redacted: { at: "2026-11-06T12:00:00.000Z", category: "erasure-request" } };
    expect(renderers.question.line(entry("question", tombstone))).toContain("details redacted");
    expect(renderers.question.line(entry("question", tombstone))).not.toContain("open");
  });
});

class Ask implements JevAsk {
  readonly asked: JevAskInput[] = [];
  constructor(private readonly answer: JevAskResult) {}
  ask(input: JevAskInput): Promise<JevAskResult> {
    // as the JEV client: asked before the request, a no sends nothing (D472)
    if (!input.stillSendable()) return Promise.resolve({ ok: false, reason: "withdrawn" });
    this.asked.push(input);
    return Promise.resolve(this.answer);
  }
}

function judgeWith(answer: JevAskResult, on = true): { judge: JevRelationJudge; ask: Ask } {
  const ask = new Ask(answer);
  return { judge: new JevRelationJudge({ jev: ask, relationOn: () => on, now: () => 0, timeoutMs: 1000 }), ask };
}

/** The verdict a fixture names, as the JEV score that gives it. */
function answerFor(verdict: RelationVerdict): { answer: JevAskResult; on: boolean } {
  if (verdict.relation === "agrees") return { answer: { ok: true, scores: [Math.max(0.5, verdict.confidence)] }, on: true };
  if (verdict.relation === "disagrees") return { answer: { ok: true, scores: [Math.min(0.49, 1 - verdict.confidence)] }, on: true };
  if (verdict.reason === "off") return { answer: { ok: true, scores: [1] }, on: false };
  return { answer: { ok: false, reason: verdict.reason === "budget" ? "budget" : "timeout" }, on: true };
}

describe("JevRelationJudge", () => {
  relationJudgeContract((verdict) => {
    const { answer, on } = answerFor(verdict);
    const { judge, ask } = judgeWith(answer, on);
    return { judge: (request) => judge.judge(request), requests: ask.asked };
  });

  const request = { scope: "acme", link_type: "fulfils", from: { ref: "source/mail:<a@b>", statement: "Die Preisliste ist angekommen." }, to: { ref: "rule/acme-0001@1", statement: "Bernd schickt die Preisliste." }, stillSendable: () => true } as const;

  it("asks nothing where the scope has not switched relation on", async () => {
    const { judge, ask } = judgeWith({ ok: true, scores: [1] }, false);
    expect(await judge.judge(request)).toEqual({ relation: "not-judged", reason: "off" });
    expect(ask.asked).toEqual([]);
    expect(linkRelationEffect({ relation: "not-judged", reason: "off" })).toBe("person");
  });

  it("sends both statements and no ref or scope", async () => {
    const { judge, ask } = judgeWith({ ok: true, scores: [0.95] });
    await judge.judge(request);
    const sent = JSON.stringify(ask.asked);
    expect(sent).toContain("Die Preisliste ist angekommen.");
    expect(sent).not.toContain("rule/acme-0001");
    expect(sent).not.toContain("acme");
  });

  it("reads a clear yes as adoptable, a weak one and a no as a person's", async () => {
    expect(linkRelationEffect(await judgeWith({ ok: true, scores: [RELATION_MIN_CONFIDENCE] }).judge.judge(request))).toBe("adoptable");
    expect(linkRelationEffect(await judgeWith({ ok: true, scores: [0.6] }).judge.judge(request))).toBe("person");
    expect(linkRelationEffect(await judgeWith({ ok: true, scores: [0.1] }).judge.judge(request))).toBe("person");
  });

  it("waits on a failure or an empty budget, and takes a score out of range as a failure", async () => {
    expect(await judgeWith({ ok: false, reason: "budget" }).judge.judge(request)).toEqual({ relation: "not-judged", reason: "budget" });
    expect(await judgeWith({ ok: false, reason: "network" }).judge.judge(request)).toEqual({ relation: "not-judged", reason: "failed" });
    expect(await judgeWith({ ok: true, scores: [1.5] }).judge.judge(request)).toEqual({ relation: "not-judged", reason: "failed" });
    expect(await judgeWith({ ok: true, scores: [] }).judge.judge(request)).toEqual({ relation: "not-judged", reason: "failed" });
  });

  it("aborts a client that does not answer in time, and waits", async () => {
    const silent: JevAsk = {
      ask: (input) =>
        new Promise((_, reject) => {
          input.signal.addEventListener("abort", () => {
            reject(new Error("aborted"));
          });
        }),
    };
    const judge = new JevRelationJudge({ jev: silent, relationOn: () => true, now: () => 0, timeoutMs: 20 });
    expect(await judge.judge(request)).toEqual({ relation: "not-judged", reason: "failed" });
  });
});
