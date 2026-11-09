import { describe, expect, it } from "vitest";
import { EntryProposalBody } from "../../../src/contracts/kinds.js";
import type { EntryProposal } from "../../../src/contracts/ports.js";
import type { Db } from "../../../src/db/connection.js";
import { storeAndRefresh } from "../../../src/decision/policy/source-refresh.js";
import { hasNewerOwnVersion } from "../../../src/domain/source-read.js";
import { SourceRequest } from "../../../src/domain/source-schemas.js";
import { storeSource } from "../../../src/domain/sources.js";
import { provenance } from "../../../src/domain/provenance.js";
import { mailRequest } from "../../domain/sources-fixtures.js";
import { validFixture } from "../../fixtures/contracts/index.js";
import { closeAll, kindsPort, kindsScope, SETTINGS } from "../../memory/kinds/fixture.js";
import { NOW, type Stores } from "../../support/db.js";

/** D410: a new own source version retires the open, never-confirmed extraction proposals of older versions. */

const MAIL = "mail:<version@example.org>";
const FEEDER = "service:0";
const silentLog = { info: () => undefined, warn: () => undefined, error: () => undefined } as never;
const KEPT = "Bitte die Lieferzeit der Paletten bis Montag abfragen.";
const DROPPED = "Die Rechnungen gehen ab Mai nur noch per Post raus.";
const AGENT = "Der Termin beim Lieferanten wird auf Dienstag gelegt.";
const mail = (text: string): SourceRequest => SourceRequest.parse(mailRequest({ source: { ...(mailRequest().source as object), id: MAIL }, text, attachments: [] }));
const idOf = (ref: string): string => ref.replace(/^rule\//, "").replace(/@\d+$/, "");

function scope(opened: Stores[], supportOn = false) {
  const db = kindsScope(opened);
  const stored = storeSource(db, mail(`${KEPT} ${DROPPED} ${AGENT}`), { feeder: FEEDER, now: NOW });
  if (!stored.ok) throw new Error(stored.conflict);
  const port = kindsPort({ db, judge: { judge: () => new Promise(() => undefined) }, supportOn });
  const base = (quote: string, saidAt: string): Omit<EntryProposal, "origin" | "source"> & { source: EntryProposal["source"] } => ({
    scope: "acme",
    body: { ...validFixture("proposals", "rule", EntryProposalBody), said_at: saidAt },
    source: { id: MAIL, version: null, quote, timestamp_s: null, link: null },
    corroborates: [],
    answers: [],
    motivated_by: [],
    fulfils: [],
  });
  const extracted = async (quote: string, version: number, saidAt = "2026-01-05T09:00:00Z") => {
    const p = base(quote, saidAt);
    return port.propose({ ...p, source: { ...p.source, version }, origin: { by: "extraction", job: `acme-j000${String(version)}`, profile_hash: "p1" } });
  };
  const byAgent = async (quote: string) => port.propose({ ...base(quote, "2026-01-05T09:00:00Z"), origin: { by: "agent", grant: "grant-1", can_read: true } });
  const refresh = (text: string): void => {
    const result = storeAndRefresh(db, mail(text), { feeder: FEEDER, now: NOW, search: SETTINGS, approval: undefined, release: undefined, log: silentLog });
    if (!result.ok) throw new Error("expected a new version");
  };
  const job = (version: number, profile = "a".repeat(64)): string => {
    const seq = (db.prepare("SELECT coalesce(max(seq), 0) + 1 FROM extraction_job").pluck().get() as number);
    const id = `acme-j${String(seq).padStart(4, "0")}`;
    db.prepare("INSERT INTO extraction_job (seq, id, source_id, source_version, profile_hash, state, outcome, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'empty', '{\"state\":\"empty\"}', ?, ?)").run(
      seq, id, MAIL, version, profile, NOW.toISOString(), NOW.toISOString(),
    );
    return id;
  };
  const replaced = (id: string) => db.prepare("SELECT version, by_rule_id, cause, source_version FROM proposal_replaced WHERE rule_id = ?").get(id);
  const open = (id: string): boolean => db.prepare("SELECT 1 FROM open_proposal WHERE rule_id = ?").get(id) !== undefined;
  return { db, port, extracted, byAgent, refresh, job, replaced, open };
}

function copyVersion(db: Db, from: number, to: number, changes: string): void {
  const columns = (db.prepare("SELECT name FROM pragma_table_info('source_version')").pluck().all() as string[]);
  const values = columns.map((c) => (c === "version" ? String(to) : c === "changes" ? `'${changes}'` : c));
  db.prepare(`INSERT INTO source_version (${columns.join(", ")}) SELECT ${values.join(", ")} FROM source_version WHERE source_id = ? AND version = ?`).run(MAIL, from);
}

describe("retiring proposals of an older source version (D410)", () => {
  it("a quote extracted again from a newer version takes the key over and names the successor", async () => {
    const opened: Stores[] = [];
    try {
      const s = scope(opened);
      const old = await s.extracted(KEPT, 1);
      expect(old.outcome).toBe("created");
      s.refresh(`${KEPT} ${DROPPED} ${AGENT} Neu dazu ein Satz.`);
      const fresh = await s.extracted(KEPT, 2, "2026-02-09T09:00:00Z");
      expect(fresh.outcome).toBe("created");
      const [oldId, freshId] = [idOf("ref" in old ? old.ref : ""), idOf("ref" in fresh ? fresh.ref : "")];
      expect(freshId).not.toBe(oldId);
      expect(s.replaced(oldId)).toEqual({ version: 1, by_rule_id: freshId, cause: "source-version", source_version: 2 });
      expect(s.db.prepare("SELECT said_at FROM current_version WHERE rule_id = ?").pluck().get(freshId)).toBe("2026-02-09T09:00:00Z");
      expect(s.open(oldId)).toBe(false);
      // The same version under a new profile is a duplicate, not a takeover.
      expect((await s.extracted(KEPT, 2)).outcome).toBe("duplicate");
      const shown = provenance({ scopes: { open: () => s.db } }, { id: oldId, version: null });
      expect(shown.kind === "found" ? shown.provenance.replaced : null).toMatchObject({ cause: "source-version", by: freshId, source_version: 2 });
    } finally {
      closeAll(opened);
    }
  });

  it("the newest version's job retires the rest without successor; agent proposals and other versions' jobs retire nothing", async () => {
    const opened: Stores[] = [];
    try {
      const s = scope(opened);
      const kept = await s.extracted(KEPT, 1);
      const dropped = await s.extracted(DROPPED, 1);
      const agent = await s.byAgent(AGENT);
      const ids = [kept, dropped, agent].map((r) => idOf("ref" in r ? r.ref : ""));
      // A new profile extracting the same version again retires nothing.
      expect(s.port.retireOutdated("acme", MAIL, 1, s.job(1, "b".repeat(64)))).toBe(0);
      s.refresh(`${KEPT} ${AGENT}`);
      const outdatedJob = s.job(1);
      expect(s.port.retireOutdated("acme", MAIL, 1, outdatedJob)).toBe(0);
      // A job that is not of this version retires nothing.
      expect(s.port.retireOutdated("acme", MAIL, 2, outdatedJob)).toBe(0);
      expect(s.port.retireOutdated("acme", MAIL, 2, s.job(2))).toBe(2);
      expect(s.replaced(ids[0] ?? "")).toMatchObject({ by_rule_id: null, cause: "source-version", source_version: 2 });
      expect(s.replaced(ids[1] ?? "")).toMatchObject({ by_rule_id: null, cause: "source-version" });
      expect(s.replaced(ids[2] ?? "")).toBeUndefined();
      expect(s.open(ids[2] ?? "")).toBe(true);
    } finally {
      closeAll(opened);
    }
  });

  it("a heading-only version or a lane copy does not make a version outdated", async () => {
    const opened: Stores[] = [];
    try {
      const s = scope(opened);
      await s.extracted(DROPPED, 1);
      s.refresh(`${KEPT} ${AGENT}`);
      expect(hasNewerOwnVersion(s.db, MAIL, 1)).toBe(true);
      expect(hasNewerOwnVersion(s.db, MAIL, 2)).toBe(false);
      copyVersion(s.db, 2, 3, '["headings"]');
      expect(hasNewerOwnVersion(s.db, MAIL, 2)).toBe(false);
      const lane = storeSource(s.db, mail(`${KEPT} Eine fremde Kopie.`), { feeder: "service:9", now: NOW });
      expect(lane.ok && lane.foreignCopy).toBe(true);
      expect(hasNewerOwnVersion(s.db, MAIL, 2)).toBe(false);
      expect(s.port.retireOutdated("acme", MAIL, 2, s.job(2))).toBe(1);
    } finally {
      closeAll(opened);
    }
  });

  it("a waiting proposal is retired and leaves the wait list, so settle answers not-waiting", async () => {
    const opened: Stores[] = [];
    try {
      const s = scope(opened, true);
      const waiting = await s.extracted(DROPPED, 1);
      expect(waiting.outcome).toBe("waiting");
      const ref = "ref" in waiting ? waiting.ref : "";
      s.refresh(`${KEPT} ${AGENT}`);
      expect(s.port.retireOutdated("acme", MAIL, 2, s.job(2))).toBe(1);
      expect(s.port.isWaiting(ref)).toBe(false);
      expect(await s.port.settle(ref, 0)).toMatchObject({ outcome: "refused", code: "not-waiting" });
    } finally {
      closeAll(opened);
    }
  });

  it("the triggers of migration 0033 refuse a replacement by the wrong cause", async () => {
    const opened: Stores[] = [];
    try {
      const s = scope(opened);
      const r = await s.extracted(DROPPED, 1);
      s.refresh(`${KEPT} ${AGENT}`);
      const current = await s.extracted(KEPT, 2);
      const insert = (ref: string, cause: string, by: string | null, version: number | null) =>
        s.db.prepare("INSERT INTO proposal_replaced (rule_id, version, by_rule_id, cause, source_version, replaced_at) VALUES (?, 1, ?, ?, ?, ?)").run(idOf(ref), by, cause, version, NOW.toISOString());
      const [old, now] = ["ref" in r ? r.ref : "", "ref" in current ? current.ref : ""];
      expect(() => insert(now, "source-version", null, 2)).toThrow(/proposal-not-outdated/);
      expect(() => insert(old, "expired", null, null)).toThrow(/CHECK|proposal-not-expired/);
      expect(() => insert(old, "source-version", null, null)).toThrow(/CHECK|proposal-not-outdated/);
      insert(old, "source-version", null, 2);
      expect(() => s.db.prepare("DELETE FROM proposal_replaced").run()).toThrow(/append-only/);
    } finally {
      closeAll(opened);
    }
  });
});
