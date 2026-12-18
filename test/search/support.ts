import type { Db } from "../../src/db/connection.js";
import type { EntryKind } from "../../src/contracts/kinds.js";
import { reindexRule } from "../../src/db/fts.js";
import { jsonLogger, type Logger } from "../../src/log.js";
import { resolveOptions } from "../../src/search/lexical/options.js";
import { NO_STAGES, search, type SearchCaller, type SearchDeps, type SearchOutput, type SearchRunSettings, type SearchStages } from "../../src/search/search.js";
import { SearchRequest, SearchResponse } from "../../src/search/schemas.js";
import { insert, jamieSource, NOW, openStores, ruleRow, tempDir, version, type Stores } from "../support/db.js";

const SYNONYMS = [["schwarz", "tiefschwarz", "RAL 9005"]];
const LANGUAGES = ["de", "en"] as const;

/** Stage a at the `groundnote.json` defaults: lexical stage with default switches, no minimum coverage. */
export const SETTINGS: SearchRunSettings = {
  zone: "Europe/Berlin",
  synonyms: SYNONYMS,
  languages: LANGUAGES,
  minCoverage: 0,
  recheckAfterDays: 180,
  proposedMinConfidence: null,
  lexical: resolveOptions({ synonyms: SYNONYMS, languages: LANGUAGES }),
};

export const CALLER = { grantId: "service:1", kind: "service", channel: "api" } as const;

/** Created scopes `acme` and `beta`, each with source `jamie:m1`. */
export function searchScopes(): { stores: Stores; acme: Db; beta: Db } {
  const stores = openStores(tempDir("groundnote-search-"));
  stores.scopes.create("acme");
  stores.scopes.create("beta");
  const acme = stores.scopes.open("acme");
  const beta = stores.scopes.open("beta");
  insert(acme, "source", jamieSource());
  insert(beta, "source", jamieSource());
  return { stores, acme, beta };
}

export interface RuleSpec {
  scope?: string;
  status: "proposed" | "confirmed" | "rejected";
  statement?: string;
  keywords?: string[];
  relations?: { kind: string; name: string; ref: string | null }[];
  quote?: string;
  speaker?: string;
  sourceId?: string;
  timestampS?: number | null;
  kind?: EntryKind;
  /** Stored `details` of the kind (docs/memory.md §3); none for rule and note. */
  details?: object;
  validFrom?: string;
  saidAt?: string;
  supersedes?: string;
  createdAt?: string;
  decidedAt?: string;
}

function nextSeq(db: Db): number {
  const { n } = db.prepare("SELECT coalesce(max(seq), 0) + 1 AS n FROM rule").get() as { n: number };
  return n;
}

/** Inserts a rule through the db layer: v1 proposed, then a confirm/reject decision if asked. */
export function addRule(db: Db, spec: RuleSpec): string {
  const scope = spec.scope ?? "acme";
  const seq = nextSeq(db);
  const row = ruleRow(seq, scope);
  const id = String(row.id);
  insert(db, "rule", { ...row, created_at: spec.createdAt ?? "2026-03-12T10:00:00Z" });
  const base = {
    rule_id: id,
    statement: spec.statement ?? "Ask for the delivery time before ordering black hooks.",
    keywords: JSON.stringify(spec.keywords ?? ["haken", "lieferzeit"]),
    relations: JSON.stringify(spec.relations ?? []),
    kind: spec.kind ?? "rule",
    valid_from: spec.validFrom ?? "2026-03-12",
    said_at: spec.saidAt ?? "2026-03-12T09:02:00Z",
    supersedes: spec.supersedes ?? null,
    ...(spec.quote === undefined ? {} : { quote: spec.quote }),
    ...(spec.speaker === undefined ? {} : { speaker: spec.speaker }),
    ...(spec.sourceId === undefined ? {} : { source_id: spec.sourceId }),
    ...(spec.timestampS === undefined ? {} : { timestamp_s: spec.timestampS }),
    ...(spec.details === undefined ? {} : { details: JSON.stringify(spec.details) }),
  };
  insert(db, "rule_version", version(base));
  if (spec.status !== "proposed") {
    const decided = spec.decidedAt ?? "2026-10-01T08:00:00Z";
    insert(db, "rule_version", version({
      ...base,
      version: 2,
      status: spec.status,
      reason: spec.status,
      changed_at: decided,
    }));
    insert(db, "decision", {
      origin: "grant",
      rule_id: id,
      version: 1,
      kind: spec.status === "confirmed" ? "confirm" : "reject",
      decided_by: "person:1",
      decided_by_identity: "reviewer@example.org",
      decided_at: decided,
      reason: spec.status === "rejected" ? "wrong" : null,
      new_version: 2,
    });
  }
  reindexRule(db, id, SETTINGS.lexical);
  return id;
}

/** Writes the superseded version of `predecessor` pointing at `successor` (section 6.4). */
export function supersede(db: Db, predecessor: string, successor: string, validUntil: string): void {
  const current = db
    .prepare("SELECT * FROM current_version WHERE rule_id = ?")
    .get(predecessor) as Record<string, string | number | null>;
  insert(db, "rule_version", {
    ...current,
    version: Number(current.version) + 1,
    status: "superseded",
    valid_until: validUntil,
    expires_on: null,
    superseded_by: successor,
    reason: `superseded by rule/${successor}`,
    changed_at: "2026-10-02T08:00:00Z",
  });
  reindexRule(db, predecessor, SETTINGS.lexical);
}

/** A classification of version 1 with these exceptions: the default view holds a proposal without one (§17.2). */
export function addClassification(db: Db, ruleId: string, exceptions: readonly string[] = [], patterns: readonly string[] = []): void {
  insert(db, "classification", {
    rule_id: ruleId, version: 1, ruleset: "r1", mode: "manual", classes: "[]", exceptions: JSON.stringify(exceptions), patterns: JSON.stringify(patterns),
    detector: "[]", sender: "none", sender_basis: "none", model: null, outcome: "review", reasons: '["review"]', basis: "manual",
    classified_at: "2026-03-12T10:00:00Z",
  });
}

export function addReview(db: Db, ruleId: string, versionNo: number, decidedAt: string): void {
  insert(db, "decision", {
    origin: "grant",
    rule_id: ruleId,
    version: versionNo,
    kind: "review",
    decided_by: "person:1",
    decided_by_identity: "reviewer@example.org",
    decided_at: decidedAt,
    reason: null,
    new_version: null,
  });
}

/** Parses the request like the route does, runs the search and checks the response shape. */
export async function run(
  stores: Stores,
  body: Record<string, unknown>,
  now: Date = NOW,
  settings: SearchRunSettings = SETTINGS,
  stages: SearchStages = NO_STAGES,
  extra: { log?: Logger; monotonic?: () => number; caller?: SearchCaller; output?: SearchOutput; delivered?: SearchDeps["delivered"] } = {},
): Promise<SearchResponse> {
  const request = SearchRequest.parse(body);
  const response = await search({ scopes: stores.scopes, settings, stages, now: () => now, log: extra.log ?? jsonLogger(() => undefined), ...(extra.monotonic === undefined ? {} : { monotonic: extra.monotonic }), ...(extra.output === undefined ? {} : { output: extra.output }), ...(extra.delivered === undefined ? {} : { delivered: extra.delivered }) }, extra.caller ?? CALLER, request);
  return SearchResponse.parse(response);
}
