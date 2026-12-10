import { createHash } from "node:crypto";
import type { Db } from "../db/connection.js";
import { markOf } from "../domain/redacted.js";
import type { RedactedMark } from "../domain/schemas.js";
import { dayInZone, formatOffset } from "../domain/time.js";
import { formatInZone, inlineCell, quoteBlock, yamlValue } from "./format.js";
import { tarGz } from "./tar.js";

/**
 * Tables whose every row goes to history.jsonl: the append-only source of truth of the scope (0001),
 * of the graph (0002), of the approval policy (0004), the tombstones (0006) and the sealed entries (0040, D419; 0041, D421; the operations of 0046, D434; the signed days of 0048, 16.14 4e-1b; the releases and events of 0051, D442; the asks of 0052, D445, whose reason leaves with the rule it names; the sightings of 0055, §17.3, ids, a version, the feeder's mailbox, a folder and a time; the judge's kept `supported` of 0062, §17.5, ids, two versions and a time; the approval reruns of 0066 and their adoptions, D455, ids, an enum, a seq and a time; the weekly samples of 0067, their items and the brake releases, D458, ids, counts, times and the operator's own secret-scanned reason; the re-seal runs and maps of 0054, 16.19 4j-1, with every column, their statements holding ids, refs, hashes and times, never a label or a value). An allowlist, so a new table is exported
 * only after someone decided it belongs there; derived tables (indexes, closure) are rebuilt from these rows and stay out.
 */
export const EXPORTED_TABLES: readonly string[] = [
  "meta", "rule", "source", "source_segment", "source_attachment", "rule_version", "decision",
  "entity", "entity_version", "link", "review", "classification", "source_auth", "secret_finding", "structure_classification", "structure_adoption", "move_request", "move_request_member", "entity_identifier", "entity_merge", "entity_split", "entity_merge_dismissal", "proposal_expiry", "proposal_restore", "proposal_replaced",
  "source_version", "source_version_segment", "source_version_attachment", "source_participant", "source_event",
  "rule_source_check", "source_lane", "redaction", "redaction_seal",
  "sealed_recipient_set", "sealed_entry", "sealed_version", "sealed_version_subject", "sealed_blob", "sealed_blob_check", "sealed_pin_confirm",
  "sealed_operation", "sealed_operation_signature", "sealed_operation_revoke", "sealed_version_dates",
  "sealed_release", "sealed_release_outcome", "sealed_release_delivery", "sealed_event",
  "sealed_reseal_run", "sealed_reseal_run_end", "sealed_reseal_map",
  "trust_ask", "source_sighting", "quote_supported", "corroboration_check", "approval_rerun", "approval_rerun_adoption",
  "auto_sample", "auto_sample_item", "sample_brake_release", "discard_policy", "discard_policy_withdrawal", "discard_policy_attestation",
  "discard_policy_member", "discard_policy_revocation", "discard_policy_run", "discard_policy_rejection", "quote_rejudge", "quote_rejudge_run",
  "auto_sample_judgement", "auto_sample_judge_run",
  "standing_discard_policy", "standing_discard_revocation", "standing_discard_rejection",
];

/**
 * Columns of an exported table that never leave in history.jsonl. The age file of a sealed entry leaves only through
 * `groundnote sealed recovery-export` (architecture.md §16.4, O6); the export carries its hash and frame. The signed text of
 * an operation holds subject labels and the purpose note, which no tombstone reaches until PR 8 (Q16): an erased name would
 * stay in the archive, so `statement` stays out until PR 8 decides the export anew (§16.14 4b, D434). A `revoke-op` names
 * only its operation and keeps its statement, and so does a version's `SealedDates`, which holds no label, subject or value.
 * A `SealedConfirm` in `sealed_event.statement` holds a subject label as well, so it stays out on the same terms (b4), and
 * so does its `signature`, which would let anyone with the signer's public key test a guessed name against it; the
 * release tables leave with every column, their statements holding ids, refs, a blob hash, a sink and times, never a label
 * or a value (§16.17 4g-1).
 */
export const OMITTED_COLUMNS: Readonly<Record<string, readonly string[]>> = { sealed_blob: ["blob"], sealed_operation: ["statement"], sealed_event: ["statement", "signature"] };

/**
 * Tables deliberately left out: access logs, derived tables (`lex_*`, closure, vectors, knowledge pages, proposal and
 * identity keys, statement keys of 0075), work lists (structure_release, proposal_wait, relation_hold, the extraction queue and its rehash marker), the outbound log of
 * handoffs and the runner's ledger of this file; FTS is never listed. The backup keeps them; an export is the knowledge.
 */
export const NOT_EXPORTED_TABLES: readonly string[] = ["search_log", "feedback", "entity_closure", "structure_release", "lex_meta", "lex_doc", "vec_rule", "passage", "lex_passage_meta", "lex_passage_doc", "vec_passage", "source_reading", "schema_applied", "proposal_wait", "proposal_key", "identity_ensure", "relation_hold", "knowledge_page", "knowledge_page_ref", "outbound_log", "extraction_job", "extraction_claim", "extraction_usage", "extraction_entry", "extraction_rehash", "extraction_batch", "statement_key", "statement_key_mark"];

export const EXPORT_FORMAT = "groundnote-export/4";

export interface ExportFile {
  name: string;
  content: Buffer;
}

export interface ManifestFile {
  name: string;
  bytes: number;
  sha256: string;
}

export interface Manifest {
  format: typeof EXPORT_FORMAT;
  scope: string;
  exported_at: string;
  zone: string;
  schema_version: number;
  counts: Record<string, number>;
  files: ManifestFile[];
}

export interface ScopeExport {
  scope: string;
  /** INDEX.md, one `<id>.md` per rule, history.jsonl, then manifest.json. */
  files: ExportFile[];
  manifest: Manifest;
}

interface VersionRow {
  rule_id: string;
  version: number;
  kind: string;
  statement: string;
  source_id: string;
  quote: string;
  timestamp_s: number | null;
  source_link: string | null;
  said_at: string;
  speaker: string | null;
  relations: string;
  keywords: string;
  valid_from: string;
  valid_until: string | null;
  expires_on: string | null;
  supersedes: string | null;
  superseded_by: string | null;
  status: string;
  reason: string;
  changed_by: string;
  changed_at: string;
  /** JSON of the kind's stored shape, NULL for rule and note and after a tombstone (docs/memory.md §3). */
  details: string | null;
  reading: string | null;
}

interface DecisionRow {
  rule_id: string;
  version: number;
  kind: string;
  origin: "grant" | "auto";
  mode: string | null;
  decided_by: string;
  /** NULL for the policy and for a retract by a service grant. */
  decided_by_identity: string | null;
  decided_at: string;
  reason: string | null;
  new_version: number | null;
  /** The discard policy whose journal row names this rejection (D465), else NULL. */
  discard_policy: number | null;
}

export function sha256Hex(content: Buffer): string {
  return createHash("sha256").update(content).digest("hex");
}

interface TableListRow {
  schema: string;
  name: string;
  type: string;
}

/** Ordinary tables of the file (no FTS virtual or shadow tables, no `sqlite_*`), in creation order. */
export function ordinaryTables(db: Db): string[] {
  const listed = db.prepare("PRAGMA table_list").all() as TableListRow[];
  const tables = new Set(listed.filter((t) => t.schema === "main" && t.type === "table" && !t.name.startsWith("sqlite_")).map((t) => t.name));
  const ordered = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY rowid").all() as { name: string }[];
  return ordered.map((t) => t.name).filter((name) => tables.has(name));
}

/** The allowlisted tables present in this file, in creation order. */
export function exportedTables(db: Db): string[] {
  return ordinaryTables(db).filter((name) => EXPORTED_TABLES.includes(name));
}

function quoteIdentifier(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

/** Rowid tables in insertion order, WITHOUT ROWID tables by primary key. */
function rowOrder(db: Db, table: string): string {
  const sql = (db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) as { sql: string }).sql;
  if (!/without\s+rowid/i.test(sql)) return "rowid";
  const pk = (db.prepare(`PRAGMA table_info(${quoteIdentifier(table)})`).all() as { name: string; pk: number }[])
    .filter((c) => c.pk > 0)
    .sort((a, b) => a.pk - b.pk)
    .map((c) => quoteIdentifier(c.name));
  return pk.join(", ");
}

/** Every column but the omitted ones, so an omitted value is never read, in table order. */
function selectedColumns(db: Db, table: string): string {
  const omitted = OMITTED_COLUMNS[table];
  if (omitted === undefined) return "*";
  const columns = (db.prepare(`PRAGMA table_info(${quoteIdentifier(table)})`).all() as { name: string }[]).map((c) => c.name);
  return columns.filter((name) => !omitted.includes(name)).map(quoteIdentifier).join(", ");
}

function jsonCell(value: unknown): unknown {
  if (Buffer.isBuffer(value)) return { $base64: value.toString("base64") };
  if (typeof value === "bigint") return value.toString();
  return value;
}

/** Every row of every exported table, one JSON object per line: `{"table": …, "row": {…}}`. */
function history(db: Db, tables: readonly string[]): { text: string; counts: Record<string, number> } {
  const lines: string[] = [];
  const counts: Record<string, number> = {};
  for (const table of tables) {
    const rows = db.prepare(`SELECT ${selectedColumns(db, table)} FROM ${quoteIdentifier(table)} ORDER BY ${rowOrder(db, table)}`).all() as Record<string, unknown>[];
    counts[table] = rows.length;
    for (const row of rows) {
      const cells: Record<string, unknown> = {};
      for (const [column, value] of Object.entries(row)) cells[column] = jsonCell(value);
      lines.push(JSON.stringify({ table, row: cells }));
    }
  }
  return { text: lines.length === 0 ? "" : `${lines.join("\n")}\n`, counts };
}

function sourceOf(v: VersionRow): Record<string, unknown> {
  const kind = v.source_id.slice(0, v.source_id.indexOf(":"));
  return {
    kind,
    id: v.source_id,
    timestamp: v.timestamp_s === null ? null : formatOffset(v.timestamp_s),
    link: v.source_link,
  };
}

/** `policy@<ruleset> (<mode>)`, `person:<n> (<email>)`, `discard policy <n>, attested by person:<n> (<email>)` or a service grant without identity. */
function decider(d: DecisionRow): string {
  if (d.origin === "auto") return `${d.decided_by} (${d.mode ?? ""})`;
  const grant = d.decided_by_identity === null ? d.decided_by : `${d.decided_by} (${inlineCell(d.decided_by_identity)})`;
  return d.discard_policy === null ? grant : `discard policy ${String(d.discard_policy)}, attested by ${grant}`;
}

/** A redacted rule keeps its id, version and status and nothing of its content (docs/redaction.md section 8). */
function redactedRuleFile(current: VersionRow, mark: RedactedMark): string {
  const front: [string, unknown][] = [
    ["id", current.rule_id],
    ["version", current.version],
    ["status", current.status],
    ["redacted", { at: mark.at, category: mark.category }],
  ];
  return ["---", ...front.map(([key, value]) => `${key}: ${yamlValue(value)}`), "---", ""].join("\n");
}

function ruleFile(versions: readonly VersionRow[], decisions: readonly DecisionRow[], zone: string): string {
  const current = versions[versions.length - 1];
  if (current === undefined) throw new Error("rule without version");
  const confirm = decisions.filter((d) => d.kind === "confirm").at(-1);
  const review = decisions.filter((d) => d.kind === "review").at(-1);
  const adopted = decisions.filter((d) => d.kind === "confirm" || d.kind === "review").at(-1);
  const front: [string, unknown][] = [
    ["id", current.rule_id],
    ["version", current.version],
    ["kind", current.kind],
    ["status", current.status],
    ["valid_from", current.valid_from],
    ["valid_until", current.valid_until],
    ["expires_on", current.expires_on],
    ["supersedes", current.supersedes],
    ["superseded_by", current.superseded_by],
    ["said_at", current.said_at],
    ["speaker", current.speaker],
    ["relations", JSON.parse(current.relations)],
    ["keywords", JSON.parse(current.keywords)],
    // JSON values, so foreign text in them stays one escaped scalar like the statement's fields.
    ["details", current.details === null ? null : JSON.parse(current.details)],
    ["reading", current.reading === null ? null : JSON.parse(current.reading)],
    ["source", sourceOf(current)],
    ["confirmed_by", confirm?.decided_by ?? null],
    ["confirmed_at", confirm?.decided_at ?? null],
    ["last_reviewed", review?.decided_at ?? null],
    ["adoption", adopted === undefined ? null : { kind: adopted.origin === "auto" ? "auto" : "person", at: adopted.decided_at }],
    ["changed_by", current.changed_by],
    ["changed_at", current.changed_at],
  ];
  const lines = ["---", ...front.map(([key, value]) => `${key}: ${yamlValue(value)}`), "---", ""];
  lines.push(`# ${current.rule_id}`, "", "## Statement", "", quoteBlock(current.statement), "", "## Quote", "", quoteBlock(current.quote), "");
  lines.push("## History", "");
  for (const v of versions) {
    lines.push(`- Version ${String(v.version)} · ${v.status} · ${formatInZone(v.changed_at, zone)} · ${v.changed_by}`);
    lines.push(`  Reason: ${inlineCell(v.reason)}`);
  }
  for (const d of decisions) {
    const result = d.new_version === null ? "no new version" : `version ${String(d.new_version)}`;
    lines.push(
      `- Decision ${d.kind} on version ${String(d.version)} → ${result} · ${formatInZone(d.decided_at, zone)} · ${decider(d)}`,
    );
    if (d.reason !== null) lines.push(`  Reason: ${inlineCell(d.reason)}`);
  }
  lines.push("");
  return lines.join("\n");
}

const SHORT = 80;

function indexFile(scope: string, zone: string, rules: readonly VersionRow[], redacted: ReadonlyMap<string, RedactedMark>): string {
  const row = (v: VersionRow): string => {
    const mark = redacted.get(v.rule_id);
    const shortened = v.statement.length > SHORT ? `${v.statement.slice(0, SHORT)}…` : v.statement;
    const statement = mark === undefined ? shortened : `redacted (${dayInZone(new Date(mark.at), zone)}, ${mark.category})`;
    return `| [${v.rule_id}](${v.rule_id}.md) | ${v.kind} | ${v.status} | ${inlineCell(statement)} | ${formatInZone(v.changed_at, zone)} |`;
  };
  const head = ["| Id | Kind | Status | Statement | Changed |", "|---|---|---|---|---|"];
  const active = rules.filter((v) => v.status !== "rejected");
  const rejected = rules.filter((v) => v.status === "rejected");
  return [
    `# Export of scope ${scope}`,
    "",
    `Times in ${zone}. Generated from one consistent snapshot; never read back. Complete data: history.jsonl.`,
    "",
    "## Rules",
    "",
    ...(active.length === 0 ? ["None."] : [...head, ...active.map(row)]),
    "",
    "## Rejected",
    "",
    ...(rejected.length === 0 ? ["None."] : [...head, ...rejected.map(row)]),
    "",
  ].join("\n");
}

/**
 * The Markdown export of one scope file (architecture section 4.4). Runs in one read transaction,
 * so every file reflects the same state. Reusable for the live handle and for restored copies.
 */
export function buildExport(db: Db, options: { zone: string; now: Date }): ScopeExport {
  return db.transaction((): ScopeExport => {
    const meta = db.prepare("SELECT scope, schema_version FROM meta WHERE singleton = 1").get() as
      | { scope: string; schema_version: number }
      | undefined;
    if (meta === undefined) throw new Error("scope file without meta");
    const versions = db.prepare("SELECT v.* FROM rule_version v JOIN rule r ON r.id = v.rule_id ORDER BY r.seq, v.version").all() as VersionRow[];
    const decisions = db
      .prepare(
        "SELECT decision.*, (SELECT r.policy_id FROM discard_policy_rejection j JOIN discard_policy_run r ON r.id = j.run_id WHERE j.decision_id = decision.id) AS discard_policy FROM decision ORDER BY id",
      )
      .all() as DecisionRow[];
    const byRule = new Map<string, VersionRow[]>();
    for (const v of versions) byRule.set(v.rule_id, [...(byRule.get(v.rule_id) ?? []), v]);

    const files: ExportFile[] = [];
    const currents: VersionRow[] = [];
    const redacted = new Map<string, RedactedMark>();
    for (const [id, list] of byRule) {
      const current = list[list.length - 1];
      if (current === undefined) continue;
      currents.push(current);
      const mark = markOf(db, `rule/${id}`);
      if (mark !== undefined) redacted.set(id, mark);
      const own = decisions.filter((d) => d.rule_id === id);
      const text = mark === undefined ? ruleFile(list, own, options.zone) : redactedRuleFile(current, mark);
      files.push({ name: `${id}.md`, content: Buffer.from(text, "utf8") });
    }
    files.unshift({ name: "INDEX.md", content: Buffer.from(indexFile(meta.scope, options.zone, currents, redacted), "utf8") });
    const { text, counts } = history(db, exportedTables(db));
    files.push({ name: "history.jsonl", content: Buffer.from(text, "utf8") });

    const manifest: Manifest = {
      format: EXPORT_FORMAT,
      scope: meta.scope,
      exported_at: options.now.toISOString(),
      zone: options.zone,
      schema_version: meta.schema_version,
      counts,
      files: files.map((f) => ({ name: f.name, bytes: f.content.length, sha256: sha256Hex(f.content) })),
    };
    files.push({ name: "manifest.json", content: Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, "utf8") });
    return { scope: meta.scope, files, manifest };
  })();
}

/** The export as `<scope>/<file>` entries of one `.tar.gz`. */
export function exportArchive(result: ScopeExport): Buffer {
  return tarGz(
    result.files.map((f) => ({ name: `${result.scope}/${f.name}`, content: f.content })),
    new Date(result.manifest.exported_at),
  );
}
