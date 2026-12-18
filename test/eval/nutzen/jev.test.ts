import { performance } from "node:perf_hooks";
import { describe, expect, it } from "vitest";
import { JevGuard } from "../../../eval/nutzen/jev.js";
import { bodyCeilingTokens, jevUsd } from "../../../eval/semantic/jev-model.js";
import { jevRequestBody, type JevInput } from "../../../src/search/rerank/jev-client.js";
import { answer, KEY, provider } from "../jev-answers.js";

const QUERY = "Was gilt für erfundene Haken?";
const STATEMENTS = ["Erfundene Haken kommen aus dem Lager."];
const CEILING = bodyCeilingTokens(jevRequestBody("jev-1.16.0", QUERY, STATEMENTS));

const input = (): JevInput => ({ query: QUERY, statements: STATEMENTS, deadline: performance.now() + 10_000, signal: new AbortController().signal, stillSendable: () => true });

describe("JevGuard (eval:nutzen --stages abc, V-29)", () => {
  it("books what the provider reported, and passes the scores of the model asked", async () => {
    const jev = provider(() => answer(0.8, "jev-1.16.0", 7));
    const guard = new JevGuard("jev-1.16.0", KEY, jev.fetch, 0.5);
    const result = await guard.score(input());
    expect(result).toMatchObject({ ok: true, scores: [0.8] });
    expect(guard.totals).toEqual({ calls: 1, unmeteredCalls: 0, inputTokens: 7, outputTokens: 1, bookedTokens: 7 });
    expect(guard.stopped).toBeNull();
  });

  it("counts an unmetered request with its body ceiling, not the client's estimate, and sends no call that could pass the cap", async () => {
    const jev = provider(() => new Response("", { status: 500 }));
    // room for one ceiling and a half: by the client's estimate (a quarter of the body) a second call would still fit
    const guard = new JevGuard("jev-1.16.0", KEY, jev.fetch, jevUsd("jev-1.16.0", CEILING * 1.5));
    expect((await guard.score(input())).ok).toBe(false);
    expect(guard.totals).toMatchObject({ calls: 1, unmeteredCalls: 1, inputTokens: 0, bookedTokens: CEILING });
    expect(await guard.score(input())).toMatchObject({ ok: false, reason: "withdrawn" });
    expect(jev.sent).toHaveLength(1);
    expect(guard.stopped?.code).toBe("cost-cap");
    expect(guard.stopped?.message).not.toContain(KEY);
  });

  it("an answer that names another model, or none, stops the guard; its scores never reach the ranking and nothing more is sent", async () => {
    for (const named of ["jev-1.14.0", undefined]) {
      const jev = provider(() => answer(0.8, named));
      const guard = new JevGuard("jev-1.16.0", KEY, jev.fetch, 0.5);
      expect(await guard.score(input())).toMatchObject({ ok: false, reason: "withdrawn" });
      expect(await guard.score(input())).toMatchObject({ ok: false, reason: "withdrawn" });
      expect(jev.sent).toHaveLength(1);
      expect(guard.stopped?.code).toBe("jev-model-mismatch");
      expect(guard.stopped?.message).toBe(`asked jev-1.16.0, answered ${named ?? "unreported"} 1`);
    }
  });
});
