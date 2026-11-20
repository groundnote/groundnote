import { describe, expect, it } from "vitest";
import { EntryProposalBody } from "../../../src/contracts/kinds.js";
import type { EntryProposal } from "../../../src/contracts/ports.js";
import type { Db } from "../../../src/db/connection.js";
import { storeAndRefresh } from "../../../src/decision/policy/source-refresh.js";
import { MAX_OPEN_PROPOSALS_PER_SOURCE } from "../../../src/domain/proposals.js";
import { SourceRequest } from "../../../src/domain/source-schemas.js";
import { storeSource } from "../../../src/domain/sources.js";
import { jamieRequest, mailRequest } from "../../domain/sources-fixtures.js";
import { validFixture } from "../../fixtures/contracts/index.js";
import { closeAll, kindsPort, kindsScope, SETTINGS } from "../../memory/kinds/fixture.js";
import { NOW, type Stores } from "../../support/db.js";

/** D393: a new proposal that takes over the key of an expired one replaces it; the predecessor counts and refreshes no more. */

const MAIL = "mail:<replaced@example.org>";
const FEEDER = "service:0";
const silentLog = { info: () => undefined, warn: () => undefined, error: () => undefined } as never;
const sentences = (n: number): string[] => Array.from({ length: n }, (_, i) => `Satz${String(i)} bitte die Lieferzeit Nummer ${String(i)} abfragen.`);
const mail = (text: string): SourceRequest => SourceRequest.parse(mailRequest({ source: { ...(mailRequest().source as object), id: MAIL }, text, attachments: [] }));

function scope(opened: Stores[], text: string, first: SourceRequest = mail(text)) {
  const db = kindsScope(opened);
  const sourceId = first.source.id;
  const timestamp = first.source.kind === "jamie" ? 0 : null;
  const stored = storeSource(db, first, { feeder: FEEDER, now: NOW });
  if (!stored.ok) throw new Error(stored.conflict);
  const port = kindsPort({ db, judge: { judge: () => Promise.reject(new Error("no judge without support")) }, supportOn: false });
  const proposal = (quote: string): EntryProposal => ({
    scope: "acme",
    body: validFixture("proposals", "rule", EntryProposalBody),
    source: { id: sourceId, version: null, quote, timestamp_s: timestamp, link: null },
    origin: { by: "agent", grant: "grant-1", can_read: true },
    corroborates: [],
    answers: [],
    motivated_by: [],
    fulfils: [],
  });
  const expireAll = (): void => {
    for (const row of db.prepare("SELECT rule_id, version FROM open_proposal").all() as { rule_id: string; version: number }[]) {
      db.prepare("INSERT INTO proposal_expiry (rule_id, version, expired_at, ttl_days) VALUES (?, ?, ?, 1)").run(row.rule_id, row.version, NOW.toISOString());
    }
  };
  const refresh = (next: SourceRequest | string) => {
    const result = storeAndRefresh(db, typeof next === "string" ? mail(next) : next, { feeder: FEEDER, now: NOW, search: SETTINGS, approval: undefined, release: undefined, agentEmails: new Set<string>(), log: silentLog });
    if (!result.ok || result.refresh === null) throw new Error("expected a refresh");
    return result.refresh;
  };
  return { db, port, proposal, expireAll, refresh };
}

const ruleIdOf = (ref: string): string => ref.replace(/^rule\//, "").replace(/@\d+$/, "");
const versionOf = (db: Db, id: string): number => db.prepare("SELECT version FROM current_version WHERE rule_id = ?").pluck().get(id) as number;

describe("a proposal replaced by a new one of its quote (D393)", () => {
  it("keeps what counts towards the source limit and what a refresh walks at the limit, over three runs of the ttl", async () => {
    const opened: Stores[] = [];
    try {
      const words = sentences(MAX_OPEN_PROPOSALS_PER_SOURCE + 20);
      const s = scope(opened, words.join(" "));
      const quotes = words.map((w) => w.slice(0, -1));
      for (const q of quotes) await s.port.propose(s.proposal(q));
      for (let run = 1; run <= 3; run++) {
        s.expireAll();
        for (const q of quotes) await s.port.propose(s.proposal(q));
      }
      const count = (sql: string): number => s.db.prepare(sql).pluck().get(MAIL) as number;
      const proposed = count("SELECT count(*) FROM current_version c WHERE c.source_id = ? AND c.status = 'proposed'");
      const replaced = count("SELECT count(*) FROM proposal_replaced x JOIN current_version c ON c.rule_id = x.rule_id WHERE c.source_id = ?");
      const open = count("SELECT count(*) FROM open_proposal WHERE source_id = ?");
      const expiredStanding = count("SELECT count(*) FROM expired_proposal x JOIN current_version c ON c.rule_id = x.rule_id WHERE c.source_id = ? AND x.rule_id NOT IN (SELECT rule_id FROM proposal_replaced)");
      expect(proposed).toBe(4 * MAX_OPEN_PROPOSALS_PER_SOURCE);
      expect(replaced).toBe(3 * MAX_OPEN_PROPOSALS_PER_SOURCE);
      expect(open).toBeLessThanOrEqual(MAX_OPEN_PROPOSALS_PER_SOURCE);
      expect(expiredStanding).toBeLessThanOrEqual(MAX_OPEN_PROPOSALS_PER_SOURCE);
      expect(proposed - replaced).toBeLessThanOrEqual(MAX_OPEN_PROPOSALS_PER_SOURCE);
      const walked = s.refresh(`${words.join(" ")} Noch ein Satz.`).rules.filter((r) => r.action !== "terminal");
      expect(walked.length).toBeLessThanOrEqual(MAX_OPEN_PROPOSALS_PER_SOURCE);
    } finally {
      closeAll(opened);
    }
  });

  it("records the replacement once, in the filing's transaction, and a refresh passes the predecessor over as terminal", async () => {
    const opened: Stores[] = [];
    try {
      const [said = ""] = sentences(1);
      const s = scope(opened, said);
      const first = await s.port.propose(s.proposal(said.slice(0, -1)));
      if (first.outcome !== "created") throw new Error("expected created");
      s.expireAll();
      const again = await s.port.propose(s.proposal(said.slice(0, -1)));
      if (again.outcome !== "created") throw new Error("expected created");
      const [old, fresh] = [ruleIdOf(first.ref), ruleIdOf(again.ref)];
      expect(s.db.prepare("SELECT rule_id, version, by_rule_id, replaced_at FROM proposal_replaced").all()).toEqual([{ rule_id: old, version: 1, by_rule_id: fresh, replaced_at: NOW.toISOString() }]);
      const refreshed = s.refresh(`${said} Noch ein Satz.`);
      expect(refreshed.rules.find((r) => r.ref.startsWith(`rule/${old}@`))).toEqual({ ref: `rule/${old}@1`, action: "terminal" });
      expect(refreshed.rules.find((r) => r.ref.startsWith(`rule/${fresh}@`))?.action).not.toBe("terminal");
    } finally {
      closeAll(opened);
    }
  });

  it("a refresh that changes the speaker writes no new version of the predecessor, so it never opens again beside its successor", async () => {
    const opened: Stores[] = [];
    try {
      const said = "Die Lieferzeit der schwarzen Haken fragen wir vor der Bestellung ab.";
      const meeting = (speaker: string): SourceRequest => SourceRequest.parse(jamieRequest({ segments: [{ start_s: 0, speaker, text: said }] }));
      const s = scope(opened, said, meeting("Anna"));
      const first = await s.port.propose(s.proposal(said.slice(0, -1)));
      if (first.outcome !== "created") throw new Error("expected created");
      s.expireAll();
      const again = await s.port.propose(s.proposal(said.slice(0, -1)));
      if (again.outcome !== "created") throw new Error("expected created");
      const [old, fresh] = [ruleIdOf(first.ref), ruleIdOf(again.ref)];
      const refreshed = s.refresh(meeting("Bob"));
      expect(refreshed.rules.find((r) => r.ref.startsWith(`rule/${fresh}@`))?.action).toBe("speaker-updated");
      expect(refreshed.rules.find((r) => r.ref.startsWith(`rule/${old}@`))).toEqual({ ref: `rule/${old}@1`, action: "terminal" });
      expect(versionOf(s.db, old)).toBe(1);
      expect(s.db.prepare("SELECT rule_id FROM open_proposal").pluck().all()).toEqual([fresh]);
    } finally {
      closeAll(opened);
    }
  });
});
