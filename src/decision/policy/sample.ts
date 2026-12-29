import { randomInt } from "node:crypto";
import type { Db } from "../../db/connection.js";
import { ruleRef } from "../../domain/ids.js";
import { tombstoneOf } from "../../domain/redacted.js";
import { dayBoundsInZone, todayIn } from "../../domain/time.js";
import { adoptedStatementChanged, brakeOf, MS_PER_DAY, type BrakeReleaser, type ReleaseOutcome } from "../../trust/sample.js";
import { findSecrets } from "../../security/secrets.js";

/*
 * The writers of the weekly sample (D458): the draw on the hourly tick and a person's release of the brake through the
 * ops route; the only writer of `auto_sample`, `auto_sample_item` and `sample_brake_release`. Reached from the ops
 * wiring in `src/main.ts` alone, never from `src/mcp/**` (AT2c).
 */

/** The zone week before the one `now` lies in: its ISO label and `[start, end)` as UTC instants (DST-safe). */
export function previousZoneWeek(now: Date, zone: string): { week: string; start: Date; end: Date } {
  const today = Date.parse(`${todayIn(zone, now)}T00:00:00Z`);
  const weekday = (new Date(today).getUTCDay() + 6) % 7;
  const monday = today - weekday * MS_PER_DAY;
  const previous = monday - 7 * MS_PER_DAY;
  const day = (ms: number): string => new Date(ms).toISOString().slice(0, 10);
  return { week: isoWeek(previous), start: dayBoundsInZone(day(previous), zone).start, end: dayBoundsInZone(day(monday), zone).start };
}

/** ISO 8601 week label of the calendar day starting at `ms` (UTC midnight): the year of its Thursday. */
function isoWeek(ms: number): string {
  const thursday = new Date(ms + (3 - ((new Date(ms).getUTCDay() + 6) % 7)) * MS_PER_DAY);
  const year = thursday.getUTCFullYear();
  const week = Math.floor((thursday.getTime() - Date.UTC(year, 0, 1)) / (7 * MS_PER_DAY)) + 1;
  return `${String(year)}-W${String(week).padStart(2, "0")}`;
}

export interface DrawContext {
  size: number;
  zone: string;
  now: Date;
  /** `crypto.randomInt` by default; a test injects its own. */
  random?: (max: number) => number;
}

/**
 * The adoptions with `origin = 'auto'` decided in `[start, end)` that still stand as adopted: the rule's newest
 * `confirm`/`review` decision is this one, its statement unchanged and confirmed since (a copy that changes only the
 * speaker keeps it, #409 S2), not redacted.
 */
function population(db: Db, start: Date, end: Date): { rule_id: string; version: number; decision_id: number }[] {
  const rows = db
    .prepare(
      `SELECT d.rule_id, d.new_version AS version, d.id AS decision_id FROM decision d
        WHERE d.origin = 'auto' AND d.kind = 'confirm' AND d.decided_at >= ? AND d.decided_at < ?
          AND d.id = (SELECT max(n.id) FROM decision n WHERE n.rule_id = d.rule_id AND n.kind IN ('confirm', 'review'))
        ORDER BY d.id`,
    )
    .all(start.toISOString(), end.toISOString()) as { rule_id: string; version: number; decision_id: number }[];
  return rows.filter((row) => tombstoneOf(db, ruleRef(row.rule_id)) === undefined && !adoptedStatementChanged(db, row.rule_id, row.version, null));
}

/**
 * The weekly draw (D458): once per zone week, from the adoptions of the week before, `min(size, population)` uniformly
 * by code (D81). Null when the week was drawn already, so a repeated tick writes nothing.
 */
export function drawSample(db: Db, context: DrawContext): { week: string; population: number; drawn: number } | null {
  const { week, start, end } = previousZoneWeek(context.now, context.zone);
  const random = context.random ?? ((max: number): number => randomInt(max));
  return db.transaction(() => {
    if (db.prepare("SELECT 1 FROM auto_sample WHERE week = ?").get(week) !== undefined) return null;
    const pool = population(db, start, end);
    const sample = db
      .prepare("INSERT INTO auto_sample (week, drawn_at, population, size) VALUES (?, ?, ?, ?)")
      .run(week, context.now.toISOString(), pool.length, context.size);
    const id = Number(sample.lastInsertRowid);
    const take = Math.min(context.size, pool.length);
    const insert = db.prepare("INSERT INTO auto_sample_item (sample_id, rule_id, version, decision_id) VALUES (?, ?, ?, ?)");
    for (let i = 0; i < take; i++) {
      // A partial Fisher-Yates: the first `take` places are a uniform draw without repetition.
      const j = i + random(pool.length - i);
      const picked = pool[j];
      const here = pool[i];
      if (picked === undefined || here === undefined) throw new Error("draw out of range");
      pool[j] = here;
      pool[i] = picked;
      insert.run(id, picked.rule_id, picked.version, picked.decision_id);
    }
    return { week, population: pool.length, drawn: take };
  })();
}

/**
 * A person's release of an engaged brake: one append-only row. The one entry for every person channel: the ops route
 * behind `groundnote approval brake release` today, a spoken yes of the voice path later (E-029), each checking its own
 * channel and the right `decide` before. Refused for a grant that is no person's, while the brake is not engaged (so no
 * release is stored ahead of the verdicts it would lift) and for a secret in the reason.
 */
export function releaseBrake(db: Db, releaser: BrakeReleaser, request: { reason: string; now: Date }): ReleaseOutcome {
  if (!releaser.grantId.startsWith("person:") || releaser.agentEmails.has(releaser.identity.toLowerCase())) return { ok: false, status: 403, code: "not-a-person" };
  if (findSecrets([request.reason]).length > 0) return { ok: false, status: 422, code: "secret-detected" };
  return db.transaction((): ReleaseOutcome => {
    const brake = brakeOf(db, request.now, releaser.agentEmails);
    if (!brake.engaged) return { ok: false, status: 409, code: "brake-not-engaged" };
    const at = request.now.toISOString();
    db.prepare("INSERT INTO sample_brake_release (released_at, released_by, released_by_identity, reason) VALUES (?, ?, ?, ?)").run(
      at,
      releaser.grantId,
      releaser.identity,
      request.reason.trim(),
    );
    return { ok: true, released_at: at, judged: brake.judged, wrong: brake.wrong };
  })();
}
