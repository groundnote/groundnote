import { checkAccess, logAccess, type Caller } from "../auth/scope-check.js";
import type { EntityRef } from "../contracts/kinds.js";
import type { KnowledgePage, OpenItems, OpenQuery, Timeline, TimelineQuery } from "../contracts/output.js";
import type { KnowledgeCache, KnowledgeReadPort } from "../contracts/ports.js";
import type { ScopeStore } from "../db/scope-store.js";
import { entityRef, scopeOfEntityId } from "../graph/ids.js";
import type { Logger } from "../log.js";

export interface ReadDeps {
  scopes: ScopeStore;
  log: Logger;
  now: () => Date;
  knowledge: KnowledgeReadPort;
}

/** Refs an access-log row names: what the answer showed, capped like a search's. */
const LOGGED_REFS = 200;

interface Scoped<T> { scope: string; value: T }

type Operation = "read_knowledge" | "read_timeline" | "read_open";

/** Checks first; the returned function writes the one row into the scope that was checked. */
function admit(deps: ReadDeps, caller: Caller, operation: Operation, scopes: readonly string[], scope: string): (refs: readonly string[], outcome?: number) => void {
  const { dbs } = checkAccess(caller, { operation, scopes, crossScope: false }, deps);
  const db = dbs.get(scope);
  if (db === undefined) throw new Error("checked scope not opened");
  return (refs, outcome = 200) => {
    logAccess([db], { caller, operation, outcome, crossScope: false, refs: refs.slice(0, LOGGED_REFS), at: deps.now() });
  };
}

/** The scope of an entity id; a malformed one never passes the schema, so this is only a guard. */
function scopeOf(id: string): string {
  const scope = scopeOfEntityId(id);
  if (scope === null) throw new Error("entity id without scope passed validation");
  return scope;
}

/**
 * The scope check (section 5.2) and one access-log row for the three reads of docs/memory.md §9, the
 * same for HTTP and MCP. The check runs before the port is asked, so a refused caller learns nothing
 * of whether the entity exists. Page and timeline read the default view (architecture.md §17.2, §17.10 V1b), like a
 * search without `include_proposals`. Null: no page.
 */
export async function readPage(deps: ReadDeps, caller: Caller, id: string, cache: KnowledgeCache): Promise<Scoped<KnowledgePage | null>> {
  const scope = scopeOf(id);
  const log = admit(deps, caller, "read_knowledge", [scope], scope);
  const ref: EntityRef = entityRef(id);
  const page = await deps.knowledge.page(scope, ref, cache, "default");
  log(page === null ? [ref] : [ref, ...Object.values(page.sections).flatMap((s) => s.items.map((l) => l.ref))], page === null ? 404 : 200);
  return { scope, value: page };
}

export async function readTimeline(deps: ReadDeps, caller: Caller, query: TimelineQuery): Promise<Scoped<Timeline>> {
  const scope = scopeOf(query.entity);
  const log = admit(deps, caller, "read_timeline", [scope], scope);
  const timeline = await deps.knowledge.timeline(scope, query, "default");
  log([entityRef(query.entity), ...timeline.items.flatMap((i) => (i.type === "entry" ? [i.line.ref] : []))]);
  return { scope, value: timeline };
}

/** `entity` and `person` must lie in the named scope: a foreign one would name a scope the check never saw. */
export async function readOpen(deps: ReadDeps, caller: Caller, query: OpenQuery): Promise<Scoped<OpenItems>> {
  const scopes = [query.scope, ...[query.entity, query.person].flatMap((id) => (id === undefined ? [] : [scopeOf(id)]))];
  const log = admit(deps, caller, "read_open", scopes, query.scope);
  const items = await deps.knowledge.open(query);
  log([...items.commitments.items.map((i) => i.line.ref), ...items.questions.items.map((i) => i.line.ref), ...items.rechecks.items.map((l) => l.ref), ...items.proposals.items.map((i) => i.line.ref)]);
  return { scope: query.scope, value: items };
}

/**
 * The largest per-list limit whose answer fits `max`, by halving, with every cut list marked
 * `truncated` (P2: no MCP answer above its budget). The envelope and the head stay whole.
 */
/**
 * Halves the lists until the answer fits `max`; null when it does not even with every list empty. The
 * cap is hard: an answer over it is never sent (the caller refuses with `answer-too-large`).
 */
export function fitAnswer<T>(value: T, cut: (value: T, perList: number) => T, size: (value: T) => number, max: number): T | null {
  if (size(value) <= max) return value;
  for (let perList = 64; perList > 0; perList = Math.floor(perList / 2)) {
    const smaller = cut(value, perList);
    if (size(smaller) <= max) return smaller;
  }
  const empty = cut(value, 0);
  return size(empty) <= max ? empty : null;
}

interface Page<T> { items: T[]; total: number; truncated: boolean }

export function cutPage<T>(page: Page<T>, perList: number): Page<T> {
  return page.items.length <= perList ? page : { items: page.items.slice(0, perList), total: page.total, truncated: true };
}

/** A cut answer is no longer `covered` (`listCoverage`): what was left out may be the part asked for. */
function lowered<T extends { coverage: KnowledgePage["coverage"] }>(value: T, truncated: boolean): T {
  return truncated && value.coverage === "covered" ? { ...value, coverage: "partial" } : value;
}

/** Each section of a page to `perList` lines, as `limit` asks; HTTP and MCP alike. */
export function limitSections(page: KnowledgePage, perList: number): KnowledgePage {
  const sections = Object.fromEntries(Object.entries(page.sections).map(([name, section]) => [name, cutPage(section, perList)])) as KnowledgePage["sections"];
  return lowered({ ...page, sections }, Object.values(sections).some((section) => section.truncated));
}

/** For the MCP budget: the sections, and also identifiers and live hints, so that the cut at 0 is small. */
export function cutKnowledgePage(page: KnowledgePage, perList: number): KnowledgePage {
  const limited = limitSections(page, perList);
  const smaller = { ...limited, identifiers: limited.identifiers.slice(0, perList), live: limited.live.slice(0, perList), summary: perList === 0 ? null : limited.summary };
  return lowered(smaller, smaller.identifiers.length < page.identifiers.length || smaller.live.length < page.live.length);
}

export function cutOpenItems(items: OpenItems, perList: number): OpenItems {
  const out = { ...items, commitments: cutPage(items.commitments, perList), questions: cutPage(items.questions, perList), rechecks: cutPage(items.rechecks, perList), proposals: cutPage(items.proposals, perList), live: items.live.slice(0, perList) };
  return lowered(out, [out.commitments, out.questions, out.rechecks, out.proposals].some((list) => list.truncated) || out.live.length < items.live.length);
}

export function cutTimeline(timeline: Timeline, perList: number): Timeline {
  const cut = timeline.items.length > perList;
  const out = { ...timeline, items: timeline.items.slice(0, perList), truncated: timeline.truncated || cut, live: timeline.live.slice(0, perList) };
  return lowered(out, cut || out.live.length < timeline.live.length);
}
