import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { ScopeName } from "../../src/config/scope-name.js";
import type { Db } from "../../src/db/connection.js";
import { describeTarget, purgeInTransaction } from "../../src/redaction/purge.js";
import type { LexicalOptions } from "../../src/search/lexical/options.js";
import { checkPrivateDir, UseSetError } from "../../src/quality/nutzen/cases.js";
import { UseRunError } from "./instance.js";

/**
 * The server's current state of a scope for `run --stages abc` (eval/nutzen/SCHNITT.md §7.11, S1 of V-29): a frozen copy
 * knows nothing of what the server redacted, rejected or withdrew after `freeze`, and stage c sends statements and
 * passages to TypeSafe. The operator passes, per scope, the output of `groundnote-lesen bestand <scope> <seit>`; what it
 * blocks is tombstoned in the run copy before the first search, so the filters every external judge already passes
 * (`redactedIds`, `targetsSendable`, `passageForJudge`) withhold it, and cases expecting a blocked source are left out.
 */

/** A list older than this no longer stands for the server's state; one from the future comes from a wrong clock. */
export const BESTAND_MAX_AGE_S = 24 * 3600;
/** Far above a scope's ids as hashes; a larger file is refused before it is read into memory. */
export const MAX_BESTAND_BYTES = 16 * 1024 * 1024;

const LINE = /^([A-Za-z0-9_.:-]{1,200})=(\d{1,15})$/;
const HEX64 = /^[0-9a-f]{64}$/;
const BLOCKED_PREFIX = "bestand.gesperrt.";
const SCOPE_PREFIX = "bestand.bereich.";
const PRESENT_PREFIX = "bestand.vorhanden.";
const VERSION_PREFIX = "bestand.fassung.";
const HIGHEST_PREFIX = "bestand.hoechste.";

export interface Bestand {
  /** When the server wrote the list, unix seconds (`bestand.stand_utc`). */
  standUtc: number;
  /** From when the list reaches back, unix seconds (`bestand.seit_utc`); at most the copy's data state ({@link dataAtOf}). */
  seitUtc: number;
  /** SHA-256 of the scope name the server wrote the list for (`bestand.bereich.<hex>=1`). */
  scopeHash: string;
  /** What the server holds before `seit` (`bestand.anzahl.*`): a copy holding more was taken from a newer state. */
  server: Counts;
  /** `bestand.anzahl.gesperrt`: the hashes the server wrote; it must equal the hash lines read. */
  blockedCount: number;
  /**
   * SHA-256 (lower-case hex, of the UTF-8 bytes) of every blocked target in the form of `redaction.target`:
   * `rule/<rule id>` or `source/<source id>`, as the server verb hashes them; a bare id blocks nothing.
   */
  blocked: ReadonlySet<string>;
  /** `bestand.anzahl.vorhanden`: the present pairs the server wrote; it must equal the pair lines read. */
  presentCount: number;
  /**
   * The positive list (S8): SHA-256 of `rule/<id>@<rule.created_at>` for every rule and `source/<id>@<source.fetched_at>`
   * for every source the server holds, the time as its stored text. Counts can miss a restore whose new rows reuse the
   * old numbers; a pair cannot, because the creation time differs. Whatever of the copy has no pair here is withheld.
   */
  present: ReadonlySet<string>;
  /** `bestand.anzahl.fassungen`: the version pairs the server wrote; it must equal the version lines read. */
  versionCount: number;
  /**
   * The positive list of versions (S9): SHA-256 of `rule/<rule_id>#<version>@<changed_at>` for every `rule_version` row
   * and of `source/<source_id>#<version>@<fetched_at>` for every `source_version` row from version 2, the time as stored
   * text, the version decimal without leading zeros. A row pair says the rule exists; only its versions say which text.
   */
  versions: ReadonlySet<string>;
  /** `bestand.anzahl.hoechste`: the highest-version lines the server wrote; it must equal the lines read. */
  highestCount: number;
  /**
   * The server's highest version per rule and source: SHA-256 of the same pair as {@link present},
   * `rule/<id>@<rule.created_at>` or `source/<id>@<source.fetched_at>`, to the version (a source without `source_version`
   * is 1). A copy whose own highest version is lower holds an old text: the server changed it
   * after `freeze`, and only the current text may be sent (variant D, stages-b-c.md §18.5).
   */
  highest: ReadonlyMap<string, number>;
}

export const sha256Hex = (id: string): string => createHash("sha256").update(id, "utf8").digest("hex");

/** `target` in the form of `redaction.target`: `rule/<id>` or `source/<id>`. */
export const isBlocked = (bestand: Bestand, target: string): boolean => bestand.blocked.has(sha256Hex(target));

/**
 * Rules and sources created or fetched before `seit`, and the highest rule number, as the server verb counts them. rule,
 * source and decision are append-only, so an id can be missing on the server only when it went back to an older backup;
 * the list cannot name what the server no longer knows, so a copy ahead of it is refused.
 */
export interface Counts {
  rulesBefore: number;
  sourcesBefore: number;
  highestRule: number;
}

/** The scalar keys every list carries, once each. */
const REQUIRED = {
  stand: "bestand.stand_utc",
  seit: "bestand.seit_utc",
  blockedCount: "bestand.anzahl.gesperrt",
  presentCount: "bestand.anzahl.vorhanden",
  versionCount: "bestand.anzahl.fassungen",
  highestCount: "bestand.anzahl.hoechste",
  rulesBefore: "bestand.anzahl.regeln_vor_stichtag",
  sourcesBefore: "bestand.anzahl.quellen_vor_stichtag",
  highestRule: "bestand.anzahl.regel_hoechste_nummer",
} as const;
type Required = keyof typeof REQUIRED;
const REQUIRED_KEYS = new Map<string, Required>(Object.entries(REQUIRED).map(([name, key]) => [key, name as Required]));

const refused = (scope: string, why: string): UseRunError => new UseRunError("bestand-refused", `scope ${scope}: the bestand file ${why}`);

/**
 * Lines `key=number`; the keys of {@link REQUIRED} and one `bereich.<hex>` required, once each. A key under
 * `bestand.gesperrt.`, `bestand.vorhanden.`, `bestand.fassung.` or `bestand.bereich.` carries exactly 64 lower-case hex characters and the
 * value 1, one under `bestand.hoechste.` the same and a version of 1 or more, and a hash appears once: a hash the
 * server wrote in another form would block nothing, so it refuses the list instead of passing it. Null when it does not parse.
 */
export function parseBestand(text: string): Bestand | null {
  const values = new Map<Required, number>();
  let scopeHash: string | null = null;
  const blocked = new Set<string>();
  const present = new Set<string>();
  const versions = new Set<string>();
  const highest = new Map<string, number>();
  const sets = new Map<string, Set<string>>([
    [BLOCKED_PREFIX, blocked],
    [PRESENT_PREFIX, present],
    [VERSION_PREFIX, versions],
  ]);
  for (const raw of text.split("\n")) {
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    if (line === "") continue;
    const match = LINE.exec(line);
    if (match === null) return null;
    const [, key = "", value = ""] = match;
    const n = Number(value);
    const name = REQUIRED_KEYS.get(key);
    if (name !== undefined) {
      if (values.has(name)) return null;
      values.set(name, n);
      continue;
    }
    if (key.startsWith(HIGHEST_PREFIX)) {
      const hash = key.slice(HIGHEST_PREFIX.length);
      if (!HEX64.test(hash) || n < 1 || highest.has(hash)) return null;
      highest.set(hash, n);
      continue;
    }
    const prefix = [BLOCKED_PREFIX, PRESENT_PREFIX, VERSION_PREFIX, SCOPE_PREFIX].find((p) => key.startsWith(p));
    if (prefix === undefined) continue;
    const hash = key.slice(prefix.length);
    if (!HEX64.test(hash) || n !== 1) return null;
    const set = sets.get(prefix);
    if (set !== undefined) {
      if (set.has(hash)) return null;
      set.add(hash);
      continue;
    }
    if (scopeHash !== null) return null;
    scopeHash = hash;
  }
  if (scopeHash === null || values.size !== REQUIRED_KEYS.size) return null;
  const v = (name: Required): number => values.get(name) ?? 0;
  return {
    standUtc: v("stand"),
    seitUtc: v("seit"),
    scopeHash,
    server: { rulesBefore: v("rulesBefore"), sourcesBefore: v("sourcesBefore"), highestRule: v("highestRule") },
    blockedCount: v("blockedCount"),
    blocked,
    presentCount: v("presentCount"),
    present,
    versionCount: v("versionCount"),
    versions,
    highestCount: v("highestCount"),
    highest,
  };
}

/**
 * Reads and checks the list of one scope: a regular file of this user (600) in a directory of this user (700), as the
 * case file; it parses; `stand_utc` is at most {@link BESTAND_MAX_AGE_S} old and not in the future. Every refusal is
 * `bestand-refused` and names neither the path nor a value.
 */
export function readBestand(path: string, scope: string, now: Date): Bestand {
  try {
    checkPrivateDir(dirname(path), "its directory");
  } catch (error) {
    if (error instanceof UseSetError) throw refused(scope, `is unsafe: ${error.message}`);
    throw error;
  }
  const bestand = parseBestand(readPrivate(path, scope));
  if (bestand === null) throw refused(scope, "does not parse (lines key=number with bestand.stand_utc, bestand.seit_utc, bestand.bereich, the bestand.anzahl counts and hashes of 64 lower-case hex characters)");
  // a list cut short in transit blocks less than the server wrote
  if (bestand.blockedCount !== bestand.blocked.size) throw refused(scope, "holds another number of blocked hashes than bestand.anzahl.gesperrt");
  if (bestand.presentCount !== bestand.present.size) throw refused(scope, "holds another number of present pairs than bestand.anzahl.vorhanden");
  if (bestand.versionCount !== bestand.versions.size) throw refused(scope, "holds another number of version pairs than bestand.anzahl.fassungen");
  if (bestand.highestCount !== bestand.highest.size) throw refused(scope, "holds another number of highest versions than bestand.anzahl.hoechste");
  // a list of another scope blocks that scope's ids, none of this one's: swapped files must not pass
  if (bestand.scopeHash !== sha256Hex(scope)) throw refused(scope, "was written for another scope");
  const nowS = Math.floor(now.getTime() / 1000);
  if (bestand.standUtc > nowS) throw refused(scope, "was written in the future");
  if (nowS - bestand.standUtc > BESTAND_MAX_AGE_S) throw refused(scope, `is older than ${String(BESTAND_MAX_AGE_S / 3600)} h`);
  return bestand;
}

/**
 * The file's text, checked and read through one descriptor (CodeQL alert 40): no link is followed, and the checks hold
 * for the bytes read, not for a path someone could swap between a check and the read. Non-blocking, so a FIFO put in its
 * place cannot hold the run.
 */
function readPrivate(path: string, scope: string): string {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if (error instanceof Error && "code" in error) throw refused(scope, "is unsafe: it is missing, a link or not readable");
    throw error;
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw refused(scope, "is unsafe: it is not a regular file");
    if ((stat.mode & 0o777) !== 0o600) throw refused(scope, "is unsafe: it must be mode 600");
    if (stat.uid !== process.getuid?.()) throw refused(scope, "is unsafe: it belongs to another user");
    if (stat.size > MAX_BESTAND_BYTES) throw refused(scope, `is larger than ${String(MAX_BESTAND_BYTES / 1024 / 1024)} MiB`);
    return readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
}

/**
 * The list must reach back to the copy's data state, not to `frozen_at`: a copy frozen today from a file last changed a
 * week ago misses what the server blocked during that week, and a list from today would not name it.
 */
export function checkReach(bestand: Bestand, scope: string, dataAt: Date): void {
  if (bestand.seitUtc * 1000 > dataAt.getTime()) throw refused(scope, "begins after the data state of the frozen copy (seit_utc after data_at)");
}

/** {@link Counts} of a scope file, with the queries of the server verb (`groundnote-lesen bestand`). */
export function countsOf(db: Db, seitUtc: number): Counts {
  const seit = new Date(seitUtc * 1000).toISOString();
  const rules = db
    .prepare(
      `SELECT coalesce(sum(julianday(r.created_at) < julianday(@seit)), 0) AS before,
              coalesce(max(CAST(substr(r.id, length(m.scope) + 2) AS INTEGER)), 0) AS highest
         FROM rule r, meta m`,
    )
    .get({ seit }) as { before: number; highest: number };
  const sources = db.prepare("SELECT coalesce(sum(julianday(fetched_at) < julianday(@seit)), 0) AS before FROM source").get({ seit }) as { before: number };
  return { rulesBefore: rules.before, sourcesBefore: sources.before, highestRule: rules.highest };
}

/** The server must hold at least what the copy holds before `seit`; otherwise it went back to an older state since. */
export function checkNotBehind(bestand: Bestand, scope: string, copy: Counts): void {
  const { server } = bestand;
  if (copy.rulesBefore > server.rulesBefore || copy.sourcesBefore > server.sourcesBefore || copy.highestRule > server.highestRule) {
    throw refused(scope, "counts fewer rules or sources than the frozen copy: the server holds an older state, what it lost cannot be blocked");
  }
}

/** The columns that date a change of a scope file; a table or column an older schema lacks is skipped. */
const DATED: readonly (readonly [string, string])[] = [
  ["rule_version", "changed_at"],
  ["decision", "decided_at"],
  ["source", "fetched_at"],
  ["source_version", "fetched_at"],
  ["redaction", "redacted_at"],
];

/** The data state of a scope file: its latest change over {@link DATED}, ISO UTC; null when it holds none. */
export function dataAtOf(db: Db): string | null {
  let latest: number | null = null;
  for (const [table, column] of DATED) {
    if (db.prepare("SELECT 1 FROM pragma_table_info(?) WHERE name = ?").get(table, column) === undefined) continue;
    // julianday reads every ISO form the code writes (with or without milliseconds), unlike a string comparison
    const jd = db.prepare(`SELECT max(julianday(${column})) FROM ${table}`).pluck().get() as number | null;
    if (jd === null) continue;
    const ms = Math.round((jd - 2440587.5) * 86_400_000);
    latest = latest === null ? ms : Math.max(latest, ms);
  }
  return latest === null ? null : new Date(latest).toISOString();
}

/** `--bestand <scope>=<file>`, once per scope; only with `--stages abc`. */
export function bestandPaths(values: readonly string[] | undefined, stages: string): Map<string, string> {
  const paths = new Map<string, string>();
  if (values === undefined || values.length === 0) return paths;
  if (stages !== "abc") throw new UseRunError("usage", "--bestand needs --stages abc");
  for (const value of values) {
    const at = value.indexOf("=");
    const scope = value.slice(0, at);
    const path = value.slice(at + 1);
    if (at < 1 || path === "" || !ScopeName.safeParse(scope).success) throw new UseRunError("usage", "--bestand is <scope>=<file>");
    if (paths.has(scope)) throw new UseRunError("usage", `--bestand names scope ${scope} twice`);
    paths.set(scope, path);
  }
  return paths;
}

export interface Withheld {
  /** Rules tombstoned in the run copy: blocked themselves, or taken from a blocked source. */
  rules: number;
  /** Blocked sources the copy holds. */
  sources: number;
  /** Rules of the copy without a pair in the positive list, or taken from such a source, and not blocked already. */
  absentRules: number;
  /** Sources of the copy without a pair in the positive list, and not blocked already. */
  absentSources: number;
  /** Rules held as rows, one of whose versions has no pair (or taken from such a source), and not withheld already. */
  versionRules: number;
  /** Sources held as rows, one of whose versions from 2 on has no pair, and not withheld already. */
  versionSources: number;
  /** Rules whose highest version in the copy is below the server's (or taken from such a source), and not withheld already. */
  outdatedRules: number;
  /** Sources whose highest version in the copy is below the server's, and not withheld already. */
  outdatedSources: number;
  /**
   * Source ids withheld (blocked, absent, a version missing) or holding a withheld statement, whatever withheld it: a
   * case expecting one is left out, as it would measure what may no longer be read.
   */
  tainted: ReadonlySet<string>;
}

const WITHHELD_BY = "person:eval-nutzen-bestand";

/**
 * Tombstones in the run copy, never in the frozen file, what the list blocks and what its positive lists do not hold
 * (a rule or source without its row pair, or with one version without its pair: then the whole rule or source), with
 * the purge a redaction runs (lexical index, vectors, passages). Stricter than the server: a rule taken from a
 * blocked or absent source is withheld as well, because its statement was written from that source's text. A `manual:`
 * source takes no tombstone; its rules carry it.
 */
export function withhold(db: Db, scope: string, bestand: Bestand, lexical: LexicalOptions, now: Date): Withheld {
  const rows = (sql: string): { id: string; at: string }[] => db.prepare(sql).all() as { id: string; at: string }[];
  // the pair exactly as the server verb forms it: the id and the stored time text, never a parsed time
  const held = (kind: "rule" | "source", row: { id: string; at: string }): boolean => bestand.present.has(sha256Hex(`${kind}/${row.id}@${row.at}`));
  const rulesOf = (sourceIds: readonly string[]): string[] =>
    sourceIds.length === 0 ? [] : (db.prepare("SELECT DISTINCT rule_id FROM rule_version WHERE source_id IN (SELECT value FROM json_each(?))").pluck().all(JSON.stringify(sourceIds)) as string[]);
  const allSources = rows("SELECT id, fetched_at AS at FROM source");
  const allRules = rows("SELECT id, created_at AS at FROM rule");
  const sources = allSources.filter((s) => isBlocked(bestand, `source/${s.id}`)).map((s) => s.id);
  const blockedSources = new Set(sources);
  const absentSources = allSources.filter((s) => !blockedSources.has(s.id) && !held("source", s)).map((s) => s.id);
  const listed = allRules.filter((r) => isBlocked(bestand, `rule/${r.id}`)).map((r) => r.id);
  const ruleIds = new Set([...listed, ...rulesOf(sources)]);
  const absentRules = new Set([...allRules.filter((r) => !held("rule", r)).map((r) => r.id), ...rulesOf(absentSources)].filter((id) => !ruleIds.has(id)));
  // one version without its pair withholds the whole rule or source: the copy may hold a text the server never had
  const versionOf = (sql: string): { id: string; version: number; at: string }[] => db.prepare(sql).all() as { id: string; version: number; at: string }[];
  const heldVersion = (kind: "rule" | "source", row: { id: string; version: number; at: string }): boolean =>
    bestand.versions.has(sha256Hex(`${kind}/${row.id}#${String(row.version)}@${row.at}`));
  const sourcesSoFar = new Set([...sources, ...absentSources]);
  const versionSources = [
    ...new Set(versionOf("SELECT source_id AS id, version, fetched_at AS at FROM source_version WHERE version >= 2").filter((v) => !heldVersion("source", v)).map((v) => v.id)),
  ].filter((id) => !sourcesSoFar.has(id));
  const rulesSoFar = new Set([...ruleIds, ...absentRules]);
  const versionRules = new Set(
    [...versionOf("SELECT rule_id AS id, version, changed_at AS at FROM rule_version").filter((v) => !heldVersion("rule", v)).map((v) => v.id), ...rulesOf(versionSources)].filter((id) => !rulesSoFar.has(id)),
  );
  // a copy behind the server holds an old text: the current one may differ, so the whole rule or source stays back; a row
  // the server names no highest version for is held as behind as well, since nothing says its text is the current one
  const behind = (kind: "rule" | "source", row: { id: string; version: number; at: string }): boolean => {
    // keyed by the pair of the positive list: a rule or source made anew under the same id never reads the old one's version
    const server = bestand.highest.get(sha256Hex(`${kind}/${row.id}@${row.at}`));
    return server === undefined || row.version < server;
  };
  const sourcesBefore = new Set([...sourcesSoFar, ...versionSources]);
  const outdatedSources = versionOf("SELECT s.id, coalesce((SELECT max(v.version) FROM source_version v WHERE v.source_id = s.id), 1) AS version, s.fetched_at AS at FROM source s")
    .filter((row) => !sourcesBefore.has(row.id) && behind("source", row))
    .map((row) => row.id);
  const rulesBefore = new Set([...rulesSoFar, ...versionRules]);
  const outdatedRules = new Set(
    [...versionOf("SELECT r.id, (SELECT max(v.version) FROM rule_version v WHERE v.rule_id = r.id) AS version, r.created_at AS at FROM rule r").filter((row) => behind("rule", row)).map((row) => row.id), ...rulesOf(outdatedSources)].filter(
      (id) => !rulesBefore.has(id),
    ),
  );
  const withheldRules = [...ruleIds, ...absentRules, ...versionRules, ...outdatedRules];
  const ofWithheld = withheldRules.length === 0 ? [] : (db.prepare("SELECT DISTINCT source_id FROM rule_version WHERE source_id IS NOT NULL AND rule_id IN (SELECT value FROM json_each(?))").pluck().all(JSON.stringify(withheldRules)) as string[]);
  const tainted = new Set([...sources, ...absentSources, ...versionSources, ...outdatedSources, ...ofWithheld]);
  const counts = {
    rules: ruleIds.size,
    sources: sources.length,
    absentRules: absentRules.size,
    absentSources: absentSources.length,
    versionRules: versionRules.size,
    versionSources: versionSources.length,
    outdatedRules: outdatedRules.size,
    outdatedSources: outdatedSources.length,
    tainted,
  };
  const present = new Set(db.prepare("SELECT target FROM redaction").pluck().all() as string[]);
  const targets = [
    ...withheldRules.map((id) => `rule/${id}`),
    ...[...sources, ...absentSources, ...versionSources, ...outdatedSources].filter((id) => !id.startsWith("manual:")).map((id) => `source/${id}`),
  ].filter((target) => !present.has(target));
  if (targets.length === 0) return counts;
  const described = targets.map((target) => describeTarget(db, target));
  const { n } = db.prepare("SELECT coalesce(max(seq), 0) AS n FROM redaction").get() as { n: number };
  const insert = db.prepare("INSERT INTO redaction (seq, id, target, category, decided_by, decided_by_identity, redacted_at) VALUES (?, ?, ?, 'other', ?, ?, ?)");
  const at = now.toISOString();
  db.transaction(() => {
    targets.forEach((target, i) => {
      const seq = n + 1 + i;
      insert.run(seq, `${scope}-t${String(seq).padStart(4, "0")}`, target, WITHHELD_BY, "eval:nutzen", at);
    });
    purgeInTransaction(db, described, { lexical });
  })();
  return counts;
}
