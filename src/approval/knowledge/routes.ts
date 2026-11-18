import { z } from "zod";
import { checkAccess, logAccess, type Caller, type Operation } from "../../auth/scope-check.js";
import type { EntityRef } from "../../contracts/kinds.js";
import { OpenQuery, TimelineQuery } from "../../contracts/output.js";
import type { KindRenderers, KnowledgeReadPort, QualityGatePort } from "../../contracts/ports.js";
import type { Db } from "../../db/connection.js";
import { tombstoneOf } from "../../domain/redacted.js";
import { ScopeName } from "../../domain/schemas.js";
import { ENTITY_ID, entityRef, scopeOfEntityId } from "../../graph/ids.js";
import { normalize } from "../../graph/normalize.js";
import { ResolveInput } from "../../graph/schemas.js";
import { loadEntity } from "../../graph/read.js";
import { findCandidates } from "../../graph/resolve.js";
import { callerOf } from "../../http/route-context.js";
import type { App, RouteDeps } from "../../http/app.js";
import { ApiError, validationFailed } from "../../http/errors.js";
import { send, viewer } from "../routes.js";
import { GAP_DAYS_DEFAULT, GAP_DAYS_MAX, gapReport } from "./gaps.js";
import type { PageContext } from "./parts.js";
import { findPage, gapsPage, knowledgePage, openPage, timelinePage } from "./views.js";

/** What these pages read: the ports of package 0, wired by the integration. */
export interface KnowledgeDeps extends RouteDeps {
  knowledge: KnowledgeReadPort;
  quality: QualityGatePort;
  renderers: KindRenderers;
}

const FindQuery = z.object({ scope: ScopeName, q: ResolveInput.shape.q.optional() }).strict();
const NoQuery = z.object({}).strict();
const GapsQuery = z.object({ scope: ScopeName, days: z.coerce.number().int().min(1).max(GAP_DAYS_MAX).optional() }).strict();
const EntityId = z.string().regex(ENTITY_ID);

/** A date field left empty arrives as `from=`; an unset filter is no invalid date. */
function filled(query: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(query).filter(([, value]) => value !== ""));
}

function parsed<S extends z.ZodType>(schema: S, value: unknown): z.output<S> {
  const result = schema.safeParse(value);
  if (!result.success) throw validationFailed(result.error);
  return result.data;
}

function entityParam(raw: string | undefined): { id: string; ref: EntityRef; scope: string } {
  const id = parsed(EntityId, raw);
  const scope = scopeOfEntityId(id);
  if (scope === null) throw new ApiError(400, "validation-failed", { message: "invalid entity id" });
  return { id, ref: entityRef(id), scope };
}

function scopeDb(caller: Caller, operation: Operation, scope: string, deps: KnowledgeDeps): Db {
  const access = checkAccess(caller, { operation, scopes: [scope], crossScope: false }, deps);
  const db = access.dbs.get(scope);
  if (db === undefined) throw new Error("checked scope has no handle");
  return db;
}

function context(db: Db, caller: Caller, deps: KnowledgeDeps): PageContext {
  return {
    viewer: viewer(caller, deps),
    renderers: deps.renderers,
    nameOf: (ref) => {
      if (tombstoneOf(db, ref) !== undefined) return null;
      return loadEntity(db, ref.slice("entity/".length))?.name ?? null;
    },
  };
}

/** An id of another scope in a filter would read past the access check of the scope in the query. */
function ownFilter(id: string | undefined, scope: string): void {
  if (id !== undefined && scopeOfEntityId(id) !== scope) throw new ApiError(400, "validation-failed", { message: "the entity belongs to another scope" });
}

function registerEntityPages(app: App, deps: KnowledgeDeps): void {
  app.get("/approval/knowledge/entities/:id", async (c) => {
    const caller = callerOf(c);
    const { ref, scope } = entityParam(c.req.param("id"));
    parsed(NoQuery, c.req.query());
    const db = scopeDb(caller, "read_knowledge", scope, deps);
    // a person decides here: the page lists every proposal, held ones too, each marked by its trust (§17.10 V1b)
    const page = await deps.knowledge.page(scope, ref, "write", "all");
    const refs = page === null ? [ref] : [ref, ...Object.values(page.sections).flatMap((part) => part.items.map((line) => line.ref))];
    logAccess([db], { caller, operation: "read_knowledge", outcome: page === null ? 404 : 200, crossScope: false, refs, at: deps.now() });
    if (page === null) throw new ApiError(404, "not-found");
    return send(c, knowledgePage(context(db, caller, deps), scope, page));
  });

  app.get("/approval/knowledge/entities/:id/timeline", async (c) => {
    const caller = callerOf(c);
    const { id, ref, scope } = entityParam(c.req.param("id"));
    const query = parsed(TimelineQuery, { ...filled(c.req.query()), entity: id });
    if (query.from !== undefined && query.to !== undefined && query.from > query.to) {
      throw new ApiError(400, "validation-failed", { message: "from lies after to" });
    }
    const db = scopeDb(caller, "read_timeline", scope, deps);
    const shown = context(db, caller, deps);
    // As the knowledge page: an entity that is not (or no longer) on record has no timeline.
    const name = shown.nameOf(ref);
    if (name === null) {
      logAccess([db], { caller, operation: "read_timeline", outcome: 404, crossScope: false, refs: [ref], at: deps.now() });
      throw new ApiError(404, "not-found");
    }
    const timeline = await deps.knowledge.timeline(scope, query, "all");
    const refs = [ref, ...timeline.items.map((item) => (item.type === "entry" ? item.line.ref : item.ref))];
    logAccess([db], { caller, operation: "read_timeline", outcome: 200, crossScope: false, refs, at: deps.now() });
    return send(c, timelinePage(shown, scope, { ref, name }, timeline, query));
  });
}

function registerScopePages(app: App, deps: KnowledgeDeps): void {
  app.get("/approval/knowledge", (c) => {
    const caller = callerOf(c);
    const { scope, q = "" } = parsed(FindQuery, filled(c.req.query()));
    const db = scopeDb(caller, "resolve_entity", scope, deps);
    const key = normalize(q);
    const found = key === "" ? [] : findCandidates(db, key);
    logAccess([db], { caller, operation: "resolve_entity", outcome: 200, crossScope: false, refs: found.map((candidate) => entityRef(candidate.id)), at: deps.now() });
    return send(c, findPage(viewer(caller, deps), scope, q, found));
  });

  app.get("/approval/knowledge/open", async (c) => {
    const caller = callerOf(c);
    const query = parsed(OpenQuery, c.req.query());
    const { scope, entity, person } = query;
    ownFilter(entity, scope);
    ownFilter(person, scope);
    const db = scopeDb(caller, "read_open", scope, deps);
    const items = await deps.knowledge.open(query);
    const refs = [
      ...[entity, person].flatMap((id) => (id === undefined ? [] : [entityRef(id)])),
      ...items.commitments.items.map((item) => item.line.ref),
      ...items.questions.items.map((item) => item.line.ref),
      ...items.rechecks.items.map((line) => line.ref),
      ...items.proposals.items.map((item) => item.line.ref),
    ];
    logAccess([db], { caller, operation: "read_open", outcome: 200, crossScope: false, refs, at: deps.now() });
    return send(c, openPage(context(db, caller, deps), scope, items, entity === undefined ? undefined : entityRef(entity)));
  });

  app.get("/approval/knowledge/gaps", async (c) => {
    const caller = callerOf(c);
    const { scope, days = GAP_DAYS_DEFAULT } = parsed(GapsQuery, c.req.query());
    // read_gaps asks decide, and rights do not include one another: the page also shows open
    // commitments, which only `read` may see. Checked, not logged; the log names the page.
    checkAccess(caller, { operation: "read_open", scopes: [scope], crossScope: false }, deps);
    const db = scopeDb(caller, "read_gaps", scope, deps);
    const open = await deps.knowledge.open({ scope, limit: 200 });
    const report = gapReport({ db, scope, days, now: deps.now(), open, quality: deps.quality });
    logAccess([db], { caller, operation: "read_gaps", outcome: 200, crossScope: false, refs: report.undated.items.map((line) => line.ref), at: deps.now() });
    return send(c, gapsPage(context(db, caller, deps), report));
  });
}

/** The read-only pages of package `view`; the integration calls this and links them. */
export function registerKnowledge(app: App, deps: KnowledgeDeps): void {
  registerEntityPages(app, deps);
  registerScopePages(app, deps);
}
