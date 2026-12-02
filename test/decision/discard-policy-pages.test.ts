import { afterEach, describe, expect, it } from "vitest";
import { ApprovalConfig } from "../../src/config/approval.js";
import { parseConfig } from "../../src/config/file.js";
import type { Db } from "../../src/db/connection.js";
import type { Grant } from "../../src/db/ops-store.js";
import { applyDiscardPolicies } from "../../src/decision/discard-apply.js";
import { attestDiscardPolicy, draftDiscardPolicy, previewDiscardPolicy } from "../../src/decision/discard-attest.js";
import { intake } from "../../src/decision/policy/intake.js";
import { absorbCorroborating } from "../../src/domain/kinds/proposal-port.js";
import { ProposalRequest } from "../../src/domain/proposal-schemas.js";
import { searchSettings } from "../../src/domain/rules.js";
import { SourceRequest } from "../../src/domain/source-schemas.js";
import { storeSource } from "../../src/domain/sources.js";
import { jsonLogger } from "../../src/log.js";
import { discardTick, type DiscardTickState, type DiscardWiring } from "../../src/main.js";
import { DEFAULT_OPTIONS } from "../../src/search/lexical/options.js";
import { DiscardFilter } from "../../src/trust/discard-schemas.js";
import { mailRequest } from "../domain/sources-fixtures.js";
import { closeStores, NOW, openStores, tempDir, type Stores } from "../support/db.js";
import { validConfig } from "../support/config.js";

// A discard policy whose set is larger than one apply page (approval-modes.md §17, #432 R4, R8): `next_after` per policy,
// the tick's cursor, and the halt of a policy whose attester no longer decides, logged once. Mails and lines are invented.

const SETTINGS = searchSettings(parseConfig(validConfig()));
const TRUSTED = "mx.example.org; dmarc=pass header.from=example.org";
const MANUAL = ApprovalConfig.parse({ mode: "manual", internal_senders: ["example.org"], authserv_ids: ["mx.example.org"] });
// A page of 40 instead of DISCARD_PAGE (200): every proposal of the set passes intake, the dry run, the attestation and
// the apply, and a set beyond 200 (217) took 23–61 s on CI against the 60 s timeout (run 46756280307).
const PAGE = 40;
const SOURCES = 2;
const PER_SOURCE = 31;
const TOTAL = SOURCES * PER_SOURCE;
const CONSONANTS = "bdfgklmnprstvz";
const VOWELS = "aeiou";
/** An invented name of its own per number: lines that share words read as one claim and its contradiction. */
function name(n: number): string {
  const syllable = (k: number) => `${CONSONANTS[k % CONSONANTS.length] ?? ""}${VOWELS[Math.floor(k / CONSONANTS.length) % VOWELS.length] ?? ""}`;
  const word = `${syllable(n % 70)}${syllable(Math.floor(n / 70) + 7)}${syllable((n * 13) % 70)}`;
  return `${word.charAt(0).toUpperCase()}${word.slice(1)}`;
}

const ANNA: Grant = {
  id: "person:1",
  kind: "person",
  auth: "email",
  identity: "anna@example.org",
  scopes: ["acme"],
  rights: ["read", "decide"],
  label: null,
  active: true,
  createdAt: "2026-11-01T08:00:00.000Z",
  disabledAt: null,
  expiresAt: null,
};

const opened: Stores[] = [];
afterEach(() => {
  for (const s of opened.splice(0)) closeStores(s);
});

const log = () => jsonLogger(() => undefined, () => NOW);

function file(db: Db, source: string, line: string): void {
  const request = ProposalRequest.parse({
    scope: "acme",
    kind: "rule",
    statement: line,
    source: { kind: "mail", id: source, quote: line, link: null },
    said_at: "2026-03-12T09:00:00Z",
    speaker: null,
    relations: [],
    keywords: [],
    valid_from: "2026-03-12",
    supersedes: null,
  });
  const context = { channel: "mcp" as const, grantId: "service:1", rights: ["read" as const, "propose" as const], now: NOW, publicUrl: "https://groundnote.example.org", search: SETTINGS, approval: MANUAL, feeders: [], release: undefined, agentEmails: new Set<string>(), log: log() };
  const result = intake(db, request, context);
  if (!result.ok) throw new Error(`refused: ${result.refusal}`);
}

/** Two mails of 31 lines each: every proposal raises volume, and the first page ends inside the second mail. */
function largeBacklog(): { stores: Stores; db: Db } {
  const stores = openStores(tempDir());
  opened.push(stores);
  stores.scopes.create("acme");
  const db = stores.scopes.open("acme");
  Array.from({ length: SOURCES }, (_, s) => s).forEach((s) => {
    const id = `mail:<stapel${String(s)}@example.org>`;
    const lines = Array.from({ length: PER_SOURCE }, (_, i) => `Das Bauteil ${name(s * PER_SOURCE + i)} kommt vom Händler ${name(500 + s * PER_SOURCE + i)}.`);
    const mail = mailRequest({ scope: "acme", text: lines.join("\n"), attachments: [] });
    const auth = { from: `stapel${String(s)}@example.org`, authentication_results: [TRUSTED] };
    const stored = storeSource(db, SourceRequest.parse({ ...mail, source: { ...(mail.source as object), id, auth } }), { feeder: "service:1", now: NOW });
    if (!stored.ok) throw new Error(stored.conflict);
    for (const line of lines) file(db, id, line);
  });
  return { stores, db };
}

function attest(db: Db): number {
  const read = { now: NOW, search: SETTINGS, approval: MANUAL, feeders: [], log: log() };
  const drafted = draftDiscardPolicy(db, "acme", DiscardFilter.parse({ exception: "volume", source_kind: "mail" }), NOW);
  if (!drafted.ok) throw new Error(drafted.error.code);
  const preview = previewDiscardPolicy(db, "acme", drafted.policy.id, read);
  if (!preview.ok) throw new Error(preview.error.code);
  const request = { id: drafted.policy.id, policySha256: drafted.policy.policy_sha256, dryRunCount: preview.preview.dry_run_count, matchSha256: preview.preview.match_sha256 };
  const person = { grantId: ANNA.id, identity: ANNA.identity, agentEmails: new Set<string>(), via: "cli" as const };
  expect(preview.preview).toMatchObject({ dry_run_count: TOTAL, skipped: {} });
  const outcome = attestDiscardPolicy(db, "acme", person, request, read);
  if (!outcome.ok) throw new Error(outcome.error.code);
  return drafted.policy.id;
}

function wiring(grants: () => Grant[], logs: string[]): DiscardWiring {
  const logger = jsonLogger((line) => logs.push(line), () => NOW);
  return {
    follow: () => ({ now: NOW, search: SETTINGS, approval: MANUAL, feeders: [], release: undefined, log: logger, absorb: absorbCorroborating, agentEmails: new Set() }),
    lexical: DEFAULT_OPTIONS,
    approval: MANUAL,
    ops: { listGrants: grants },
    agentEmails: new Set(),
    page: PAGE,
  };
}

describe("discard policy over more than one page (#432 R4, R8)", () => {
  it("names next_after per policy, and the tick carries it as its cursor until the set is done", () => {
    const { stores, db } = largeBacklog();
    const id = attest(db);
    expect(db.prepare("SELECT count(*) FROM discard_policy_member").pluck().get()).toBe(TOTAL);
    const context = { ...wiring(() => [ANNA], []).follow(), lexical: DEFAULT_OPTIONS, structure: { approval: MANUAL, scope: "acme", zone: "Europe/Berlin", log: log() }, attesterActive: () => true, page: PAGE };
    const dry = applyDiscardPolicies(db, "acme", context, { after: 0, dryRun: true, startedBy: "ops" });
    expect(dry.policies[0]?.examined).toBe(PAGE);
    const firstPage = dry.policies[0]?.next_after ?? null;
    expect(firstPage).not.toBeNull();
    // The dry run of the next place reads the rest.
    const rest = applyDiscardPolicies(db, "acme", context, { after: firstPage ?? 0, dryRun: true, startedBy: "ops", policy: id });
    expect(rest.policies[0]).toMatchObject({ examined: TOTAL - PAGE, next_after: null });
    const logs: string[] = [];
    const state: DiscardTickState = { cursors: new Map(), halted: new Set() };
    discardTick(stores.scopes, ["acme"], wiring(() => [ANNA], logs), log(), state);
    expect(state.cursors.get("acme")?.get(id)).toBe(firstPage);
    expect(db.prepare("SELECT count(*) FROM discard_policy_rejection").pluck().get()).toBe(PAGE);
    discardTick(stores.scopes, ["acme"], wiring(() => [ANNA], logs), log(), state);
    expect(state.cursors.get("acme")?.has(id)).toBe(false);
    expect(db.prepare("SELECT count(*) FROM discard_policy_rejection").pluck().get()).toBe(TOTAL);
  });

  it("logs the halt of a policy whose attester no longer decides once, not on every tick", () => {
    const { stores, db } = largeBacklog();
    const id = attest(db);
    const lines: string[] = [];
    const tickLog = jsonLogger((line) => lines.push(line), () => NOW);
    const state: DiscardTickState = { cursors: new Map(), halted: new Set() };
    const disabled = { ...ANNA, active: false, disabledAt: NOW.toISOString() };
    for (let i = 0; i < 3; i += 1) discardTick(stores.scopes, ["acme"], wiring(() => [disabled], []), tickLog, state);
    expect(lines.filter((line) => line.includes('"discard-policy-halted"'))).toHaveLength(1);
    expect(db.prepare("SELECT count(*) FROM decision").pluck().get()).toBe(0);
    // Active again: the policy runs and a later halt is logged again.
    discardTick(stores.scopes, ["acme"], wiring(() => [ANNA], []), tickLog, state);
    expect(state.halted.has(`acme ${String(id)}`)).toBe(false);
    discardTick(stores.scopes, ["acme"], wiring(() => [disabled], []), tickLog, state);
    expect(lines.filter((line) => line.includes('"discard-policy-halted"'))).toHaveLength(2);
  });
});
