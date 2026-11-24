import { chmodSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openConnection } from "../../src/db/connection.js";
import { SourceRequest } from "../../src/domain/source-schemas.js";
import { storeSource } from "../../src/domain/sources.js";
import { EvalUseAnswer, evalUse, type EvalCalls } from "../../src/ops/cli-eval.js";
import { CommandError, EXIT, type CommandIo } from "../../src/ops/cli-io.js";
import { startStack, type Stack } from "../e2e/stack.js";
import { NOW, tempDir } from "../support/db.js";
import { addRule } from "../search/support.js";

const MAIL = "mail:<gu-fixture-server@example.org>";
const QUOTE = "Bei den schwarzen Haken bitte immer erst die Lieferzeit abfragen";
const QUESTION = "Was müssen wir bei schwarzen Haken vorher abfragen?";

function harness(): { io: CommandIo; out: string[]; err: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  const io: CommandIo = {
    env: {},
    stdout: (t) => out.push(t),
    stderr: (t) => err.push(t),
    fetch: () => Promise.reject(new Error("no fetch in this test")),
    runner: () => ({ status: 127, stderr: "" }),
    cwd: "/",
    home: "/",
    stdin: { isTTY: false, readAll: () => Promise.resolve(""), readSecret: () => Promise.resolve(""), readLine: () => Promise.resolve("") },
  };
  return { io, out, err };
}

const f = (numerator: number, denominator: number) => ({ numerator, denominator });
function scopeAnswer(scope: string, error: "use-set-invalid" | "run-failed" | null = null) {
  return {
    scope,
    error,
    cases: { question: 1, mail: 0, negative: 1 },
    metrics: { top1: f(1, 1), top5: f(1, 1), quote_fidelity: f(1, 1), false_hits: f(0, 1) },
    by_art: { question: { top1: f(1, 1), top5: f(1, 1) }, mail: { top1: f(0, 0), top5: f(0, 0) } },
    reported: { reachable: f(1, 1), recall_at_5: f(1, 1), default_top5: f(0, 1), default_top1: f(0, 1), default_confirmed_share: f(0, 0), unconfirmed_off_target: f(0, 0), wrong_top1_message: f(0, 0), fidelity_source_unknown: 0, stage_b_ran: 0, vectors_missing: 0, duration_ms: 12 },
  };
}

function calls(answer: unknown, seen: unknown[] = []): EvalCalls {
  const none = () => Promise.reject(new Error("not this call"));
  return { run: none, status: none, check: none, use: (body) => (seen.push(body), Promise.resolve(answer)) };
}

describe("groundnote eval nutzen (SCHNITT §4)", () => {
  it("prints one line of numbers per scope and exits 0 when every scope was measured", async () => {
    const h = harness();
    const seen: unknown[] = [];
    expect(await evalUse(["--scope", "acme"], h.io, calls({ scopes: [scopeAnswer("acme")] }, seen))).toBe(EXIT.ok);
    expect(seen).toEqual([{ scope: "acme" }]);
    expect(h.err).toEqual(["acme top1 1/1 top5 1/1 zitat 1/1 falsch 0/1 standard 0/1 stufe_b 0\n"]);
  });

  it("exits 1 on a scope with an error or no scope, and prints the parsed answer with --json", async () => {
    const h = harness();
    expect(await evalUse(["--json"], h.io, calls({ scopes: [scopeAnswer("acme"), scopeAnswer("beta", "use-set-invalid")] }))).toBe(EXIT.failed);
    expect(EvalUseAnswer.parse(JSON.parse(h.out.join("")))).toMatchObject({ scopes: [{ scope: "acme" }, { scope: "beta", error: "use-set-invalid" }] });
    expect(await evalUse([], harness().io, calls({ scopes: [] }))).toBe(EXIT.failed);
  });

  it("refuses an answer with a field the contract does not know, such as a case id", async () => {
    const leaked = { scopes: [{ ...scopeAnswer("acme"), changed: { lost: ["gu-fixture-x"] } }] };
    await expect(evalUse([], harness().io, calls(leaked))).rejects.toBeInstanceOf(CommandError);
  });
});

const stacks: Stack[] = [];
afterEach(async () => {
  for (const s of stacks.splice(0)) await s.close();
});

function evalDirWithCases(): string {
  const dir = tempDir("groundnote-eval-");
  chmodSync(dir, 0o700);
  mkdirSync(join(dir, "nutzen", "acme"), { recursive: true, mode: 0o700 });
  chmodSync(join(dir, "nutzen"), 0o700);
  const cases = {
    version: 1,
    scope: "acme",
    cases: [
      { id: "gu-fixture-server-question", art: "question", text: QUESTION, expected: [{ quote: QUOTE, source: { id: MAIL } }] },
      { id: "gu-fixture-server-negative", art: "mail", text: "Urlaub\n\nWer vertritt im August?", expected: [] },
    ],
  };
  writeFileSync(join(dir, "nutzen", "acme", "cases.json"), JSON.stringify(cases), { mode: 0o600 });
  return dir;
}

async function stack(env: Record<string, string> = {}): Promise<Stack> {
  const s = await startStack("dev-token", { scopes: ["acme", "beta"], env });
  stacks.push(s);
  for (const name of ["acme", "beta"]) expect((await s.ops("/ops/scopes", { name })).status).toBe(201);
  const db = openConnection(join(s.dataDir, "scopes", "acme.sqlite"), { mustExist: true });
  const request = SourceRequest.parse({
    scope: "acme",
    source: { kind: "mail", id: MAIL, title: "Haken", occurred_at: "2026-03-12T09:00:00Z", sender: "einkauf@example.org", thread: null, link: null },
    text: `Hallo,\n\n${QUOTE}.\n\nGruß`,
    attachments: [],
  });
  const stored = storeSource(db, request, { feeder: "service:1", now: NOW });
  if (!stored.ok) throw new Error(stored.conflict);
  addRule(db, { status: "proposed", statement: "Ask for the delivery time of black hooks first.", keywords: ["haken", "lieferzeit"], sourceId: MAIL, quote: QUOTE, timestampS: null });
  db.close();
  return s;
}

describe("POST /ops/eval/nutzen (SCHNITT §4)", () => {
  it("refuses without GROUNDNOTE_EVAL_DIR, an unknown scope and an unknown key", async () => {
    const s = await stack();
    const res = await s.ops("/ops/eval/nutzen", { scope: "acme" });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: "eval-dir-unset" });
    expect((await s.ops("/ops/eval/nutzen", { scope: "nope" })).status).toBe(400);
    expect((await s.ops("/ops/eval/nutzen", { dir: "/tmp" })).status).toBe(400);
  });

  it("measures a snapshot with the instance's stages and answers numbers only", async () => {
    const s = await stack({ GROUNDNOTE_EVAL_DIR: evalDirWithCases() });
    const res = await s.ops("/ops/eval/nutzen", {});
    expect(res.status).toBe(200);
    const text = await res.text();
    const answer = EvalUseAnswer.parse(JSON.parse(text));
    expect(answer.scopes).toHaveLength(1);
    expect(answer.scopes[0]).toMatchObject({
      scope: "acme",
      error: null,
      cases: { question: 1, mail: 0, negative: 1 },
      metrics: { top1: f(1, 1), top5: f(1, 1), quote_fidelity: f(1, 1) },
      reported: { reachable: f(1, 1), default_top5: f(0, 1), default_top1: f(0, 1), default_confirmed_share: f(0, 0), unconfirmed_off_target: f(0, 0), stage_b_ran: 0, vectors_missing: 0 },
    });
    // hq's `groundnote-lesen nutzen` admits exactly these keys (hq workers/wissensdienst/ops/groundnote-lesen.js); the
    // verdicts stay with stage 1, since the previous run's refs never leave the server.
    expect(Object.keys(answer.scopes[0]?.reported ?? {}).sort()).toEqual(
      ["reachable", "recall_at_5", "default_top5", "default_top1", "default_confirmed_share", "unconfirmed_off_target", "wrong_top1_message", "fidelity_source_unknown", "stage_b_ran", "vectors_missing", "duration_ms"].sort(),
    );
    for (const secret of [QUOTE, QUESTION, MAIL, "gu-fixture", "rule/acme-"]) expect(text).not.toContain(secret);
    expect(readdirSync(s.dataDir).filter((name) => name.startsWith(".eval-"))).toEqual([]);
  });

  it("a named scope without a case file ends use-set-invalid", async () => {
    const s = await stack({ GROUNDNOTE_EVAL_DIR: evalDirWithCases() });
    const answer = EvalUseAnswer.parse(await (await s.ops("/ops/eval/nutzen", { scope: "beta" })).json());
    expect(answer.scopes).toEqual([expect.objectContaining({ scope: "beta", error: "use-set-invalid" })]);
  });
});
