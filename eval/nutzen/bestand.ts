import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { ScopeName } from "../../src/config/scope-name.js";
import type { Db } from "../../src/db/connection.js";
import { describeTarget, purgeInTransaction } from "../../src/redaction/purge.js";
import type { LexicalOptions } from "../../src/search/lexical/options.js";
import { checkPrivateDir, checkPrivateFile, UseSetError } from "../../src/quality/nutzen/cases.js";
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

export interface Bestand {
  /** When the server wrote the list, unix seconds (`bestand.stand_utc`). */
  standUtc: number;
  /** From when the list reaches back, unix seconds (`bestand.seit_utc`); at most the copy's data state ({@link dataAtOf}). */
  seitUtc: number;
  /** SHA-256 of the scope name the server wrote the list for (`bestand.bereich.<hex>=1`). */
  scopeHash: string;
  /**
   * SHA-256 (lower-case hex, of the UTF-8 bytes) of every blocked target in the form of `redaction.target`:
   * `rule/<rule id>` or `source/<source id>`, as the server verb hashes them; a bare id blocks nothing.
   */
  blocked: ReadonlySet<string>;
}

export const sha256Hex = (id: string): string => createHash("sha256").update(id, "utf8").digest("hex");

/** `target` in the form of `redaction.target`: `rule/<id>` or `source/<id>`. */
export const isBlocked = (bestand: Bestand, target: string): boolean => bestand.blocked.has(sha256Hex(target));

const refused = (scope: string, why: string): UseRunError => new UseRunError("bestand-refused", `scope ${scope}: the bestand file ${why}`);

/**
 * Lines `key=number`; `stand_utc`, `seit_utc` and one `bereich.<hex>` required, once each. A key under
 * `bestand.gesperrt.` or `bestand.bereich.` carries exactly 64 lower-case hex characters and the value 1: a hash the
 * server wrote in another form would block nothing, so it refuses the list instead of passing it. Null when it does not parse.
 */
export function parseBestand(text: string): Bestand | null {
  let standUtc: number | null = null;
  let seitUtc: number | null = null;
  let scopeHash: string | null = null;
  const blocked = new Set<string>();
  for (const raw of text.split("\n")) {
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    if (line === "") continue;
    const match = LINE.exec(line);
    if (match === null) return null;
    const [, key = "", value = ""] = match;
    const n = Number(value);
    if (key === "bestand.stand_utc" || key === "bestand.seit_utc") {
      if ((key === "bestand.stand_utc" ? standUtc : seitUtc) !== null) return null;
      if (key === "bestand.stand_utc") standUtc = n;
      else seitUtc = n;
      continue;
    }
    const prefix = [BLOCKED_PREFIX, SCOPE_PREFIX].find((p) => key.startsWith(p));
    if (prefix === undefined) continue;
    const hash = key.slice(prefix.length);
    if (!HEX64.test(hash) || n !== 1) return null;
    if (prefix === BLOCKED_PREFIX) {
      blocked.add(hash);
      continue;
    }
    if (scopeHash !== null) return null;
    scopeHash = hash;
  }
  if (standUtc === null || seitUtc === null || scopeHash === null) return null;
  return { standUtc, seitUtc, scopeHash, blocked };
}

/**
 * Reads and checks the list of one scope: a regular file of this user (600) in a directory of this user (700), as the
 * case file; it parses; `stand_utc` is at most {@link BESTAND_MAX_AGE_S} old and not in the future. Every refusal is
 * `bestand-refused` and names neither the path nor a value.
 */
export function readBestand(path: string, scope: string, now: Date): Bestand {
  try {
    checkPrivateDir(dirname(path), "its directory");
    checkPrivateFile(path, "it");
  } catch (error) {
    if (error instanceof UseSetError) throw refused(scope, `is unsafe: ${error.message}`);
    throw error;
  }
  if (statSync(path).size > MAX_BESTAND_BYTES) throw refused(scope, `is larger than ${String(MAX_BESTAND_BYTES / 1024 / 1024)} MiB`);
  const bestand = parseBestand(readFileSync(path, "utf8"));
  if (bestand === null) throw refused(scope, "does not parse (lines key=number with bestand.stand_utc, bestand.seit_utc, bestand.bereich and hashes of 64 lower-case hex characters)");
  // a list of another scope blocks that scope's ids, none of this one's: swapped files must not pass
  if (bestand.scopeHash !== sha256Hex(scope)) throw refused(scope, "was written for another scope");
  const nowS = Math.floor(now.getTime() / 1000);
  if (bestand.standUtc > nowS) throw refused(scope, "was written in the future");
  if (nowS - bestand.standUtc > BESTAND_MAX_AGE_S) throw refused(scope, `is older than ${String(BESTAND_MAX_AGE_S / 3600)} h`);
  return bestand;
}

/**
 * The list must reach back to the copy's data state, not to `frozen_at`: a copy frozen today from a file last changed a
 * week ago misses what the server blocked during that week, and a list from today would not name it.
 */
export function checkReach(bestand: Bestand, scope: string, dataAt: Date): void {
  if (bestand.seitUtc * 1000 > dataAt.getTime()) throw refused(scope, "begins after the data state of the frozen copy (seit_utc after data_at)");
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
  /** Source ids blocked themselves or holding a blocked statement: a case expecting one is left out. */
  tainted: ReadonlySet<string>;
}

const WITHHELD_BY = "person:eval-nutzen-bestand";

/**
 * Tombstones in the run copy, never in the frozen file, what the list blocks, with the purge a redaction runs (lexical
 * index, vectors, passages). Stricter than the server: a rule taken from a blocked source is withheld as well, because
 * its statement was written from that source's text. A `manual:` source takes no tombstone; its rules carry it.
 */
export function withhold(db: Db, scope: string, bestand: Bestand, lexical: LexicalOptions, now: Date): Withheld {
  const sources = (db.prepare("SELECT id FROM source").pluck().all() as string[]).filter((id) => isBlocked(bestand, `source/${id}`));
  const fromSources = sources.length === 0 ? [] : (db.prepare("SELECT DISTINCT rule_id FROM rule_version WHERE source_id IN (SELECT value FROM json_each(?))").pluck().all(JSON.stringify(sources)) as string[]);
  const listed = (db.prepare("SELECT id FROM rule").pluck().all() as string[]).filter((id) => isBlocked(bestand, `rule/${id}`));
  const ruleIds = new Set([...listed, ...fromSources]);
  const ofListed = listed.length === 0 ? [] : (db.prepare("SELECT DISTINCT source_id FROM rule_version WHERE source_id IS NOT NULL AND rule_id IN (SELECT value FROM json_each(?))").pluck().all(JSON.stringify(listed)) as string[]);
  const tainted = new Set([...sources, ...ofListed]);
  const present = new Set(db.prepare("SELECT target FROM redaction").pluck().all() as string[]);
  const targets = [...[...ruleIds].map((id) => `rule/${id}`), ...sources.filter((id) => !id.startsWith("manual:")).map((id) => `source/${id}`)].filter((target) => !present.has(target));
  if (targets.length === 0) return { rules: ruleIds.size, sources: sources.length, tainted };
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
  return { rules: ruleIds.size, sources: sources.length, tainted };
}
