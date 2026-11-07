import { expect } from "vitest";
import { PAGE_CSP } from "../../../src/approval/routes.js";
import { parseConfig } from "../../../src/config/file.js";
import { FakeKnowledgeReadPort, FakeQualityGate, fakeKindRenderers } from "../../../src/contracts/fakes/index.js";
import type { EntityRef } from "../../../src/contracts/kinds.js";
import type { KnowledgeReadPort } from "../../../src/contracts/ports.js";
import { KnowledgePage, OpenItems, Timeline, type OpenQuery, type TimelineQuery } from "../../../src/contracts/output.js";
import type { Db } from "../../../src/db/connection.js";
import type { Right } from "../../../src/db/ops-store.js";
import { DEFAULT_ENTITY_TYPES, GraphConfig } from "../../../src/graph/config.js";
import { createEntity } from "../../../src/graph/entities.js";
import { validFixture } from "../../fixtures/contracts/index.js";
import { devApp, devEnv, type AppFixture } from "../../http/fixture.js";
import { NOW } from "../../support/db.js";
import { validConfig } from "../../support/config.js";

/** The invented samples of package 0, as the port of package 5 would answer them. */
export const SAMPLE = {
  page: (): KnowledgePage => validFixture("output/knowledge-page", "page", KnowledgePage),
  open: (): OpenItems => validFixture("output/open-items", "everything", OpenItems),
  timeline: (): Timeline => validFixture("output/timeline", "mixed", Timeline),
};

/** The fake of package 0 behind the port, keeping what each page asked for. */
export class RecordingPort implements KnowledgeReadPort {
  readonly timelines: TimelineQuery[] = [];
  readonly opens: OpenQuery[] = [];
  private readonly fake: FakeKnowledgeReadPort;

  constructor(items: OpenItems, history: Timeline) {
    this.fake = new FakeKnowledgeReadPort(items, history);
  }

  putPage(scope: string, page: KnowledgePage): void {
    this.fake.putPage(scope, page);
  }

  page(scope: string, entity: EntityRef): Promise<KnowledgePage | null> {
    return this.fake.page(scope, entity);
  }

  timeline(_scope: string, query: TimelineQuery): Promise<Timeline> {
    this.timelines.push(query);
    return this.fake.timeline();
  }

  open(query: OpenQuery): Promise<OpenItems> {
    this.opens.push(query);
    return this.fake.open();
  }
}

export interface ViewSetup {
  f: AppFixture;
  db: Db;
  port: RecordingPort;
  quality: FakeQualityGate;
  get(path: string): Promise<Response>;
  page(path: string): Promise<string>;
}

const IDENTITY = "dev@example.org";

/**
 * The real app in dev-token mode with these pages registered on it, signed in as a person with
 * `rights` on `scopes`. Entities `acme-e0001` (Acme GmbH) and `acme-e0002` (Bernd Beispiel) exist,
 * as the fixtures name them.
 */
export async function viewSetup(options: { scopes?: string[]; rights?: Right[]; open?: OpenItems; timeline?: Timeline } = {}): Promise<ViewSetup> {
  const raw = devEnv();
  const config = parseConfig(validConfig());
  const port = new RecordingPort(options.open ?? SAMPLE.open(), options.timeline ?? SAMPLE.timeline());
  const quality = new FakeQualityGate();
  const f = devApp(raw, ["acme", "beta"], { memory: { knowledge: port, gate: quality, renderers: fakeKindRenderers() } });
  f.person(IDENTITY, options.scopes ?? ["acme"], options.rights ?? ["read"]);
  const db = f.stores.scopes.open("acme");
  const graph = {
    db,
    scope: "acme",
    allowedScopes: new Set(["acme"]),
    graph: GraphConfig.parse({ entity_types: [...DEFAULT_ENTITY_TYPES] }),
    zone: "Europe/Berlin",
    publicUrl: config.public_url,
    now: NOW,
    actor: { grantId: "person:1", channel: "mcp" as const, canRead: true },
  };
  createEntity(graph, { type: "organisation", name: "Acme GmbH", parent_id: null });
  createEntity(graph, { type: "person", name: "Bernd Beispiel", parent_id: null });
  const login = await f.app.request("/approval/login", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ token: String(raw.GROUNDNOTE_DEV_APPROVAL_TOKEN) }).toString(),
  });
  const cookie = login.headers.get("set-cookie")?.split(";")[0] ?? "";
  const get = (path: string): Promise<Response> => Promise.resolve(f.app.request(path, { headers: { cookie } }));
  return {
    f,
    db,
    port,
    quality,
    get,
    page: async (path) => {
      const response = await get(path);
      expect(response.status, await response.clone().text()).toBe(200);
      expectSecurePage(response);
      return response.text();
    },
  };
}

export function expectSecurePage(response: Response): void {
  expect(response.headers.get("content-type")).toMatch(/^text\/html/);
  expect(response.headers.get("content-security-policy")).toBe(PAGE_CSP);
  expect(response.headers.get("x-content-type-options")).toBe("nosniff");
  expect(response.headers.get("cache-control")).toBe("no-store");
}

export function logged(db: Db, operation: string): { outcome: number; refs: string[] }[] {
  const rows = db.prepare("SELECT outcome, refs FROM search_log WHERE operation = ? ORDER BY at, id").all(operation) as { outcome: number; refs: string }[];
  return rows.map((row) => ({ outcome: row.outcome, refs: JSON.parse(row.refs) as string[] }));
}

/** `stages` as package `output` writes it, with the purpose of the search; null for a row from before. */
function stagesOf(purpose: "lookup" | "message" | null): Record<string, unknown> {
  const stages = { a: { state: "ran" }, b: { state: "off" }, c: { state: "off" } };
  return purpose === null ? stages : { ...stages, purpose };
}

/** One logged search in `acme`, as `search()` writes it; only the columns the gap report reads vary. */
export function loggedSearch(db: Db, row: { id: string; at: string; terms: string[]; refs?: string[]; channel?: string; cross_scope?: 0 | 1; purpose?: "lookup" | "message" | null; outcome?: number }): void {
  db.prepare(
    `INSERT INTO search_log (id, at, grant_id, channel, operation, outcome, cross_scope, refs, terms, variants, stages, input_sha256)
     VALUES (?, ?, 'person:1', ?, 'search', ?, ?, ?, ?, '{}', ?, ?)`,
  ).run(row.id, row.at, row.channel ?? "mcp", row.outcome ?? 200, row.cross_scope ?? 0, JSON.stringify(row.refs ?? []), JSON.stringify(row.terms), JSON.stringify(stagesOf(row.purpose === undefined ? "lookup" : row.purpose)), "a".repeat(64));
}
