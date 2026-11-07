import { buildExport, sha256Hex } from "../export/export.js";
import { openUntrusted } from "../db/connection.js";
import type { Check } from "./inspect.js";

export interface Comparison {
  check: Check;
  /** Rules that differ only because they changed after the backup's newest write. */
  exceptions: string[];
}

function exportHashes(path: string, zone: string, now: Date): Map<string, string> {
  const db = openUntrusted(path);
  try {
    const result = buildExport(db, { zone, now });
    return new Map(
      result.files.filter((f) => /^[a-z][a-z0-9-]*-\d{4,}\.md$/.test(f.name)).map((f) => [f.name.slice(0, -3), sha256Hex(f.content)]),
    );
  } finally {
    db.close();
  }
}

/** Newest `changed_at` / `decided_at` per rule, and the newest of the whole file. */
function lastChanges(path: string): { perRule: Map<string, string>; newest: string } {
  const db = openUntrusted(path);
  try {
    const rows = db
      .prepare(
        `SELECT rule_id, max(at) AS at FROM (
           SELECT rule_id, changed_at AS at FROM rule_version UNION ALL SELECT rule_id, decided_at AS at FROM decision)
         GROUP BY rule_id`,
      )
      .all() as { rule_id: string; at: string }[];
    const perRule = new Map(rows.map((r) => [r.rule_id, r.at]));
    const newest = rows.reduce((max, r) => (r.at > max ? r.at : max), "");
    return { perRule, newest };
  } finally {
    db.close();
  }
}

/**
 * Exports both files and compares the SHA-256 of every rule file (contract "Sicherung", step 4).
 * A rule may differ or be missing in the backup only if it changed after the backup's newest
 * write; such rules are named as exceptions. Anything else is a mismatch.
 */
export function compareExports(livePath: string, backupPath: string, zone: string, now: Date): Comparison {
  const live = exportHashes(livePath, zone, now);
  const backup = exportHashes(backupPath, zone, now);
  const liveChanges = lastChanges(livePath);
  const backupNewest = lastChanges(backupPath).newest;
  const exceptions: string[] = [];
  const mismatches: string[] = [];
  for (const [id, hash] of live) {
    if (backup.get(id) === hash) continue;
    if ((liveChanges.perRule.get(id) ?? "") > backupNewest) exceptions.push(id);
    else mismatches.push(id);
  }
  for (const id of backup.keys()) if (!live.has(id)) mismatches.push(id);
  return {
    check: {
      check: "export-hashes",
      ok: mismatches.length === 0,
      detail: `${String(live.size - exceptions.length - mismatches.filter((m) => live.has(m)).length)} equal${
        exceptions.length === 0 ? "" : `, changed after backup: ${exceptions.join(" ")}`
      }${mismatches.length === 0 ? "" : `, mismatch: ${mismatches.sort().join(" ")}`}`,
    },
    exceptions,
  };
}
