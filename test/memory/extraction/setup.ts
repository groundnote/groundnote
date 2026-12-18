import { GraphConfig } from "../../../src/graph/config.js";
import { MemoryConfig } from "../../../src/config/memory/index.js";
import { FakeIdentityPort, FakeProposalPort } from "../../../src/contracts/fakes/index.js";
import type { Db } from "../../../src/db/connection.js";
import { jsonLogger } from "../../../src/log.js";
import type { PackEntry, PackEntrySource } from "../../../src/extraction/pack.js";
import type { ExtractionSettings } from "../../../src/extraction/profile.js";
import { ExtractionService } from "../../../src/extraction/service.js";
import { closeStores, insert, jamieSource, openStores, tempDir, type Stores } from "../../support/db.js";

/** One scope store with the extraction migration, a meeting source and the fakes of package 0. */

export const MODEL = "claude-sonnet-5-5";
export const SOURCE = "jamie:m1";
export const SEGMENTS = [
  { n: 1, start_s: 0, speaker: "Anna Beispiel", text: "Bernd, schickst du bis Freitag die Preisliste an den Einkauf?" },
  { n: 2, start_s: 12, speaker: "Bernd Muster", text: "Ja, mache ich, die Preisliste geht bis Freitag an den Einkauf raus." },
];

export function settingsWith(memory: Record<string, unknown> = {}, providers: string[] = ["anthropic", "typesafe"]): ExtractionSettings {
  return {
    ruleset: "r8",
    connectors: [],
    graph: GraphConfig.parse({}),
    zone: "Europe/Berlin",
    scopes: [
      { name: "acme", providers_allowed: providers as ExtractionSettings["scopes"][number]["providers_allowed"], reranker: true, search_order: "reranker", accept_mcp_sources: false, connected_externally: [] },
      { name: "beta", providers_allowed: ["anthropic"], reranker: false, search_order: "reranker", accept_mcp_sources: false, connected_externally: [] },
    ],
    memory: MemoryConfig.parse({
      extraction: { enabled: true, model: MODEL },
      scopes: { acme: { trait_keys: ["contact.preferred_channel"] } },
      ...memory,
    }),
  };
}

export class FakeEntries implements PackEntrySource {
  constructor(
    public candidateList: PackEntry[] = [],
    public sourceList: PackEntry[] = [],
  ) {}
  candidates(): Promise<readonly PackEntry[]> {
    return Promise.resolve(this.candidateList);
  }
  ofSource(): Promise<readonly PackEntry[]> {
    return Promise.resolve(this.sourceList);
  }
}

export interface World {
  stores: Stores;
  db: Db;
  now: { at: Date };
  settings: ExtractionSettings;
  identity: FakeIdentityPort;
  proposals: FakeProposalPort;
  entries: FakeEntries;
  logs: string[];
  service: ExtractionService;
  close(): void;
}

export function seedMeeting(db: Db, id = SOURCE, segments = SEGMENTS): void {
  insert(db, "source", jamieSource({ id, fetched_at: "2026-03-12T10:00:00Z" }));
  for (const s of segments) insert(db, "source_segment", { source_id: id, ...s });
  insert(db, "source_participant", { source_id: id, version: 1, n: 1, name: "Anna Beispiel", address: "anna@example.org" });
  insert(db, "source_participant", { source_id: id, version: 1, n: 2, name: "Bernd Muster", address: null });
}

export function world(settings: ExtractionSettings = settingsWith(), at = new Date("2026-03-12T12:00:00.000Z")): World {
  const stores = openStores(tempDir("groundnote-extraction-"));
  stores.scopes.create("acme");
  stores.scopes.create("beta");
  const db = stores.scopes.open("acme");
  const now = { at };
  const identity = new FakeIdentityPort();
  identity.add("entity/acme-e0001", "Anna Beispiel", [{ kind: "email", system: null, value: "anna@example.org" }]);
  const proposals = new FakeProposalPort();
  const entries = new FakeEntries();
  const logs: string[] = [];
  const log = jsonLogger((line) => logs.push(line), () => now.at);
  const service = new ExtractionService({ settings, scopes: stores.scopes, identity, proposals, entries, log, now: () => now.at });
  return { stores, db, now, settings, identity, proposals, entries, logs, service, close: () => { closeStores(stores); } };
}

export const READING = {
  context: "Einkauf von acme, Absprache zur neuen Preisliste im März.",
  questions: [
    { lang: "de", text: "Wer schickt die Preisliste an den Einkauf?" },
    { lang: "en", text: "Who sends the price list to purchasing?" },
  ],
  applies_when: null,
};

/** A commitment of Bernd, quoting segment 2. */
export function commitment(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    kind: "commitment",
    statement: "Bernd schickt die Preisliste bis Freitag an den Einkauf.",
    segment: 2,
    quote: "die Preisliste geht bis Freitag an den Einkauf raus",
    relations: [],
    keywords: ["preisliste"],
    valid_from: null,
    valid_until: null,
    supersedes: null,
    corroborates: [],
    answers: [],
    motivated_by: [],
    fulfils: [],
    reading: READING,
    details: { debtor: "new:1", creditor: "entity/acme-e0001", due: "2026-03-13", due_basis: "derived" },
    ...overrides,
  };
}

export const BERND = { handle: "new:1", type: "person", name: "Bernd Muster", aliases: [], participant: 2 };

export function result(entries: Record<string, unknown>[] = [commitment()], newEntities: Record<string, unknown>[] = [BERND]): string {
  return JSON.stringify({ nothing_found: false, entries, new_entities: newEntities });
}

export const USAGE = { input_tokens: 1000, output_tokens: 200, cost_usd: null };
