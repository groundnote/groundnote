import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { channelOf } from "../../src/http/app.js";
import { CLI_ROUTES } from "../../src/ops/cli-routes.js";
import { opsFixture } from "../support/ops.js";
import { COMMAND_NAMES } from "../../src/ops/cli-run.js";
import { closure, cycles, dynamicImports, importGraph, registeredToolNames, ROOT, runtimeImportGraph, sourceFiles, staticImportGraph } from "./graph.js";

const graph = importGraph();
const files = [...graph.keys()];
const inDir = (dir: string) => (file: string): boolean => file.startsWith(`${dir}/`);
const isDecision = inDir("src/decision");
const isStructure = inDir("src/structure");
const isStructurePolicy = inDir("src/structure/policy");
const isMcp = inDir("src/mcp");
const isApproval = inDir("src/approval");
const isMigration = inDir("src/db/migrations");
const isPolicy = inDir("src/decision/policy");
const isRedaction = inDir("src/redaction");
const isPersonPath = (file: string): boolean => isDecision(file) && !isPolicy(file);

/** AT6: the CLI (`src/ops/cli.ts`, `src/ops/cli-*.ts`, `src/ops/doctor/**`) never reaches these. */
const CLI_FORBIDDEN_DIRS = ["decision", "structure", "approval", "redaction", "mcp", "http", "auth"].map((d) => `src/${d}`);
const WRITERS = [
  "src/domain/proposals.ts",
  "src/domain/sources.ts",
  "src/graph/entities.ts",
  "src/graph/links.ts",
  "src/db/fts.ts",
  "src/search/rerank/budget.ts",
  "src/search/semantic/vector-store.ts",
];
/** AT6: route paths of the decision path and the approval pages, and command names that decide (D97). */
const CLI_FORBIDDEN_ROUTE = /^\/v1\/rules\/[^/]+\/decision|^\/v1\/rules\/bulk-revoke|^\/v1\/reviews|^\/v1\/entities\/[^/]+\/archive|^\/approval(\/|$)|decision|review|archive|revert|redact/;
const CLI_FORBIDDEN_NAME = /confirm|reject|revoke|review|decide|approve|archive|revert|redact/;
/** AT6: what the CLI reaches only through `src/backup/restore.ts → src/redaction/replay.ts`. Keep the list by hand: it is the check. */
const REPLAY_EXTRA: readonly string[] = [
  "src/db/fts.ts",
  "src/db/passages.ts",
  "src/domain/archive-name.ts",
  "src/graph/fts.ts",
  "src/graph/merge.ts",
  "src/redaction/derived.ts",
  "src/redaction/purge.ts",
  "src/redaction/replay.ts",
  "src/redaction/residue.ts",
  "src/redaction/targets.ts",
  "src/search/lexical/analyze.ts",
  "src/search/lexical/codes.ts",
  "src/search/lexical/decompound.ts",
  "src/search/lexical/fuzzy.ts",
  "src/search/lexical/index.ts",
  "src/search/lexical/keyterms.ts",
  "src/search/lexical/lexicon-de.ts",
  "src/search/lexical/schema.ts",
  "src/search/lexical/stem.ts",
  "src/search/lexical/stopwords.ts",
  "src/search/lexical/synonyms-base.ts",
  "src/search/lexical/synonyms.ts",
  "src/search/lexical/text.ts",
  "src/search/lexical/vocabulary.ts",
  "src/search/passages/build.ts",
  "src/search/semantic/passage-store.ts",
  "src/search/semantic/text.ts",
  "src/search/semantic/vector-store.ts",
];

function withoutReplayEdge(staticGraph: ReadonlyMap<string, readonly string[]>): Map<string, readonly string[]> {
  const cut = new Map(staticGraph);
  cut.set("src/backup/restore.ts", (staticGraph.get("src/backup/restore.ts") ?? []).filter((file) => file !== "src/redaction/replay.ts"));
  return cut;
}

const isCliFile = (file: string): boolean =>
  file === "src/ops/cli.ts" || /^src\/ops\/cli-[^/]+\.ts$/.test(file) || file.startsWith("src/ops/doctor/");

/** Files of the static import closure of `roots` that the CLI must not reach (architecture §2, AT6). */
function cliViolations(staticGraph: ReadonlyMap<string, readonly string[]>, roots: readonly string[]): string[] {
  return [...closure(staticGraph, roots)]
    .filter((file) => CLI_FORBIDDEN_DIRS.some((dir) => inDir(dir)(file)) || WRITERS.includes(file))
    .sort();
}

/** File text with whitespace collapsed, so SQL split over lines still matches. */
function flatText(file: string): string {
  return readFileSync(join(ROOT, file), "utf8").replace(/\s+/g, " ");
}

function filesContaining(pattern: RegExp): string[] {
  return files.filter((file) => pattern.test(flatText(file)));
}

/** Any SQL statement that inserts into `table`: `INSERT`, `INSERT OR <action>`, `REPLACE`, quoted names. */
function writerOf(table: string): RegExp {
  return new RegExp(`\\b(?:INSERT(?:\\s+OR\\s+\\w+)?|REPLACE)\\s+INTO\\s+["\`\\[]?${table}\\b`, "i");
}

/** Any SQL statement that changes `table`: the inserts of `writerOf`, `UPDATE [OR <action>]`, `DELETE FROM`. */
function changerOf(table: string): RegExp {
  return new RegExp(
    `\\b(?:(?:INSERT(?:\\s+OR\\s+\\w+)?|REPLACE)\\s+INTO|UPDATE(?:\\s+OR\\s+\\w+)?|DELETE\\s+FROM)\\s+["\`\\[]?${table}\\b`,
    "i",
  );
}

describe("architecture", () => {
  it("resolves relative imports of src/ (sanity check of the graph)", () => {
    expect(files).toContain("src/decision/decide.ts");
    expect(closure(graph, ["src/http/app.ts"])).toContain("src/decision/decide.ts");
    for (const [file, imports] of graph) {
      for (const target of imports) expect(files, `${file} → ${target}`).toContain(target);
    }
  });

  it("AT1: the import closure of src/mcp/** reaches the policy intakes, attest.ts only from rule-attest.ts and through it decide.ts, nothing else of src/decision/** or src/structure/**", () => {
    const attest = "src/decision/attest.ts";
    const tool = "src/mcp/tools/rule-attest.ts";
    const reached = [...closure(graph, files.filter(isMcp))];
    // §17.9 S1 (V3c): the person path enters src/mcp/** at exactly one edge, the tool's import of attest.ts.
    expect(files.filter((file) => (graph.get(file) ?? []).includes(attest)).filter(isMcp)).toEqual([tool]);
    const cut = new Map(graph);
    cut.set(tool, (graph.get(tool) ?? []).filter((target) => target !== attest));
    expect([...closure(cut, files.filter(isMcp))].filter(isPersonPath)).toEqual([]);
    const throughAttest = closure(graph, [attest]);
    expect(reached.filter(isPersonPath).filter((file) => !throughAttest.has(file))).toEqual([]);
    expect(reached).toContain("src/decision/decide.ts");
    expect(reached).toContain("src/decision/policy/intake.ts");
    expect(reached).toContain("src/structure/policy/intake.ts");
    expect(reached.filter((file) => isStructure(file) && !isStructurePolicy(file))).toEqual([]);
    expect(reached.filter(inDir("src/redaction"))).toEqual([]);
    expect(reached.filter(inDir("src/keys"))).toEqual([]);
    // #530: `source_store` stores through src/feeders/caller-source.ts, never through the route.
    expect(reached.filter(inDir("src/http"))).toEqual([]);
  });

  it("AT2c, D455: the approval rerun is reached from the ops wiring in src/main.ts alone, never from src/mcp/** or src/http/**", () => {
    const approvalRerun = "src/decision/policy/approval-rerun.ts";
    expect(closure(graph, files.filter(isMcp))).not.toContain(approvalRerun);
    expect(closure(graph, files.filter(inDir("src/http")))).not.toContain(approvalRerun);
    expect(files.filter((file) => (graph.get(file) ?? []).includes(approvalRerun))).toEqual(["src/main.ts"]);
  });

  it("AT2c, D458: the draw and the release of the sample are reached from the ops wiring in src/main.ts alone, never from src/mcp/** or src/http/**", () => {
    const sample = "src/decision/policy/sample.ts";
    expect(closure(graph, files.filter(isMcp))).not.toContain(sample);
    expect(closure(graph, files.filter(inDir("src/http")))).not.toContain(sample);
    expect(files.filter((file) => (graph.get(file) ?? []).includes(sample))).toEqual(["src/main.ts"]);
  });

  it("AT2c, D470: the approval rejudge is reached from the ops wiring in src/main.ts alone and writes only its own journal", () => {
    const rejudge = "src/decision/policy/quote-rejudge.ts";
    expect(closure(graph, files.filter(isMcp))).not.toContain(rejudge);
    expect(closure(graph, files.filter(inDir("src/http")))).not.toContain(rejudge);
    expect(files.filter((file) => (graph.get(file) ?? []).includes(rejudge))).toEqual(["src/main.ts"]);
    for (const table of ["quote_rejudge", "quote_rejudge_run"]) {
      expect(filesContaining(writerOf(table)).filter((file) => !isMigration(file)), table).toEqual(["src/domain/quote-rejudge.ts"]);
    }
    // S6 (D467): the rejudge lifts an exception and is no trust ground, so it writes neither `quote_supported` nor a decision.
    for (const table of ["quote_supported", "decision", "rule_version", "classification"]) {
      expect(filesContaining(writerOf(table)), table).not.toContain(rejudge);
      expect(filesContaining(writerOf(table)), table).not.toContain("src/domain/quote-rejudge.ts");
    }
  });

  it("AT2c, D479, D490, D491: the sample judge is reached from its two api routes and, for its status alone, from src/main.ts, never from MCP, writes only its judgements and never a decision, a release or a version", () => {
    const judge = "src/decision/policy/sample-judge.ts";
    expect(closure(graph, files.filter(isMcp))).not.toContain(judge);
    // D490: the two routes of the external judge are its only caller; the rest of src/http reaches it through them alone.
    // D491: src/main.ts wires its read-only status into the ops socket, by the named import judgeStatus and nothing else.
    const routes = "src/http/routes/sample-judge.ts";
    expect(files.filter((file) => (graph.get(file) ?? []).includes(judge))).toEqual([routes, "src/main.ts"]);
    const fromJudge = /import\s*(?:type\s*)?\{([^}]*)\}\s*from\s*["'][^"']*decision\/policy\/sample-judge\.js["']/g;
    const named = [...flatText("src/main.ts").matchAll(fromJudge)].flatMap((m) => (m[1] ?? "").split(",").map((name) => name.trim()).filter((name) => name !== ""));
    expect(named).toEqual(["judgeStatus"]);
    expect(files.filter((file) => (graph.get(file) ?? []).includes(routes))).toEqual(["src/http/app.ts"]);
    expect(filesContaining(writerOf("auto_sample_judgement")).filter((file) => !isMigration(file))).toEqual([judge]);
    // D490: a run's counts are read from its stored rows, so the run table of D479 keeps its rows and has no writer.
    expect(filesContaining(writerOf("auto_sample_judge_run")).filter((file) => !isMigration(file))).toEqual([]);
    for (const table of ["decision", "sample_brake_release", "rule_version", "classification", "auto_sample", "auto_sample_item"]) {
      expect(filesContaining(writerOf(table)), table).not.toContain(judge);
    }
    // Measure only: no other module but the export names the judge's tables, so neither the brake nor a decision reads them.
    expect(filesContaining(/auto_sample_judge/).filter((file) => !isMigration(file)).sort()).toEqual([judge, "src/export/export.ts"].sort());
  });

  it("AT2c, D465: the discard policy is applied from the ops wiring in src/main.ts alone; a person attests it there or on the approval page, never on MCP", () => {
    const apply = "src/decision/discard-apply.ts";
    const attest = "src/decision/discard-attest.ts";
    expect(closure(graph, files.filter(isMcp))).not.toContain(apply);
    expect(closure(graph, files.filter(isMcp))).not.toContain(attest);
    expect(closure(graph, files.filter(inDir("src/http")))).not.toContain(apply);
    expect(files.filter((file) => (graph.get(file) ?? []).includes(apply))).toEqual(["src/main.ts"]);
    expect(files.filter((file) => (graph.get(file) ?? []).includes(attest)).sort()).toEqual(["src/approval/discard-routes.ts", "src/main.ts"]);
    // D480: the standing policy is wired in src/main.ts; a person attests or revokes it there (ops, CLI) or on the
    // approval page (S6), as the set-bound one; never reachable from MCP. The ops app restates its outcome type instead.
    const standing = "src/decision/standing-discard.ts";
    expect(files.filter((file) => (graph.get(file) ?? []).includes(standing)).sort()).toEqual(["src/approval/discard-routes.ts", "src/main.ts"]);
    expect(closure(graph, files.filter(isMcp))).not.toContain(standing);
    // S4: intake, settle and source refresh get the writer as a value through the memory runtime, which knows its type alone.
    expect(closure(graph, ["src/memory/runtime.ts"])).not.toContain(standing);
    expect(flatText("src/main.ts")).toMatch(/memoryRuntime\(\{[^}]*discard: standingCallDiscarder\(standingContext\)/);
    expect(graph.get(standing) ?? []).toContain("src/decision/decide.ts");
    expect(filesContaining(/\badopt\(/).filter((file) => file === standing || file === "src/decision/policy/standing-match.ts")).toEqual([]);
    // The apply rejects through decide() as the attesting person; it never adopts (invariant 12).
    expect(graph.get(apply) ?? []).toContain("src/decision/decide.ts");
    expect(filesContaining(/\badopt\(/).filter((file) => file === apply || file === attest || file === "src/decision/policy/discard-match.ts")).toEqual([]);
    // #432 R1: the reserved reason is a literal of decide.ts alone (and the migration's trigger); the apply takes it from
    // there. retract.ts names it only to refuse it (R9), as it does `attest:`, since AT1b keeps it away from decide.ts.
    expect(filesContaining(/(?<!startsWith\()["'`]discard-policy:["'`]/).filter((file) => !isMigration(file))).toEqual(["src/decision/decide.ts"]);
    expect(filesContaining(/startsWith\("discard-policy:"\)/).filter((file) => !isMigration(file))).toEqual(["src/decision/policy/retract.ts"]);
  });

  it("AT1, D393: the expiry is reached from the tick in src/main.ts, never from src/mcp/**; the approval page only restores", () => {
    const expire = "src/decision/policy/expire.ts";
    expect(closure(graph, files.filter(isMcp))).not.toContain(expire);
    expect(files.filter((file) => (graph.get(file) ?? []).includes(expire)).sort()).toEqual(["src/approval/expired.ts", "src/main.ts"]);
    expect(filesContaining(/\bexpireProposals\(/).filter((file) => file !== expire)).toEqual(["src/main.ts"]);
    for (const table of ["proposal_expiry", "proposal_restore"]) {
      expect(filesContaining(writerOf(table)).filter((file) => !isMigration(file)), table).toEqual([expire]);
      expect(filesContaining(changerOf(table)).filter((file) => !isMigration(file)), table).toEqual([expire]);
    }
    // The replacement is written by the filing that takes the key over, in its transaction, and by nothing else.
    expect(filesContaining(writerOf("proposal_replaced")).filter((file) => !isMigration(file))).toEqual(["src/domain/kinds/proposal-port.ts"]);
    expect(filesContaining(changerOf("proposal_replaced")).filter((file) => !isMigration(file))).toEqual(["src/domain/kinds/proposal-port.ts"]);
  });

  it("AT2e: files of src/redaction/** are imported only as docs/redaction.md §6 says", () => {
    const allowed: Record<string, (file: string) => boolean> = {
      "src/redaction/targets.ts": isRedaction,
      "src/redaction/derived.ts": isRedaction,
      "src/redaction/purge.ts": isRedaction,
      "src/redaction/residue.ts": (file) => isRedaction(file) || file === "src/ops/app.ts",
      "src/redaction/redact.ts": (file) => file === "src/http/routes/redactions.ts" || isApproval(file),
      "src/redaction/replay.ts": (file) => ["src/main.ts", "src/backup/restore.ts", "src/backup/verify.ts"].includes(file),
      "src/redaction/schemas.ts": (file) => isRedaction(file) || inDir("src/http")(file) || isApproval(file),
      "src/redaction/preview.ts": isRedaction,
    };
    for (const file of files.filter(isRedaction)) {
      const may = allowed[file];
      expect(may, `${file} is not in the table of §6`).toBeDefined();
      const importers = files.filter((importer) => (graph.get(importer) ?? []).includes(file));
      expect(importers.filter((importer) => may?.(importer) !== true), file).toEqual([]);
    }
    expect(files.filter((file) => (graph.get(file) ?? []).includes("src/redaction/replay.ts"))).toEqual(["src/backup/restore.ts", "src/main.ts"]);
  });

  it("the service hands the mount guard to the two callers of checkedDirectory and to both ways a purge starts", () => {
    const main = flatText("src/main.ts");
    expect(main).toMatch(/runBackup\(\{[^}]*\.\.\.mounts \}\)/);
    expect(main).toMatch(/probeBackups\(\s*\{[^}]*\.\.\.mounts \}/);
    expect(main).toMatch(/const replay: ReplayDeps = \{[^}]*\.\.\.mounts \}/);
    expect(main).toMatch(/backup: \{ lock, run, \.\.\.mounts \}/);
    expect(flatText("src/http/routes/redactions.ts")).toMatch(/await redact\(\s*\{[^\n]*mountGuard: deps\.backup\.mountGuard/);
    expect(filesContaining(/\bcheckedDirectory\(/).sort()).toEqual(["src/backup/directory.ts", "src/backup/probe.ts", "src/backup/run.ts"]);
  });

  it("AT3: tombstones, their seal and the journal have their writers only (docs/redaction.md §6)", () => {
    expect(filesContaining(writerOf("redaction")).filter((file) => !isMigration(file)).sort()).toEqual(["src/redaction/redact.ts", "src/redaction/replay.ts"]);
    // the generator holds the text of the apply trigger, the export names the table it reads (section 8)
    expect(filesContaining(/\bredaction_seal\b/i).filter((file) => !isMigration(file))).toEqual(["src/db/redaction-columns.ts", "src/export/export.ts"]);
    expect(filesContaining(changerOf("redaction_seal")).filter((file) => !isMigration(file))).toEqual(["src/db/redaction-columns.ts"]);
    expect(flatText("src/db/ops-store.ts")).toMatch(/INSERT INTO redaction_log/);
    for (const table of ["redaction_log", "redaction_purge", "redaction_foreign_scrub", "scope_key"]) {
      expect(filesContaining(new RegExp(`\\b${table}\\b`, "i")).filter((file) => !isMigration(file) && file !== "src/db/ops-store.ts"), table).toEqual([]);
    }
  });

  it("AT8: age-encryption is imported only by src/keys/age.ts", () => {
    expect(filesContaining(/from "age-encryption"/)).toEqual(["src/keys/age.ts"]);
  });

  it("src/keys/** is imported only by backup, the export route, ops and the wiring (docs/redaction.md section 6)", () => {
    const importers = files.filter((file) => !inDir("src/keys")(file) && (graph.get(file) ?? []).some(inDir("src/keys")));
    const allowed = (file: string): boolean => inDir("src/backup")(file) || inDir("src/ops")(file) || file === "src/http/routes/export.ts" || file === "src/main.ts";
    expect(importers.filter((file) => !allowed(file))).toEqual([]);
    expect(importers).toContain("src/http/routes/export.ts");
  });

  it("the import closure of src/sealed/** holds no file of src/keys/**, so MCP may import it under AT1 (§16.2, D422)", () => {
    const sealed = files.filter(inDir("src/sealed"));
    expect(sealed).toContain("src/sealed/blob-structure.ts");
    expect(sealed).toContain("src/sealed/operation.ts");
    expect([...closure(graph, sealed)].filter(inDir("src/keys"))).toEqual([]);
  });

  it("AT-S3: the holder's closure holds no src/db/**, src/http/**, src/keys/** and no src/sealed/store.ts; only the CLI imports it (§16.14 4d-2)", () => {
    const holder = files.filter(inDir("src/holder"));
    expect(holder).toContain("src/holder/state.ts");
    const reached = [...closure(graph, holder)];
    expect(reached.filter((file) => inDir("src/db")(file) || inDir("src/http")(file) || inDir("src/keys")(file) || file === "src/sealed/store.ts")).toEqual([]);
    const importers = files.filter((file) => !inDir("src/holder")(file) && (graph.get(file) ?? []).some(inDir("src/holder")));
    expect(importers).toEqual(["src/ops/cli-holder.ts"]);
  });

  it("AT-S1: the sealed store and the encryption stay out of the closure of search, extraction and export (§16.13 3b)", () => {
    expect(files).toContain("src/sealed/store.ts");
    const readers = files.filter((file) => inDir("src/search")(file) || inDir("src/extraction")(file) || inDir("src/export")(file));
    const reached = [...closure(graph, readers)];
    expect(reached.filter((file) => file === "src/sealed/store.ts" || file === "src/keys/age.ts")).toEqual([]);
  });

  it("AT1c: the closure of src/structure/policy/** stays out of the person path, approval, http and mcp", () => {
    const reached = [...closure(graph, files.filter(isStructurePolicy))];
    const allowedDecision = new Set(["src/decision/policy/secrets.ts", "src/decision/policy/ruleset.ts"]);
    const forbidden = (file: string): boolean =>
      (isStructure(file) && !isStructurePolicy(file)) ||
      (isDecision(file) && !allowedDecision.has(file)) ||
      isApproval(file) ||
      inDir("src/http")(file) ||
      isMcp(file);
    expect(reached.filter(forbidden)).toEqual([]);
  });

  it("AT2: src/decision/** outside policy/ is imported only by the decision route, the state port, src/approval/**, for attest.ts alone the ops app and rule_attest, and for the discard policy src/main.ts", () => {
    const importers = files.filter((file) => !isDecision(file) && (graph.get(file) ?? []).some(isPersonPath));
    // docs/memory.md §3: a state changes only on the decision path, through EntryStatePort. Its writer
    // changes only the owner fields of `details` and writes no decision, so it confirms nothing
    // (test/memory/kinds/state-port.test.ts).
    // §17.6 V3b: the ops socket confirms on use through attest() alone, never decide() directly (§17.9 S1).
    // §17.6 V3c: so does rule_attest, after the person's own answer in the client (AT1).
    // §17.6a: so does the answer to an ask from a front end, through answerAsk() alone.
    const stateWriters = new Set(["src/http/routes/asks.ts", "src/http/routes/decision.ts", "src/domain/kinds/state-port.ts", "src/ops/app.ts", "src/mcp/tools/rule-attest.ts"]);
    // D465: the composition root wires the discard policy (its attestation and its apply) and nothing else of the person path.
    expect((graph.get("src/main.ts") ?? []).filter(isPersonPath).sort()).toEqual(["src/decision/discard-apply.ts", "src/decision/discard-attest.ts", "src/decision/standing-discard.ts"]);
    expect(importers.filter((file) => !stateWriters.has(file) && !isApproval(file) && file !== "src/main.ts")).toEqual([]);
    expect(importers).toContain("src/http/routes/decision.ts");
    expect((graph.get("src/http/routes/asks.ts") ?? []).filter(isPersonPath)).toEqual(["src/decision/answer-ask.ts"]);
    for (const attester of ["src/ops/app.ts", "src/mcp/tools/rule-attest.ts"]) {
      expect((graph.get(attester) ?? []).filter(isPersonPath), attester).toEqual(["src/decision/attest.ts"]);
    }
  });

  it("§17.9 S1: src/trust/** imports nothing of src/decision/**; the decision path calls in, never out", () => {
    const trust = files.filter(inDir("src/trust"));
    expect(trust).toContain("src/trust/asks.ts");
    expect(trust.filter((file) => (graph.get(file) ?? []).some(isDecision))).toEqual([]);
  });

  it("AT2c: src/decision/policy/** is imported only by the proposal and retract surfaces and src/approval/**", () => {
    const allowed = new Set([
      "src/http/routes/proposals.ts",
      "src/http/routes/retract.ts",
      // #530: the store path `POST /v1/sources` and `source_store` share, outside src/http/** so src/mcp/** reaches it.
      "src/feeders/caller-source.ts",
      // D490: the external sample judge's fetch and delivery, which measure only (AT2c, D479).
      "src/http/routes/sample-judge.ts",
      "src/feeders/ingest.ts",
      "src/mcp/tools/propose-rule.ts",
      "src/mcp/tools/rule-retract.ts",
      // architecture.md §17.6 (V3a-1, S1): an ask's reason passes the same secret scan as rule_retract before it is stored.
      "src/mcp/tools/rule-ask-operator.ts",
      // docs/memory.md §12: ProposalPort is the proposal surface of extraction and agents, and the
      // judge's window passes the same secret scan before any text leaves the server.
      "src/domain/kinds/proposal-port.ts",
      "src/domain/kinds/support-window.ts",
      // D406: stage c scans each passage with the same patterns before page text leaves for the judge.
      "src/search/rerank/stage-c.ts",
      // D406, stages-b-c.md §18.3: under the measurement's probe each candidate text passes the same scan before it leaves.
      "src/search/rerank/candidate-text.ts",
      // Package 7: the composition root builds the proposal port with its intake context and the ruleset.
      "src/memory/runtime.ts",
      // D393: the composition root runs the expiry tick, the only caller of expireProposals.
      "src/main.ts",
      // D465: the discard policy's attestation and apply read its matching, a reader of the classification.
      "src/decision/discard-attest.ts",
      "src/decision/discard-apply.ts",
      // D480: the standing policy's writer reads its matching and the classification it is handed.
      "src/decision/standing-discard.ts",
    ]);
    const importers = files.filter((file) => !isPolicy(file) && (graph.get(file) ?? []).some(isPolicy));
    for (const discard of ["src/decision/discard-attest.ts", "src/decision/discard-apply.ts"]) {
      expect((graph.get(discard) ?? []).filter(isPolicy), discard).toEqual(["src/decision/policy/discard-match.ts"]);
    }
    expect((graph.get("src/decision/standing-discard.ts") ?? []).filter(isPolicy).sort()).toEqual([
      "src/decision/policy/classify.ts",
      "src/decision/policy/duplicate-original.ts",
      "src/decision/policy/standing-match.ts",
      // S4: a call's discard reads the proposal again as FOLLOWED (`followedRow`).
      "src/decision/policy/trust-refresh.ts",
    ]);
    // Structure's classifier reuses the pure secret scan only (AT1c); D434 (16.8 "note scanned"): the note of a sealed
    // operation passes the same scan, so `src/sealed/operations.ts` may reach `secrets.ts` and its ruleset, nothing else.
    const sealedOperations = "src/sealed/operations.ts";
    const allowedDecision = new Set(["src/decision/policy/secrets.ts", "src/decision/policy/ruleset.ts"]);
    expect((graph.get(sealedOperations) ?? []).filter(isPolicy)).toEqual(["src/decision/policy/secrets.ts"]);
    expect([...closure(graph, [sealedOperations])].filter((file) => isDecision(file) && !allowedDecision.has(file))).toEqual([]);
    expect(importers.filter((file) => file !== sealedOperations && !allowed.has(file) && !isApproval(file) && !isStructurePolicy(file))).toEqual([]);
    expect(importers).toEqual(expect.arrayContaining(["src/feeders/caller-source.ts", "src/domain/kinds/proposal-port.ts"]));
    // Package 7: both agent surfaces reach intake through the proposal port, which adds the hold of quote support.
    for (const surface of ["src/http/routes/proposals.ts", "src/mcp/tools/propose-rule.ts"]) {
      expect(graph.get(surface) ?? [], surface).toContain("src/domain/kinds/proposal-port.ts");
    }
    // #530: the route stores through caller-source.ts, which `source_store` shares, and no longer imports the policy.
    expect((graph.get("src/http/routes/sources.ts") ?? []).filter(isPolicy)).toEqual([]);
    for (const surface of ["src/feeders/caller-source.ts", "src/feeders/ingest.ts"]) {
      expect((graph.get(surface) ?? []).filter(isPolicy), surface).toEqual(files.includes(surface) ? ["src/decision/policy/source-refresh.ts"] : []);
    }
  });

  it("AT2f, docs/feeders.md §19: the named import storeSource occurs only in src/decision/policy/source-refresh.ts", () => {
    const importsStoreSource = /import\s*\{[^}]*\bstoreSource\b[^}]*\}\s*from\s*["'][^"']*domain\/sources\.js["']/;
    expect(filesContaining(importsStoreSource)).toEqual(["src/decision/policy/source-refresh.ts"]);
    expect(importsStoreSource.test('import { recordSourceEvent, storeSource } from "../../domain/sources.js"')).toBe(true);
    expect(importsStoreSource.test('import { recordSourceEvent } from "../../domain/sources.js"')).toBe(false);
  });

  it("AT2d: the named import propose of src/domain/proposals.ts occurs only in src/decision/policy/intake.ts", () => {
    const importsPropose = /import\s*\{[^}]*\bpropose\b[^}]*\}\s*from\s*["'][^"']*domain\/proposals\.js["']/;
    expect(filesContaining(importsPropose)).toEqual(["src/decision/policy/intake.ts"]);
    expect(importsPropose.test('import { listProposals, propose } from "../../domain/proposals.js"')).toBe(true);
    expect(importsPropose.test('import { proposeRule } from "../../domain/proposals.js"')).toBe(false);
  });

  it("AT2b: src/structure/** outside policy/ is imported only by the structure route and src/approval/**", () => {
    expect(files).toContain("src/structure/review.ts");
    const personPath = (file: string): boolean => isStructure(file) && !isStructurePolicy(file);
    const importers = files.filter((file) => !isStructure(file) && (graph.get(file) ?? []).some(personPath));
    expect(importers.filter((file) => file !== "src/http/routes/structure.ts" && !isApproval(file))).toEqual([]);
    expect(importers).toContain("src/http/routes/structure.ts");
  });

  it("AT2e: src/structure/policy/** is imported from outside only by the structure surfaces and src/approval/**", () => {
    const allowed = new Set([
      "src/mcp/tools/entity-write.ts",
      "src/mcp/tools/link-tools.ts",
      "src/http/routes/entities.ts",
      "src/http/routes/links.ts",
      "src/http/routes/structure.ts",
      // Package identity: IdentityPort.ensure creates entities through the intake (D302), and a confirmed
      // rule releases the links that waited for it (D309).
      "src/identity/service.ts",
      "src/decision/decide.ts",
      // Package 7: the composition root binds releaseLinksAt for adoptions without a person and runs askHeld.
      "src/memory/runtime.ts",
    ]);
    const importers = files.filter((file) => !isStructure(file) && (graph.get(file) ?? []).some(isStructurePolicy));
    expect(importers.filter((file) => !allowed.has(file) && !isApproval(file))).toEqual([]);
    expect(importers).toEqual(expect.arrayContaining(["src/mcp/tools/entity-write.ts", "src/http/routes/links.ts"]));
  });

  it("AT2f: the named graph writers are imported only by the structure intake", () => {
    const importsWriter = /import\s*\{[^}]*\b(?:createEntity|moveEntity|updateEntity|proposeLink)\b[^}]*\}\s*from\s*["'][^"']*graph\/(?:entities|links)\.js["']/;
    expect(filesContaining(importsWriter)).toEqual(["src/structure/policy/intake.ts"]);
    expect(importsWriter.test('import { listLinks, proposeLink } from "../../graph/links.js"')).toBe(true);
    expect(importsWriter.test('import { listLinks } from "../../graph/links.js"')).toBe(false);
  });

  it("AT2g: intakeProposalLink, the link intake without a number (D416), is imported only by the memory runtime", () => {
    const importsIntake = /import\s*\{[^}]*\bintakeProposalLink\b[^}]*\}\s*from\s*["'][^"']*structure\/policy\/intake\.js["']/;
    expect(filesContaining(importsIntake)).toEqual(["src/memory/runtime.ts"]);
    expect(importsIntake.test('import { intakeLink, intakeProposalLink } from "../structure/policy/intake.js"')).toBe(true);
    expect(importsIntake.test('import { intakeLink } from "../structure/policy/intake.js"')).toBe(false);
  });

  it("AT3: structure adoption and move requests have their writers (docs/structure-adoption.md §10)", () => {
    for (const table of ["structure_classification", "structure_adoption"]) {
      expect(filesContaining(writerOf(table)).filter((f) => !f.includes("/migrations/"))).toEqual(["src/structure/policy/adopt.ts"]);
    }
    expect(filesContaining(writerOf("move_request")).filter((f) => !f.includes("/migrations/"))).toEqual(["src/structure/policy/requests.ts"]);
    expect(filesContaining(writerOf("move_request_member")).filter((f) => !f.includes("/migrations/"))).toEqual(["src/structure/policy/requests.ts"]);
    expect(filesContaining(changerOf("move_request")).filter((f) => !f.includes("/migrations/")).sort()).toEqual([
      "src/structure/move-requests.ts",
      "src/structure/policy/requests.ts",
    ]);
  });

  it("AT8: no MCP tool, prompt or tool input can name an adoption or a mode", () => {
    const sources = files.filter(inDir("src/mcp/tools")).map(flatText).join("\n");
    expect(sources).not.toMatch(/\b(?:adopt|adoption|mode)\s*:\s*z\./);
    expect(flatText("src/graph/schemas.ts")).not.toMatch(/\b(?:adopt|adoption|mode)\s*:/);
  });

  it("AT6b: src/structure/policy/** writes no entity_version, review or link", () => {
    for (const table of ["entity_version", "review", "link"]) {
      expect(filesContaining(writerOf(table)).filter(isStructurePolicy), table).toEqual([]);
    }
  });

  it("AT3: graph rows are written only by their writers (docs/graph.md §4)", () => {
    const graphEntities = "src/graph/entities.ts";
    const versionWriters = filesContaining(writerOf("entity_version"));
    expect(versionWriters.filter((file) => file !== graphEntities && !isStructure(file))).toEqual([]);
    expect(versionWriters).toEqual(expect.arrayContaining([graphEntities, "src/structure/review.ts"]));
    expect(flatText(graphEntities)).toMatch(/INSERT INTO entity_version \([^)]*\) VALUES \([^)]*'unconfirmed'[^)]*'create'/);
    // The graph writer never names the approval channel or a person-only change kind in its inserts.
    expect(flatText(graphEntities)).not.toMatch(/'approval'|'confirm'|'revert'|'archive'/);

    expect(filesContaining(writerOf("entity")).filter((file) => file !== graphEntities)).toEqual([]);
    // Migration 0038 copies the rows back into the rebuilt table (D416); no code path writes links there.
    const linkWriters = filesContaining(writerOf("link")).filter((file) => !file.includes("/migrations/"));
    expect(linkWriters).toEqual(["src/graph/links.ts"]);
    expect(flatText("src/graph/links.ts")).toMatch(/'proposed'/);
    expect(flatText("src/graph/links.ts")).toMatch(/'deterministic'/);
    expect(filesContaining(writerOf("review")).filter((file) => !isStructure(file))).toEqual([]);
    expect(filesContaining(writerOf("review"))).toContain("src/structure/review.ts");
  });

  it("AT3: rule_version and decision rows and rejected_fts are written only where the contract allows", () => {
    const adopt = "src/decision/policy/adopt.ts";
    const retract = "src/decision/policy/retract.ts";
    const refresh = "src/decision/policy/source-refresh.ts";
    // architecture.md §17.5 (V7c): the trust follow-up writes a proposed copy, `rule_version_trust_refresh` checks it.
    const trustRefresh = "src/decision/policy/trust-refresh.ts";
    // 0012 rebuilds the table to widen `kind`, copying every row as it is.
    const versionAllowed = new Set(["src/domain/proposals.ts", "src/decision/decide.ts", adopt, retract, refresh, trustRefresh, "src/db/migrations/scope/0012-kinds.ts"]);
    const versionWriters = filesContaining(writerOf("rule_version"));
    expect(versionWriters.filter((file) => !versionAllowed.has(file))).toEqual([]);
    expect(versionWriters).toEqual(expect.arrayContaining(["src/domain/proposals.ts", "src/decision/decide.ts", adopt]));
    expect(flatText("src/domain/proposals.ts")).toMatch(/INSERT INTO rule_version \([^)]*\) VALUES \([^)]*'proposed'/);
    expect(flatText(adopt)).toMatch(/INSERT INTO rule_version \([^)]*\) SELECT [^;`]*'confirmed'/);
    expect(versionWriters).toContain(retract);
    expect(flatText(retract)).toMatch(/INSERT INTO rule_version \([^)]*\) SELECT [^;`]*'superseded'/);
    expect(versionWriters).toContain(refresh);
    expect(filesContaining(writerOf("decision"))).not.toContain(refresh);
    // The copy names its reason as a parameter typed to the two marks of 0062 and 0066 (`CopyReason`).
    expect(flatText(trustRefresh)).toMatch(/INSERT INTO rule_version \([^)]*\) SELECT [^;`]*'proposed', \?/);
    expect(flatText(trustRefresh)).toMatch(/type CopyReason = "trust-refresh:reclassify" \| "policy-rerun:reclassify";/);
    expect(filesContaining(writerOf("decision"))).not.toContain(trustRefresh);
    // approval-modes.md §2, third exception (D455): only the approval rerun asks for its mark and writes its journal.
    const approvalRerun = "src/decision/policy/approval-rerun.ts";
    expect(filesContaining(/policy-rerun:reclassify/).filter((file) => !isMigration(file))).toEqual([approvalRerun, trustRefresh]);
    expect(flatText(approvalRerun)).toMatch(/const RERUN_REASON = "policy-rerun:reclassify";/);
    for (const table of ["approval_rerun", "approval_rerun_adoption"]) {
      expect(filesContaining(writerOf(table)).filter((file) => !isMigration(file)), table).toEqual([approvalRerun]);
    }
    expect(filesContaining(writerOf("rule_version"))).not.toContain(approvalRerun);
    expect(filesContaining(writerOf("decision"))).not.toContain(approvalRerun);
    // D458: only the sample writes its draws and the releases of the brake, and it writes no decision.
    const sampleWriter = "src/decision/policy/sample.ts";
    for (const table of ["auto_sample", "auto_sample_item", "sample_brake_release"]) {
      expect(filesContaining(writerOf(table)).filter((file) => !isMigration(file)), table).toEqual([sampleWriter]);
    }
    expect(filesContaining(writerOf("decision"))).not.toContain(sampleWriter);
    // D465: the person's writer of the policy, its attestation and revocation; the apply's journal; neither writes a
    // decision or a version itself (the apply rejects through decide()).
    const discardAttest = "src/decision/discard-attest.ts";
    const discardApply = "src/decision/discard-apply.ts";
    for (const table of ["discard_policy", "discard_policy_withdrawal", "discard_policy_attestation", "discard_policy_member", "discard_policy_revocation"]) {
      expect(filesContaining(changerOf(table)).filter((file) => !isMigration(file)), table).toEqual([discardAttest]);
    }
    for (const table of ["discard_policy_run", "discard_policy_rejection"]) {
      expect(filesContaining(changerOf(table)).filter((file) => !isMigration(file)), table).toEqual([discardApply]);
    }
    // D480: the standing policy, its revocation and its journal have one writer, which rejects through decide() too.
    const standing = "src/decision/standing-discard.ts";
    for (const table of ["standing_discard_policy", "standing_discard_revocation", "standing_discard_rejection"]) {
      expect(filesContaining(changerOf(table)).filter((file) => !isMigration(file)), table).toEqual([standing]);
    }
    for (const writer of [discardAttest, discardApply, standing, "src/decision/policy/discard-match.ts", "src/decision/policy/standing-match.ts"]) {
      expect(filesContaining(writerOf("decision")), writer).not.toContain(writer);
      expect(filesContaining(writerOf("rule_version")), writer).not.toContain(writer);
    }

    const decisionAllowed = new Set(["src/decision/decide.ts", adopt, retract]);
    expect(filesContaining(writerOf("decision")).filter((file) => !decisionAllowed.has(file) && !isMigration(file))).toEqual([]);
    expect(flatText(adopt)).toMatch(/INSERT INTO decision \([^)]*\) VALUES \([^)]*'auto'/);
    expect(flatText(retract)).toMatch(/INSERT INTO decision \([^)]*\) VALUES \([^)]*'retract'/);
    expect(filesContaining(writerOf("rejected_fts")).filter(isPolicy)).toEqual([]);

    const outside = (file: string): boolean => !isDecision(file) && !isMigration(file);
    expect(filesContaining(writerOf("rejected_fts")).filter(outside)).toEqual(["src/redaction/derived.ts"]);
    // Stricter than the writer pattern: elsewhere rejected_fts is not even read; residue only counts its rows.
    expect(filesContaining(/rejected_fts/i).filter(outside).sort()).toEqual(["src/redaction/derived.ts", "src/redaction/residue.ts"]);
  });

  it("AT3 self-test: the writer pattern catches every insert form and nothing else", () => {
    for (const table of ["rule_version", "decision", "rejected_fts"]) {
      const writer = writerOf(table);
      for (const sql of [
        `INSERT INTO ${table} (a) VALUES (1)`,
        `insert or replace into ${table} (a) values (1)`,
        `INSERT OR IGNORE INTO "${table}" (a) VALUES (1)`,
        `REPLACE INTO \`${table}\` (a) VALUES (1)`,
        `INSERT INTO [${table}] (a) VALUES (1)`,
      ]) {
        expect(writer.test(sql), sql).toBe(true);
      }
      for (const sql of [`SELECT * FROM ${table}`, `INSERT INTO ${table}_archive (a) VALUES (1)`, `INSERT INTO x${table} (a) VALUES (1)`]) {
        expect(writer.test(sql), sql).toBe(false);
      }
    }
  });

  it("AT4: no registered MCP tool or prompt name confirms, rejects, revokes, reviews, decides, approves, archives, reverts or redacts", () => {
    const names = sourceFiles().filter(isMcp).flatMap(registeredToolNames);
    expect(names.filter((name) => /confirm|reject|revoke|review|decide|approve|archive|revert|redact|erase|purge|tombstone/.test(name))).toEqual([]);
  });

  it("AT7: the ops app registers no route for a redaction", () => {
    const { app } = opsFixture();
    expect(app.routes.length).toBeGreaterThan(5);
    expect(app.routes.filter((route) => route.path.includes("redact")).map((route) => route.path)).toEqual([]);
  });

  it("AT5: entity_closure and entity_fts are changed only by their writers and migrations", () => {
    const own = (writer: string) => (file: string): boolean => file !== writer && !isMigration(file);
    expect(filesContaining(changerOf("entity_closure")).filter(own("src/graph/closure.ts"))).toEqual([]);
    expect(filesContaining(changerOf("entity_fts")).filter(own("src/graph/fts.ts"))).toEqual([]);
    expect(filesContaining(changerOf("entity_closure"))).toContain("src/graph/closure.ts");
    expect(filesContaining(changerOf("entity_fts"))).toContain("src/graph/fts.ts");
  });

  it("AT5 self-test: the change pattern catches insert, update and delete and nothing else", () => {
    const changer = changerOf("entity_closure");
    for (const sql of [
      "INSERT INTO entity_closure (a) VALUES (1)",
      "insert or ignore into entity_closure (a) values (1)",
      "UPDATE entity_closure SET depth = 1",
      "update or replace \"entity_closure\" set depth = 1",
      "DELETE FROM [entity_closure] WHERE 1",
      "REPLACE INTO entity_closure (a) VALUES (1)",
    ]) {
      expect(changer.test(sql), sql).toBe(true);
    }
    for (const sql of ["SELECT * FROM entity_closure", "DELETE FROM entity_closure_old", "UPDATE xentity_closure SET a = 1"]) {
      expect(changer.test(sql), sql).toBe(false);
    }
  });

  it("AT3: source_auth, classification and secret_finding rows have one writer each (docs/approval-modes.md §7.2)", () => {
    expect(filesContaining(writerOf("source_auth")).filter((file) => !isMigration(file))).toEqual(["src/domain/sources.ts"]);
    expect(filesContaining(writerOf("classification")).filter((file) => !isMigration(file))).toEqual(["src/decision/policy/intake.ts"]);
    expect(filesContaining(writerOf("secret_finding")).filter((file) => !isMigration(file))).toEqual(["src/decision/policy/intake.ts"]);
  });

  it("AT3, docs/feeders.md §5.9: source versions, participants, lanes and source events have one writer", () => {
    for (const table of ["source_version", "source_version_segment", "source_version_attachment", "source_participant", "source_lane", "source_event"]) {
      expect(filesContaining(writerOf(table)).filter((file) => !isMigration(file)), table).toEqual(["src/domain/sources.ts"]);
    }
    expect(filesContaining(writerOf("rule_source_check")).filter((file) => !isMigration(file))).toEqual(["src/decision/policy/source-refresh.ts", "src/domain/proposals.ts"]);
  });

  it("AT3, architecture.md §17.5: quote_supported has one writer, and only the judge's settle calls it", () => {
    expect(filesContaining(writerOf("quote_supported")).filter((file) => !isMigration(file))).toEqual(["src/trust/supported.ts"]);
    const importsRecordSupported = /import\s*\{[^}]*\brecordSupported\b[^}]*\}\s*from\s*["'][^"']*trust\/supported\.js["']/;
    expect(filesContaining(importsRecordSupported)).toEqual(["src/domain/kinds/proposal-port.ts"]);
  });

  it("AT3, architecture.md §17.4: corroboration_check has one writer, and only the trust follow-up calls it", () => {
    expect(filesContaining(writerOf("corroboration_check")).filter((file) => !isMigration(file))).toEqual(["src/decision/policy/independence.ts"]);
    const importsRecord = /import\s*\{[^}]*\brecordIndependence\b[^}]*\}\s*from\s*["'][^"']*independence\.js["']/;
    expect(filesContaining(importsRecord)).toEqual(["src/decision/policy/trust-refresh.ts"]);
  });

  it("AT3, architecture.md §17.3: source_sighting has one writer, and only the feeder store path calls it", () => {
    expect(filesContaining(writerOf("source_sighting")).filter((file) => !isMigration(file))).toEqual(["src/trust/sightings.ts"]);
    const importsRecordSighting = /import\s*\{[^}]*\brecordSighting\b[^}]*\}\s*from\s*["'][^"']*trust\/sightings\.js["']/;
    expect(filesContaining(importsRecordSighting)).toEqual(["src/feeders/ingest.ts"]);
    expect(importsRecordSighting.test('import { recordSighting, type Sighting } from "../trust/sightings.js"')).toBe(true);
    expect(importsRecordSighting.test('import type { Sighting } from "../trust/sightings.js"')).toBe(false);
    // Only a mail feeder names a sighting: the copy sighting and a store with `sighting` stay under src/feeders/.
    // Long form, or the shorthand closing an object literal (`{ sighting }`, `{ scope, sighting }`); a shorthand in the
    // middle cannot be told from a function argument by a pattern.
    const namesSighting = /\brecordCopySighting\b|\bsighting\s*:\s*\{|\{\s*sighting\s*:|[{,]\s*sighting\s*\}/;
    expect(["{ scope, sighting }", "{ sighting }", "{ ...x, sighting }", "{ sighting: { mailbox } }", "{ sighting: forged }", "{ sighting: sightingOf(x) }"].every((code) => namesSighting.test(code))).toBe(true);
    expect(filesContaining(namesSighting).filter((file) => !file.startsWith("src/feeders/"))).toEqual([]);
    expect(filesContaining(namesSighting)).toEqual(expect.arrayContaining(["src/feeders/graph-delegated.ts", "src/feeders/graph-worker.ts", "src/feeders/gmail/runner.ts", "src/feeders/imap/runner.ts"]));
  });

  it("AT3, docs/feeders.md §19: the mark feeder-refresh@ occurs only in migrations and in source-refresh", () => {
    expect(filesContaining(/feeder-refresh@/).filter((file) => !isMigration(file))).toEqual(["src/decision/policy/source-refresh.ts"]);
  });

  it("AT10, docs/feeders.md §19: source_lane only in the two source modules, migrations, the redaction registry and the export list", () => {
    expect(filesContaining(/\bsource_lane\b/).filter((file) => !isMigration(file))).toEqual(["src/db/redaction-columns.ts", "src/domain/source-read.ts", "src/domain/sources.ts", "src/export/export.ts"]);
  });

  it("AT8, docs/feeders.md §19: src/feeders/** reaches no person path, structure, approval, mcp or http; the event route no decide.ts", () => {
    const forbidden = (file: string): boolean => file === "src/decision/decide.ts" || isStructure(file) || isApproval(file) || isMcp(file) || inDir("src/http")(file);
    const roots = files.filter(inDir("src/feeders"));
    expect(roots).toEqual(expect.arrayContaining(["src/feeders/worker.ts", "src/feeders/ingest.ts", "src/feeders/watch.ts"]));
    expect([...closure(graph, roots)].filter(forbidden)).toEqual([]);
    expect([...closure(graph, ["src/http/routes/events.ts"])]).not.toContain("src/decision/decide.ts");
  });

  it("AT9, docs/feeders.md §19: the provider hosts have one client each; src/feeders/** has no bare fetch, timer or clock", () => {
    expect(filesContaining(/beta-api\.meetjamie\.ai/)).toEqual(["src/feeders/jamie-client.ts"]);
    expect(filesContaining(/graph\.microsoft\.com|login\.microsoftonline\.com/).filter((file) => file !== "src/feeders/graph-client.ts")).toEqual([]);
    const inFeeders = (pattern: RegExp): string[] => filesContaining(pattern).filter(inDir("src/feeders"));
    expect(inFeeders(/(?<![.\w])fetch\(/)).toEqual([]);
    expect(inFeeders(/\bsetInterval\b|\bDate\.now\b|\bnew Date\(\s*\)/)).toEqual([]);
  });

  it("AT10, docs/feeders.md §19: the feeder tables only in ops-tables.ts and the migration", () => {
    expect(filesContaining(/\bfeeder_(?:job|subscription|watch|cursor)\b/).filter((file) => !isMigration(file))).toEqual(["src/feeders/ops-tables.ts"]);
  });

  it("AT11, docs/feeders.md §19: channelOf is undefined for exactly the three event paths, and their route never calls callerOf", () => {
    for (const path of ["/v1/events/jamie/a", "/v1/events/graph/a", "/v1/events/graph/a/lifecycle"]) expect(channelOf(path), path).toBeUndefined();
    for (const path of ["/v1/events", "/v1/events/", "/v1/events/jamie", "/v1/events/jamie/a/b", "/v1/events/graph", "/v1/events/graph/a/b", "/v1/events/graph/a/lifecycle/b", "/v1/events/other/a"]) {
      expect(channelOf(path), path).toBe("api");
    }
    expect(flatText("src/http/routes/events.ts")).not.toMatch(/\bcallerOf\b/);
  });

  it("AT9 self-test: the patterns catch a bare fetch and a clock, and not an injected fetch or a parsed date", () => {
    expect(/(?<![.\w])fetch\(/.test("await fetch(url)")).toBe(true);
    expect(/(?<![.\w])fetch\(/.test("deps.fetch(url)")).toBe(false);
    expect(/\bnew Date\(\s*\)/.test("new Date( )")).toBe(true);
    expect(/\bnew Date\(\s*\)/.test("new Date(at)")).toBe(false);
  });

  it("AT6, docs/feeders.md §19: the CLI reaches of src/feeders/** only the two pure parsers, and those only schema modules", () => {
    const staticGraph = staticImportGraph();
    const cliRoots = files.filter(isCliFile);
    const reached = [...closure(staticGraph, cliRoots)];
    expect(reached.filter(inDir("src/feeders")).sort()).toEqual(["src/feeders/jamie-transcript.ts", "src/feeders/mail-parse.ts"]);
    const parsers = [...closure(staticGraph, ["src/feeders/jamie-transcript.ts", "src/feeders/mail-parse.ts"])].filter((file) => !file.startsWith("src/feeders/"));
    const schemaModules = /^src\/(?:config\/(?:approval|channels|delegate|errors|feeders|file|lexical|memory\/\w+|scope-name|sealed)|domain\/(?:ids|schemas|source-schemas|time)|graph\/(?:config|ids)|search\/lexical\/options|security\/combining|text\/skeleton)\.ts$/;
    expect(parsers.filter((file) => !schemaModules.test(file))).toEqual([]);
    expect(CLI_ROUTES.feedersStatus).toEqual({ method: "GET", path: "/ops/feeders", channel: "ops" });
    expect(CLI_ROUTES.sourceRefresh).toEqual({ method: "POST", path: "/ops/sources/:scope/:id/refresh", channel: "ops" });
  });

  it("AT6: src/decision/policy/** writes no structure (entity_version, review, link)", () => {
    for (const table of ["entity_version", "review", "link"]) {
      expect(filesContaining(writerOf(table)).filter(isPolicy), table).toEqual([]);
    }
  });

  it("§14 module cut: each policy module imports only what docs/approval-modes.md §14 allows", () => {
    const policy = (name: string): string => `src/decision/policy/${name}.ts`;
    const only = (...allowed: string[]) => (target: string): boolean => allowed.includes(target);
    const classifyMay = (target: string): boolean =>
      target === "src/config/approval.ts" ||
      target === "src/db/connection.ts" ||
      inDir("src/domain")(target) ||
      // The contracts of phase 2 are leaves: limits and port types, no behaviour (docs/memory.md §12).
      inDir("src/contracts")(target) ||
      target === "src/search/duplicates.ts" ||
      target === "src/security/injection-signals.ts" ||
      target === "src/security/combining.ts" ||
      [policy("ruleset"), policy("iban"), policy("amount"), policy("digits"), policy("sender"), policy("one-off")].includes(target);
    const cut: Record<string, (target: string) => boolean> = {
      "src/text/skeleton.ts": only(),
      [policy("ruleset")]: only("src/text/skeleton.ts"),
      [policy("iban")]: only(policy("ruleset")),
      [policy("amount")]: only(policy("ruleset")),
      [policy("digits")]: only(policy("ruleset")),
      [policy("one-off")]: only(policy("ruleset")),
      [policy("secrets")]: only(policy("ruleset")),
      // D494: the mediated origin is a leaf the sender rule, the search heads and the provenance share.
      "src/domain/source-origin.ts": only(),
      [policy("sender")]: only("src/config/approval.ts", "src/domain/source-origin.ts", policy("ruleset")),
      [policy("classify")]: classifyMay,
      [policy("resolve")]: only("src/config/approval.ts", "src/domain/proposals.ts", policy("classify")),
      [policy("adopt")]: only("src/db/connection.ts", "src/db/fts.ts", "src/domain/ids.ts", "src/domain/release-links.ts", "src/search/lexical/options.ts", "src/trust/asks.ts"),
      [policy("intake")]: (target: string): boolean =>
        classifyMay(target) ||
        target === "src/log.ts" ||
        target === "src/trust/grounds.ts" ||
        // D458: row 4b reads the sample brake, a reader of the trust layer.
        target === "src/trust/sample.ts" ||
        target === "src/config/feeders.ts" ||
        [policy("classify"), policy("resolve"), policy("adopt"), policy("secrets")].includes(target),
      [policy("source-refresh")]: (target: string): boolean =>
        classifyMay(target) ||
        target === "src/log.ts" ||
        target === "src/db/fts.ts" ||
        target === "src/db/passages.ts" ||
        target === "src/graph/links.ts" ||
        target === "src/trust/sample.ts" ||
        [policy("classify"), policy("resolve"), policy("adopt"), policy("intake"), policy("secrets")].includes(target),
    };
    for (const [file, allowed] of Object.entries(cut)) {
      expect(files, file).toContain(file);
      expect((graph.get(file) ?? []).filter((target) => !allowed(target)), file).toEqual([]);
    }
  });

  it("AT1b: the closure of src/decision/policy/** stays out of the person path, structure, approval, http and mcp", () => {
    const reached = [...closure(graph, files.filter(isPolicy))];
    const forbidden = (file: string): boolean =>
      (isDecision(file) && !isPolicy(file)) || isStructure(file) || isApproval(file) || inDir("src/http")(file) || isMcp(file) || inDir("src/feeders")(file);
    expect(reached.filter(forbidden)).toEqual([]);
  });

  it("AT6: with the one edge restore → replay cut, the static closure of the CLI holds no writer and nothing of decision, structure, approval, redaction, mcp, http, auth", () => {
    const staticGraph = staticImportGraph();
    const roots = files.filter(isCliFile);
    expect(roots).toEqual(expect.arrayContaining(["src/ops/cli.ts", "src/ops/cli-run.ts", "src/ops/cli-commands.ts"]));
    for (const writer of WRITERS) expect(files, writer).toContain(writer);
    const cut = withoutReplayEdge(staticGraph);
    const reached = closure(cut, roots);
    expect(reached).toContain("src/backup/restore.ts");
    expect(reached).not.toContain("src/main.ts");
    expect(reached).not.toContain("src/redaction/replay.ts");
    expect(cliViolations(cut, roots)).toEqual([]);
  });

  it("AT6: through that edge the CLI reaches exactly the closure of replay.ts, and that closure holds no forbidden directory but redaction", () => {
    const staticGraph = staticImportGraph();
    const roots = files.filter(isCliFile);
    const withEdge = closure(staticGraph, roots);
    const without = closure(withoutReplayEdge(staticGraph), roots);
    expect([...withEdge].filter((file) => !without.has(file)).sort()).toEqual([...REPLAY_EXTRA].sort());
    const replay = [...closure(staticGraph, ["src/redaction/replay.ts"])];
    expect(replay.filter((file) => CLI_FORBIDDEN_DIRS.some((dir) => inDir(dir)(file))).every(isRedaction)).toBe(true);
    // redact.ts is the writer of new tombstones and stays out: the CLI can only replay what a journal holds.
    expect(withEdge).not.toContain("src/redaction/redact.ts");
  });

  it("AT6: the only dynamic import() in src/ops/** is ../main.js in src/ops/cli.ts", () => {
    const dynamic = files
      .filter(inDir("src/ops"))
      .flatMap((file) => dynamicImports(file).map((specifier) => `${file} → ${specifier}`));
    expect(dynamic).toEqual(["src/ops/cli.ts → ../main.js"]);
  });

  it("AT6: the CLI route table holds no decision, review, archive or approval route; the export and the release audit are its only approval-channel routes", () => {
    const routes = Object.values(CLI_ROUTES);
    expect(routes.filter((r) => CLI_FORBIDDEN_ROUTE.test(r.path)).map((r) => r.path)).toEqual([]);
    expect(routes.filter((r) => r.channel === "approval").map((r) => `${r.method} ${r.path}`)).toEqual(["GET /v1/export/:scope", "GET /v1/sealed/releases"]);
    // `GET /health` (for doctor) is the one route outside /v1/ and /ops/, and it carries no credential.
    expect(routes.filter((r) => !r.path.startsWith(r.channel === "ops" ? "/ops/" : "/v1/")).map((r) => `${r.method} ${r.path} ${r.channel}`)).toEqual(["GET /health public"]);
  });

  it("AT6: the route table is the only place in the CLI that names a request path; only cli-http.ts fetches", () => {
    const cli = files.filter(isCliFile);
    const read = (file: string): string => readFileSync(join(ROOT, file), "utf8");
    expect(cli.filter((f) => f !== "src/ops/cli-routes.ts" && /["'`]\/(v1|ops)\//.test(read(f)))).toEqual([]);
    expect(cli.filter((f) => /\bfetch\(/.test(read(f)))).toEqual(["src/ops/cli-http.ts"]);
  });

  it("AT6: no CLI command name confirms, rejects, revokes, reviews, decides, approves, archives, reverts or redacts", () => {
    expect(COMMAND_NAMES.length).toBeGreaterThan(20);
    expect(COMMAND_NAMES.filter((name) => CLI_FORBIDDEN_NAME.test(name))).toEqual([]);
  });

  it("AT6 self-test: the route and name patterns catch the decision path and nothing the CLI needs", () => {
    const caught = ["/v1/rules/:id/decision", "/v1/rules/bulk-decision", "/v1/rules/bulk-revoke", "/v1/reviews", "/v1/entities/:id/archive", "/approval", "/approval/rules/:id", "/v1/entities/:id/revert"];
    expect(caught.filter((p) => !CLI_FORBIDDEN_ROUTE.test(p))).toEqual([]);
    expect(["/v1/rules/:id", "/v1/export/:scope", "/v1/entities/:id/move", "/ops/grants/:id/disable"].filter((p) => CLI_FORBIDDEN_ROUTE.test(p))).toEqual([]);
    expect(["rule confirm", "proposals reject", "grants revoke", "entity archive", "approvals approve"].every((n) => CLI_FORBIDDEN_NAME.test(n))).toBe(true);
    expect(CLI_FORBIDDEN_NAME.test("approvals open")).toBe(false);
  });

  it("AT6 self-test: a writer or a forbidden module reached through a schema module is caught, import() is not followed", () => {
    const fake = new Map<string, string[]>([
      ["src/ops/cli-x.ts", ["src/domain/source-schemas.ts", "src/ops/doctor/checks.ts"]],
      ["src/domain/source-schemas.ts", ["src/domain/sources.ts"]],
      ["src/ops/doctor/checks.ts", ["src/auth/identity.ts", "src/graph/link-types.ts"]],
      ["src/graph/link-types.ts", []],
    ]);
    expect(cliViolations(fake, ["src/ops/cli-x.ts"])).toEqual(["src/auth/identity.ts", "src/domain/sources.ts"]);
    expect(cliViolations(new Map([["src/ops/cli.ts", []]]), ["src/ops/cli.ts"])).toEqual([]);
    expect(staticImportGraph().get("src/ops/cli.ts")).not.toContain("src/main.ts");
    expect(importGraph().get("src/ops/cli.ts")).toContain("src/main.ts");
    expect(["src/ops/cli.ts", "src/ops/cli-run.ts", "src/ops/doctor/a/b.ts"].every(isCliFile)).toBe(true);
    expect(["src/ops/app.ts", "src/ops/client.ts"].some(isCliFile)).toBe(false);
  });

  it("AT6: vec_rule is named only by the vector store, its migration and the export deny list", () => {
    const vectorStore = "src/search/semantic/vector-store.ts";
    const naming = filesContaining(/\bvec_rule\b/i).filter((file) => !isMigration(file));
    expect(naming.sort()).toEqual(["src/export/export.ts", vectorStore]);
    expect(filesContaining(changerOf("vec_rule")).filter((file) => !isMigration(file))).toEqual([vectorStore]);
    // The export only lists the table as not exported; it never reads it.
    expect(flatText("src/export/export.ts")).not.toMatch(/(FROM|JOIN)\s+vec_rule\b/i);
    expect(flatText("src/export/export.ts")).toMatch(/NOT_EXPORTED_TABLES[^;]*"vec_rule"/);
  });

  it("AT6: @huggingface/transformers is loaded only by the transformers embedder, and only dynamically", () => {
    const embedder = "src/search/semantic/transformers-embedder.ts";
    expect(filesContaining(/(?:from|import\s*\()\s*["'`]@huggingface\/transformers/)).toEqual([]);
    expect(filesContaining(/["'`]@huggingface\/transformers["'`]/)).toEqual([embedder]);
    expect(flatText(embedder)).toMatch(/await import\(PACKAGE\)/);
  });

  it("names jev-1.16.0, the model for eval/ only, in the price table of the JEV client and nowhere else in src/", () => {
    expect(filesContaining(/jev-1\.16/)).toEqual(["src/search/rerank/jev-client.ts"]);
  });

  it("AT6: api.typesafe.ai is called only by the JEV client", () => {
    expect(filesContaining(/api\.typesafe\.ai/i)).toEqual(["src/search/rerank/jev-client.ts"]);
  });

  it("no file of src/ loads itself back at run time, so a constant derived at load time never depends on the load order", () => {
    // Routes take `callerOf` and the body limits from src/http/route-context.ts and only types from app.ts.
    expect(cycles(runtimeImportGraph())).toEqual([]);
  });

  it("reads `import type` as loading nothing and `import { type X }` as loading its module", () => {
    const runtime = runtimeImportGraph();
    expect(runtime.get("src/http/routes/sealed.ts")).not.toContain("src/http/app.ts");
    expect(runtime.get("src/http/routes/sealed.ts")).toContain("src/http/route-context.ts");
    expect(staticImportGraph().get("src/http/routes/sealed.ts")).toContain("src/http/app.ts");
    expect(cycles(new Map([["a", ["b"]], ["b", ["a"]], ["c", ["c"]]]))).toEqual([["a", "b", "a"], ["c", "c"]]);
  });

  it("derives the sealed paths whatever module loads first", async () => {
    vi.resetModules();
    await import("../../src/http/routes/sealed.js");
    const { OPERATIONS_PATH } = await import("../../src/http/routes/sealed-operations.js");
    const { RELEASES_PATH } = await import("../../src/http/routes/sealed-releases.js");
    expect([OPERATIONS_PATH, RELEASES_PATH]).toEqual(["/v1/sealed/operations", "/v1/sealed/releases"]);
  });

  it("AT6: ai_usage is named only by the budget module and its migration", () => {
    expect(filesContaining(/\bai_usage\b/i).filter((file) => !isMigration(file))).toEqual(["src/search/rerank/budget.ts"]);
    expect(filesContaining(changerOf("ai_usage")).filter((file) => !isMigration(file))).toEqual(["src/search/rerank/budget.ts"]);
  });
});
