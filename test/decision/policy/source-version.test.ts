import { describe, expect, it } from "vitest";
import { ApprovalConfig } from "../../../src/config/approval.js";
import { EntryProposalBody } from "../../../src/contracts/kinds.js";
import type { EntryProposal } from "../../../src/contracts/ports.js";
import type { Db } from "../../../src/db/connection.js";
import { decide } from "../../../src/decision/decide.js";
import { expireProposals, restoreProposal } from "../../../src/decision/policy/expire.js";
import { rulePage } from "../../../src/approval/queries.js";
import { storeAndRefresh } from "../../../src/decision/policy/source-refresh.js";
import { hasNewerOwnVersion, readSourceVersion } from "../../../src/domain/source-read.js";
import { SourceRequest } from "../../../src/domain/source-schemas.js";
import { storeSource } from "../../../src/domain/sources.js";
import { provenance } from "../../../src/domain/provenance.js";
import { mailRequest } from "../../domain/sources-fixtures.js";
import { validFixture } from "../../fixtures/contracts/index.js";
import { DECIDE_STRUCTURE } from "../../memory/identity/support.js";
import { closeAll, kindsPort, kindsScope, SETTINGS } from "../../memory/kinds/fixture.js";
import { NOW, type Stores } from "../../support/db.js";
import { tombstone } from "../../support/redaction.js";
import { fallenOriginals, isDiscardOriginal } from "../../../src/trust/standing-discard.js";

/** D410: a new own source version retires the open, never-confirmed extraction proposals of older versions. */

const MAIL = "mail:<version@example.org>";
const FEEDER = "service:0";
const silentLog = { info: () => undefined, warn: () => undefined, error: () => undefined } as never;
const KEPT = "Bitte die Lieferzeit der Paletten bis Montag abfragen.";
const DROPPED = "Die Rechnungen gehen ab Mai nur noch per Post raus.";
const AGENT = "Der Termin beim Lieferanten wird auf Dienstag gelegt.";
const mail = (text: string): SourceRequest => SourceRequest.parse(mailRequest({ source: { ...(mailRequest().source as object), id: MAIL }, text, attachments: [] }));
const idOf = (ref: string): string => ref.replace(/^rule\//, "").replace(/@\d+$/, "");
const AUTONOMOUS = ApprovalConfig.parse({ mode: "autonomous", internal_senders: ["example.org"], authserv_ids: ["mx.example.org"] });
/** An internal, authenticated mail, so an autonomous scope adopts an extraction proposal without a person. */
const trustedMail = (text: string): SourceRequest => {
  const raw = mail(text);
  return SourceRequest.parse({ ...raw, source: { ...raw.source, auth: { from: "einkauf@example.org", authentication_results: ["mx.example.org; dmarc=pass header.from=example.org"] } } });
};

function scope(opened: Stores[], supportOn = false, trusted = false) {
  const db = kindsScope(opened);
  const stored = storeSource(db, (trusted ? trustedMail : mail)(`${KEPT} ${DROPPED} ${AGENT}`), { feeder: FEEDER, now: NOW });
  if (!stored.ok) throw new Error(stored.conflict);
  const port = kindsPort({ db, judge: { judge: () => new Promise(() => undefined) }, supportOn });
  const base = (quote: string, saidAt: string, statement = `Die Mail sagt: ${quote}`): Omit<EntryProposal, "origin" | "source"> & { source: EntryProposal["source"] } => ({
    scope: "acme",
    // Each quote says its own statement unless a test names one: one wording for all of them would be the same statement of the mail (D437).
    body: { ...validFixture("proposals", "rule", EntryProposalBody), statement, said_at: saidAt },
    source: { id: MAIL, version: null, quote, timestamp_s: null, link: null },
    corroborates: [],
    answers: [],
    motivated_by: [],
    fulfils: [],
  });
  const extracted = async (quote: string, version: number, saidAt = "2026-01-05T09:00:00Z", statement?: string, dropped = 0) => {
    const p = base(quote, saidAt, statement);
    return port.propose({ ...p, ...(dropped === 0 ? {} : { relations_dropped: dropped }), source: { ...p.source, version }, origin: { by: "extraction", job: `acme-j000${String(version)}`, profile_hash: "p1" } });
  };
  const byAgent = async (quote: string) => port.propose({ ...base(quote, "2026-01-05T09:00:00Z"), origin: { by: "agent", grant: "grant-1", can_read: true } });
  const refresh = (text: string): void => {
    const result = storeAndRefresh(db, (trusted ? trustedMail : mail)(text), { feeder: FEEDER, now: NOW, search: SETTINGS, approval: trusted ? AUTONOMOUS : undefined, release: undefined, agentEmails: new Set<string>(), log: silentLog });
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
  const confirm = (id: string) => decide(db, id, { decision: "confirm", version: 1 }, { grantId: "person:1", identity: "anna@example.org", now: NOW, lexical: SETTINGS.lexical, structure: DECIDE_STRUCTURE });
  return { db, port, extracted, byAgent, refresh, job, replaced, open, confirm };
}

function copyVersion(db: Db, from: number, to: number, changes: string): void {
  const columns = (db.prepare("SELECT name FROM pragma_table_info('source_version')").pluck().all() as string[]);
  const values = columns.map((c) => (c === "version" ? String(to) : c === "changes" ? `'${changes}'` : c));
  db.prepare(`INSERT INTO source_version (${columns.join(", ")}) SELECT ${values.join(", ")} FROM source_version WHERE source_id = ? AND version = ?`).run(MAIL, from);
}

/**
 * Rejects `duplicate` behind `original` as the standing discard policy will (D480). No writer exists before S6, so the
 * attestation is an SQL fixture; the triggers of scope 0072 check the rest.
 */
function rejectBehind(db: Db, original: string, duplicate: string): void {
  const policy = Number(
    db.prepare("INSERT INTO standing_discard_policy (hits, attested_at, attested_by, attested_by_identity, via) VALUES ('duplicate', ?, 'person:1', 'anna@example.org', 'cli')").run(NOW.toISOString()).lastInsertRowid,
  );
  const reason = `discard-policy:standing-${String(policy)}:duplicate`;
  const decided = decide(db, duplicate, { decision: "reject", version: 1, reason }, { grantId: "person:1", identity: "anna@example.org", now: NOW, lexical: SETTINGS.lexical, structure: DECIDE_STRUCTURE });
  if (!decided.ok) throw new Error(decided.error.code);
  const id = db.prepare("SELECT max(id) FROM decision").pluck().get() as number;
  db.prepare("INSERT INTO standing_discard_rejection (decision_id, policy_id, hit, rule_id, version, original_rule_id, discarded_at, via) VALUES (?, ?, 'duplicate', ?, 2, ?, ?, 'rerun')").run(id, policy, duplicate, original, NOW.toISOString());
}

describe("a proposal others were rejected behind (D480, S1)", () => {
  it("is not retired without a successor by a newer source version, and the database refuses it", async () => {
    const opened: Stores[] = [];
    try {
      const s = scope(opened);
      const [original, other, agent] = [await s.extracted(KEPT, 1), await s.extracted(DROPPED, 1), await s.byAgent(AGENT)].map((r) => idOf("ref" in r ? r.ref : ""));
      rejectBehind(s.db, original ?? "", agent ?? "");
      s.refresh("Eine ganz andere Mail.");
      expect(s.port.retireOutdated("acme", MAIL, 2, s.job(2))).toBe(1);
      expect(s.replaced(other ?? "")).toMatchObject({ by_rule_id: null });
      expect(s.replaced(original ?? "")).toBeUndefined();
      expect(s.open(original ?? "")).toBe(true);
      expect(() => s.db.prepare("INSERT INTO proposal_replaced (rule_id, version, by_rule_id, cause, source_version, replaced_at) VALUES (?, (SELECT version FROM current_version WHERE rule_id = ?), NULL, 'source-version', 2, ?)").run(original, original, NOW.toISOString())).toThrow(/is-original/);
    } finally {
      closeAll(opened);
    }
  });

  it.each([
    ["another statement is filed beside it", "Die Mail sagt etwas anderes.", false, 0],
    ["the same words without a relation that was left out are filed beside it (D502)", `Die Mail sagt: ${KEPT}`, false, 1],
    ["the same statement takes its place and is kept in turn", `Die Mail sagt: ${KEPT}`, true, 0],
  ])("its quote from a newer version: %s", async (_, statement, takes, dropped) => {
    const opened: Stores[] = [];
    try {
      const s = scope(opened);
      const [original, agent] = [await s.extracted(KEPT, 1), await s.byAgent(AGENT)].map((r) => idOf("ref" in r ? r.ref : ""));
      rejectBehind(s.db, original ?? "", agent ?? "");
      s.refresh(`${KEPT} ${DROPPED} ${AGENT} Neu dazu ein Satz.`);
      const fresh = await s.extracted(KEPT, 2, "2026-01-05T09:00:00Z", statement, dropped);
      expect(fresh.outcome).toBe("created");
      const next = idOf("ref" in fresh ? fresh.ref : "");
      expect(s.open(original ?? "")).toBe(!takes);
      expect(s.open(next)).toBe(true);
      expect(isDiscardOriginal(s.db, next)).toBe(takes);
      expect(fallenOriginals(s.db).fallen).toEqual([]);
      // The key of the quote names the new one, as after any takeover.
      expect((await s.extracted(KEPT, 2, "2026-01-05T09:00:00Z", statement)).outcome).toBe("duplicate");
    } finally {
      closeAll(opened);
    }
  });
});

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

  it("a proposal a person confirmed stays, and its quote extracted again from the newer version is a duplicate (case 4)", async () => {
    const opened: Stores[] = [];
    try {
      const s = scope(opened);
      const open = await s.extracted(KEPT, 1);
      const confirmed = await s.extracted(DROPPED, 1);
      const [openId, confirmedId] = [open, confirmed].map((r) => idOf("ref" in r ? r.ref : ""));
      expect(s.confirm(confirmedId ?? "")).toMatchObject({ ok: true });
      s.refresh(`${KEPT} ${DROPPED} Neu dazu ein Satz.`);
      expect(s.port.retireOutdated("acme", MAIL, 2, s.job(2))).toBe(1);
      expect(s.replaced(openId ?? "")).toMatchObject({ cause: "source-version", by_rule_id: null });
      expect(s.replaced(confirmedId ?? "")).toBeUndefined();
      expect((await s.extracted(DROPPED, 2)).outcome).toBe("duplicate");
      expect(s.replaced(confirmedId ?? "")).toBeUndefined();
      expect(s.db.prepare("SELECT status FROM current_version WHERE rule_id = ?").pluck().get(confirmedId)).toBe("confirmed");
    } finally {
      closeAll(opened);
    }
  });

  it("an automatically adopted proposal stays, and its quote extracted again from the newer version is a duplicate (case 4)", async () => {
    const opened: Stores[] = [];
    try {
      const s = scope(opened, false, true);
      const adopted = await s.extracted(KEPT, 1);
      expect(adopted).toMatchObject({ outcome: "created", status: "confirmed" });
      const adoptedId = idOf("ref" in adopted ? adopted.ref : "");
      s.refresh(`${KEPT} Neu dazu ein Satz.`);
      expect(s.port.retireOutdated("acme", MAIL, 2, s.job(2))).toBe(0);
      expect((await s.extracted(KEPT, 2)).outcome).toBe("duplicate");
      expect(s.replaced(adoptedId)).toBeUndefined();
      expect(s.db.prepare("SELECT status FROM current_version WHERE rule_id = ?").pluck().get(adoptedId)).toBe("confirmed");
    } finally {
      closeAll(opened);
    }
  });

  it("a redaction keeps the proposal_replaced rows of both causes, and a redacted open proposal is not retired (case 11)", async () => {
    const opened: Stores[] = [];
    try {
      const s = scope(opened);
      const taken = await s.extracted(KEPT, 1);
      const dropped = await s.extracted(DROPPED, 1);
      const redacted = await s.extracted(AGENT, 1);
      const [takenId, droppedId, redactedId] = [taken, dropped, redacted].map((r) => idOf("ref" in r ? r.ref : ""));
      tombstone(s.db, `rule/${redactedId ?? ""}`);
      s.refresh(`${KEPT} Neu dazu ein Satz.`);
      const fresh = await s.extracted(KEPT, 2, "2026-02-09T09:00:00Z");
      const freshId = idOf("ref" in fresh ? fresh.ref : "");
      expect(s.port.retireOutdated("acme", MAIL, 2, s.job(2))).toBe(1);
      expect(s.replaced(redactedId ?? "")).toBeUndefined();
      const rows = s.db.prepare("SELECT * FROM proposal_replaced ORDER BY rule_id").all();
      expect(rows).toHaveLength(2);
      for (const target of [takenId, droppedId, freshId]) tombstone(s.db, `rule/${target ?? ""}`);
      expect(s.db.prepare("SELECT * FROM proposal_replaced ORDER BY rule_id").all()).toEqual(rows);
      expect(s.replaced(takenId ?? "")).toEqual({ version: 1, by_rule_id: freshId, cause: "source-version", source_version: 2 });
      expect(s.replaced(droppedId ?? "")).toEqual({ version: 1, by_rule_id: null, cause: "source-version", source_version: 2 });
    } finally {
      closeAll(opened);
    }
  });

  it("a quote version 2 dropped and version 3 says again is filed as a new open proposal a person can decide", async () => {
    const opened: Stores[] = [];
    try {
      const s = scope(opened);
      const first = await s.extracted(DROPPED, 1);
      const firstId = idOf("ref" in first ? first.ref : "");
      s.refresh(`${KEPT} ${AGENT}`);
      expect(s.port.retireOutdated("acme", MAIL, 2, s.job(2))).toBe(1);
      // Replaced without successor, it holds no key any more: otherwise the quote would answer duplicate with it forever.
      expect(s.db.prepare("SELECT count(*) FROM proposal_key WHERE rule_id = ?").pluck().get(firstId)).toBe(0);
      s.refresh(`${KEPT} ${DROPPED} ${AGENT}`);
      const again = await s.extracted(DROPPED, 3);
      expect(again).toMatchObject({ outcome: "created", status: "proposed" });
      const againId = idOf("ref" in again ? again.ref : "");
      expect(againId).not.toBe(firstId);
      expect(s.open(againId)).toBe(true);
      expect(s.db.prepare("SELECT rule_id FROM proposal_key").pluck().all()).toEqual([againId]);
      expect(s.confirm(againId)).toMatchObject({ ok: true });
      expect(s.replaced(firstId)).toMatchObject({ by_rule_id: null, cause: "source-version", source_version: 2 });
    } finally {
      closeAll(opened);
    }
  });

  it("an expired proposal a newer version retired is never replaced a second time: the same quote again is filed anew", async () => {
    const opened: Stores[] = [];
    try {
      const s = scope(opened);
      const first = await s.extracted(DROPPED, 1);
      const firstId = idOf("ref" in first ? first.ref : "");
      s.db.prepare("INSERT INTO proposal_expiry (rule_id, version, expired_at, ttl_days) VALUES (?, 1, ?, 14)").run(firstId, NOW.toISOString());
      s.refresh(KEPT);
      // Expired ones are retired too: the newest version no longer says the quote, so a restore would have no source.
      expect(s.port.retireOutdated("acme", MAIL, 2, s.job(2))).toBe(1);
      s.refresh(`${KEPT} ${DROPPED}`);
      const again = await s.extracted(DROPPED, 3);
      expect(again).toMatchObject({ outcome: "created", status: "proposed" });
      const againId = idOf("ref" in again ? again.ref : "");
      expect(s.open(againId)).toBe(true);
      expect(s.db.prepare("SELECT count(*) FROM proposal_replaced WHERE rule_id = ?").pluck().get(firstId)).toBe(1);
      expect(s.replaced(firstId)).toMatchObject({ by_rule_id: null, cause: "source-version", source_version: 2 });
    } finally {
      closeAll(opened);
    }
  });

  it("known behaviour (D410): a quote the newer version still says but the model did not repeat is retired without successor", async () => {
    const opened: Stores[] = [];
    try {
      // The model sees the earlier entries in PREVIOUS ENTRIES (src/extraction/prompt.ts) and is asked to repeat
      // those its window still carries; an entry it leaves out is retired, even though its quote is unchanged.
      const s = scope(opened);
      const kept = await s.extracted(KEPT, 1);
      const keptId = idOf("ref" in kept ? kept.ref : "");
      s.refresh(`${KEPT} ${DROPPED} ${AGENT} Neu dazu ein Satz.`);
      expect(JSON.stringify(readSourceVersion(s.db, MAIL, 2))).toContain(KEPT);
      expect(s.port.retireOutdated("acme", MAIL, 2, s.job(2))).toBe(1);
      expect(s.replaced(keptId)).toEqual({ version: 1, by_rule_id: null, cause: "source-version", source_version: 2 });
      expect(s.open(keptId)).toBe(false);
      expect(s.confirm(keptId)).toMatchObject({ ok: false, error: { status: 409, code: "source-version-replaced" } });
    } finally {
      closeAll(opened);
    }
  });
});

describe("the same statement of the same source with an expired or outdated head (D437 with D393, D410)", () => {
  const STATEMENT = "Die Lieferzeit der Paletten wird bis Montag abgefragt.";
  const NEW = "Neu dazu: die Paletten kommen ab Mai auf Rechnung.";
  const DAY_MS = 86_400_000;

  it("an expired head gives way to the same statement under another quote; restoring it answers proposed-again", async () => {
    const opened: Stores[] = [];
    try {
      const s = scope(opened);
      const head = await s.extracted(KEPT, 1, undefined, STATEMENT);
      const headId = idOf("ref" in head ? head.ref : "");
      expect(expireProposals(s.db, ApprovalConfig.parse({ mode: "autonomous" }), new Date(NOW.getTime() + 15 * DAY_MS))).toBe(1);
      const fresh = await s.extracted(DROPPED, 1, undefined, STATEMENT);
      expect(fresh).toMatchObject({ outcome: "created" });
      const freshId = idOf("ref" in fresh ? fresh.ref : "");
      expect(s.replaced(headId)).toMatchObject({ by_rule_id: freshId, cause: "expired" });
      expect(restoreProposal(s.db, headId, 1, { grantId: "person:1", identity: "anna@example.org" }, NOW)).toEqual({ ok: false, code: "proposed-again", current: { id: freshId, version: 1 } });
    } finally {
      closeAll(opened);
    }
  });

  it("a head of version 1 is replaced by the same statement under a new quote of version 2; the successor holds every quote", async () => {
    const opened: Stores[] = [];
    try {
      const s = scope(opened);
      const head = await s.extracted(KEPT, 1, undefined, STATEMENT);
      const headId = idOf("ref" in head ? head.ref : "");
      s.refresh(`${KEPT} ${DROPPED} ${AGENT} ${NEW}`);
      const fresh = await s.extracted(NEW, 2, undefined, STATEMENT);
      expect(fresh).toMatchObject({ outcome: "created" });
      const freshId = idOf("ref" in fresh ? fresh.ref : "");
      expect(s.replaced(headId)).toEqual({ version: 1, by_rule_id: freshId, cause: "source-version", source_version: 2 });
      expect(s.db.prepare("SELECT rule_id FROM proposal_key WHERE source_id = ?").pluck().all(MAIL)).toEqual([freshId, freshId]);
      // The old quote, extracted again from version 2, answers with the successor, not with the replaced head.
      expect(await s.extracted(KEPT, 2, undefined, STATEMENT)).toEqual({ outcome: "duplicate", ref: `rule/${freshId}@1` });
      expect(rulePage(s.db, "acme", freshId, SETTINGS, NOW)?.furtherEvidence).toBe(1);
    } finally {
      closeAll(opened);
    }
  });

  it("a confirmed head keeps the same statement of version 2 away as further evidence", async () => {
    const opened: Stores[] = [];
    try {
      const s = scope(opened);
      const head = await s.extracted(KEPT, 1, undefined, STATEMENT);
      const headId = idOf("ref" in head ? head.ref : "");
      expect(s.confirm(headId).ok).toBe(true);
      s.refresh(`${KEPT} ${DROPPED} ${AGENT} ${NEW}`);
      const version = s.db.prepare("SELECT max(version) FROM rule_version WHERE rule_id = ?").pluck().get(headId) as number;
      expect(await s.extracted(NEW, 2, undefined, STATEMENT)).toEqual({ outcome: "duplicate", ref: `rule/${headId}@${String(version)}`, match: "statement" });
      expect(s.replaced(headId)).toBeUndefined();
    } finally {
      closeAll(opened);
    }
  });
});
