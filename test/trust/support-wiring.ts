import { performance } from "node:perf_hooks";
import { parseConfig, type Config } from "../../src/config/file.js";
import { EntryProposalBody } from "../../src/contracts/kinds.js";
import type { Db } from "../../src/db/connection.js";
import { storeSource } from "../../src/domain/sources.js";
import { SourceRequest } from "../../src/domain/source-schemas.js";
import { jsonLogger } from "../../src/log.js";
import { memoryRuntime, NO_FETCH, type MemoryRuntime } from "../../src/memory/runtime.js";
import { jevClient } from "../../src/search/rerank/jev-client.js";
import { RerankStage } from "../../src/search/rerank/stage-c.js";
import { mailRequest } from "../domain/sources-fixtures.js";
import { validFixture } from "../fixtures/contracts/index.js";
import { kindsStores } from "../memory/kinds/fixture.js";
import { validConfig } from "../support/config.js";
import { NOW, type Stores } from "../support/db.js";
import { memoryVault } from "../support/token-vault.js";

// The real wiring of the quote-support judge (memoryRuntime → QuoteSupportJudge → stage c → JEV client) over a scope with
// one stored mail; only `fetch` is scripted. Mail and statement are invented.

export const MAIL = "mail:<abc@example.org>";
const QUOTE = "Bei den schwarzen Haken bitte immer erst die Lieferzeit abfragen.";
const AROUND = "Für die Ösen gilt eine Mindestmenge von zehn Stück.";

/** One reply of the scripted provider; it runs when the request arrives, so it can commit an erasure first. */
export type JevReply = () => Response;

export const score = (noul: number): JevReply => () => new Response(JSON.stringify({ answers: { "0": { noul } }, usage: { input_tokens: 100, output_tokens: 1 } }), { status: 200 });
export const busy: JevReply = () => new Response("", { status: 429, headers: { "Retry-After": "0" } });

export interface SupportWiring {
  stores: Stores;
  db: Db;
  config: Config;
  memory: MemoryRuntime;
  /** Bodies of the requests that reached the provider. */
  sent: string[];
  /** Replies still to come, in order; a request past them fails the test's expectations by its count. */
  replies: JevReply[];
  /** A waiting proposal of the extraction over the mail; its ref. */
  propose(): Promise<string>;
}

function config(): Config {
  return parseConfig({
    ...validConfig(),
    scopes: [{ name: "acme", providers_allowed: ["local", "typesafe"], reranker: true }],
    search: {
      semantic: { enabled: false },
      reranker: { enabled: true, provider: "typesafe", model: "jev-1.14.0", monthly_cap_usd: 10, monthly_cap_usd_per_grant: 10, monthly_cap_usd_agents: 1, timeout_ms: 2000, threshold: 0.5, threshold_proactive: 0.5 },
    },
    memory: { scopes: { acme: { jev_uses: ["support", "relation"] } } },
    approval: { mode: "classified", internal_senders: ["example.org"], authserv_ids: ["mx.example.org"] },
  });
}

export function supportWiring(opened: Stores[]): SupportWiring {
  const { stores, db } = kindsStores(opened);
  const stored = storeSource(db, SourceRequest.parse(mailRequest({ text: `${QUOTE}\n\n${AROUND}` })), { feeder: "service:1", now: NOW });
  if (!stored.ok) throw new Error(stored.conflict);
  const c = config();
  const sent: string[] = [];
  const replies: JevReply[] = [];
  const fetch = (_input: Parameters<typeof globalThis.fetch>[0], init?: RequestInit): Promise<Response> => {
    sent.push(typeof init?.body === "string" ? init.body : "");
    const next = replies.shift();
    return next === undefined ? Promise.reject(new Error("no reply scripted")) : Promise.resolve(next());
  };
  const log = jsonLogger(() => undefined, () => NOW);
  const client = jevClient({ apiKey: "ts-test-key-0123456789", model: "jev-1.14.0", fetch, now: () => performance.now() });
  const rerank = new RerankStage({ reranker: c.search.reranker, scopes: c.scopes, client, asker: client, ops: stores.ops, zone: c.zone, now: () => NOW, log });
  const memory = memoryRuntime({ config: c, feederSecrets: new Map(), ops: stores.ops, scopes: stores.scopes, rerank, secret: () => undefined, fetch: NO_FETCH, now: () => NOW, log, tokenVault: memoryVault() });
  const propose = async (): Promise<string> => {
    const body = EntryProposalBody.parse(validFixture("proposals", "fact", EntryProposalBody));
    const result = await memory.proposals.propose({
      scope: "acme",
      body,
      source: { id: MAIL, version: 1, quote: QUOTE, timestamp_s: null, link: null },
      origin: { by: "extraction", job: "acme-j0001", profile_hash: "p1" },
      corroborates: [],
      answers: [],
      motivated_by: [],
      fulfils: [],
    });
    if (result.outcome !== "waiting") throw new Error(result.outcome);
    return result.ref;
  };
  return { stores, db, config: c, memory, sent, replies, propose };
}

/** The rule id of the newest rule. */
export function newestRule(db: Db): string {
  return db.prepare("SELECT rule_id FROM current_version ORDER BY rule_id DESC LIMIT 1").pluck().get() as string;
}
