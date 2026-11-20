import { ApprovalConfig } from "../../../src/config/approval.js";
import { parseConfig } from "../../../src/config/file.js";
import type { Db } from "../../../src/db/connection.js";
import { decide } from "../../../src/decision/decide.js";
import { intake } from "../../../src/decision/policy/intake.js";
import { storeAndRefresh, type StoreAndRefreshResult } from "../../../src/decision/policy/source-refresh.js";
import { ProposalRequest } from "../../../src/domain/proposal-schemas.js";
import { searchSettings } from "../../../src/domain/rules.js";
import { SourceRequest } from "../../../src/domain/source-schemas.js";
import { jsonLogger } from "../../../src/log.js";
import { closeStores, NOW, openStores, tempDir, type Stores } from "../../support/db.js";
import { validConfig } from "../../support/config.js";
import { DECIDE_STRUCTURE } from "../../memory/identity/support.js";

export const SETTINGS = searchSettings(parseConfig(validConfig()));
export const SOURCE_ID = "jamie:m-7";
export const FEEDER = "feeder:jamie-1";
export const QUOTE = "bei den schwarzen Haken müssen wir immer erst die Lieferzeit abfragen";
export const NEUTRAL = "Ask for the delivery time before ordering black hooks.";
export const PRICING = "Rabatt auf schwarze Haken nur nach Rücksprache geben.";
export const ANNA = { name: "Anna Beispiel", address: "anna@example.org" };
export const BOB = { name: "Bob Gast", address: "bob@example.com" };

export type Segments = { start_s: number; speaker: string | null; text: string }[];

/** The quote at 118 s, said by `speaker`, in a meeting with greeting and answer around it. */
export function meeting(speaker: string | null, words = `${QUOTE}.`, start = 118): Segments {
  return [
    { start_s: 0, speaker: "Anna Beispiel", text: "Guten Morgen." },
    { start_s: start, speaker, text: words },
    { start_s: start + 5, speaker: null, text: "Ja." },
  ];
}

export function jamieSource(segments: Segments, participants: readonly { name: string; address: string | null }[] = [ANNA, BOB], title = "Weekly"): SourceRequest {
  return SourceRequest.parse({
    scope: "acme",
    source: { kind: "jamie", id: SOURCE_ID, title, occurred_at: "2026-03-12T09:00:00Z", sender: null, link: null },
    segments,
    participants,
    attachments: [],
  });
}

export function approval(mode: string, extra: Record<string, unknown> = {}): ApprovalConfig {
  return ApprovalConfig.parse({ mode, scopes: { acme: { mode, internal_participants: [ANNA.address] } }, ...extra });
}

export function proposal(overrides: Record<string, unknown> = {}): ProposalRequest {
  return ProposalRequest.parse({
    scope: "acme",
    kind: "rule",
    statement: NEUTRAL,
    source: { kind: "jamie", id: SOURCE_ID, quote: QUOTE, timestamp_s: 120, link: null },
    said_at: "2026-03-12T09:02:00Z",
    speaker: "Bob Gast",
    relations: [{ kind: "product", name: "Haken RAL 9005", ref: null }],
    keywords: ["haken", "lieferzeit"],
    valid_from: "2026-03-12",
    supersedes: null,
    ...overrides,
  }) as ProposalRequest;
}

export interface VersionRow {
  version: number;
  status: string;
  speaker: string | null;
  reason: string;
  changed_by: string;
}

export interface Refresher {
  db: Db;
  stores: Stores;
  logs: string[];
  config: { current: ApprovalConfig | undefined };
  store(request: SourceRequest, feeder?: string, now?: Date): StoreAndRefreshResult;
  propose(overrides?: Record<string, unknown>, now?: Date): string;
  person(id: string, decision: "confirm" | "reject", version: number): void;
  versions(id: string): VersionRow[];
  checks(id: string): { rule_version: number; source_version: number; outcome: string }[];
  classifications(id: string): { version: number; outcome: string; basis: string; exceptions: string; patterns: string; detector: string; reasons: string; sender_basis: string }[];
  decisions(id: string): number;
  status(id: string): string;
}

const opened: Stores[] = [];

export function closeRefreshers(): void {
  for (const s of opened.splice(0)) closeStores(s);
}

export function refresher(config: ApprovalConfig | undefined, first: SourceRequest | null = jamieSource(meeting("Bob Gast"))): Refresher {
  const stores = openStores(tempDir());
  opened.push(stores);
  stores.scopes.create("acme");
  const db = stores.scopes.open("acme");
  const logs: string[] = [];
  const holder = { current: config };
  const log = jsonLogger((line) => logs.push(line), () => NOW);
  const store = (request: SourceRequest, feeder = FEEDER, now = NOW): StoreAndRefreshResult =>
    storeAndRefresh(db, request, { feeder, now, search: SETTINGS, approval: holder.current, release: undefined, agentEmails: new Set<string>(), log });
  if (first !== null) {
    const stored = store(first);
    if (!stored.ok) throw new Error(stored.conflict);
  }
  return {
    db,
    stores,
    logs,
    config: holder,
    store,
    propose: (overrides = {}, now = NOW) => {
      const result = intake(db, proposal(overrides), {
        channel: "mcp",
        grantId: "service:1",
        rights: ["read", "propose"],
        now,
        publicUrl: "https://groundnote.example.org",
        search: SETTINGS,
        approval: holder.current,
        feeders: [],
        release: undefined, agentEmails: new Set<string>(), log,
      });
      if (!result.ok) throw new Error(result.refusal);
      return result.created.ref.replace(/^rule\/(.+)@\d+$/, "$1");
    },
    person: (id, decision, version) => {
      const request = decision === "confirm" ? ({ decision, version } as const) : ({ decision, version, reason: "falsch verstanden" } as const);
      const result = decide(db, id, request, { grantId: "person:1", identity: "anna@example.org", now: NOW, lexical: SETTINGS.lexical, structure: DECIDE_STRUCTURE });
      if (!result.ok) throw new Error(result.error.code);
    },
    versions: (id) => db.prepare("SELECT version, status, speaker, reason, changed_by FROM rule_version WHERE rule_id = ? ORDER BY version").all(id) as VersionRow[],
    checks: (id) =>
      db.prepare("SELECT rule_version, source_version, outcome FROM rule_source_check WHERE rule_id = ? ORDER BY id").all(id) as { rule_version: number; source_version: number; outcome: string }[],
    classifications: (id) =>
      db.prepare("SELECT version, outcome, basis, exceptions, patterns, detector, reasons, sender_basis FROM classification WHERE rule_id = ? ORDER BY version").all(id) as ReturnType<Refresher["classifications"]>,
    decisions: (id) => (db.prepare("SELECT count(*) AS n FROM decision WHERE rule_id = ?").get(id) as { n: number }).n,
    status: (id) => (db.prepare("SELECT status FROM current_version WHERE rule_id = ?").get(id) as { status: string }).status,
  };
}
