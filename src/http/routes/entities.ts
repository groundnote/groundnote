import type { Context } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { z } from "zod";
import { ScopeName } from "../../config/file.js";
import { callGraph, type GraphCall } from "../../graph/access.js";
import { GraphError } from "../../graph/errors.js";
import { entityRef, scopeOfEntityId } from "../../graph/ids.js";
import { readEntityPath } from "../../graph/read.js";
import { resolveEntity } from "../../graph/resolve.js";
import { CreateInput, EntityId, MoveInput, ResolveInput } from "../../graph/schemas.js";
import { PageQuery } from "../../graph/page.js";
import { entityTree } from "../../graph/tree.js";
import { intakeCreate, intakeMove } from "../../structure/policy/intake.js";
import { callerOf } from "../route-context.js";
import type { AppEnv, RouteDeps } from "../app.js";
import type { App } from "../app.js";
import { readJson, validationFailed } from "../errors.js";

const TopLevelQuery = z.object({ scope: ScopeName, page: PageQuery }).strict();
const TreeQuery = z.object({ depth: z.coerce.number().int().min(1).default(1), page: PageQuery }).strict();
const MoveBody = MoveInput.omit({ id: true });

export function parse<T>(schema: z.ZodType<T>, input: unknown): T {
  const parsed = schema.safeParse(input);
  if (!parsed.success) throw validationFailed(parsed.error);
  return parsed.data;
}

/**
 * The same graph function as the MCP tool, on channel `api` (docs/graph.md §10): scope check,
 * one `search_log` row, a graph refusal as its `GraphErrorBody` with the status of §8.
 */
export function graphResponse<T extends object>(c: Context<AppEnv>, deps: RouteDeps, call: GraphCall<T>): Response {
  try {
    const result = callGraph(callerOf(c), "api", deps, call);
    return c.json(result, call.status(result) as ContentfulStatusCode);
  } catch (error) {
    if (error instanceof GraphError) return c.json(error.body, error.status);
    throw error;
  }
}

function entityIdParam(c: Context<AppEnv>): { id: string; scope: string } {
  const id = parse(EntityId, c.req.param("id"));
  const scope = scopeOfEntityId(id);
  if (scope === null) throw new Error("entity id without scope passed validation");
  return { id, scope };
}

/** `/v1/entities…` (contract H): resolve, top level, create, move, path, tree. */
export function registerEntities(app: App, deps: RouteDeps): void {
  app.get("/v1/entities/resolve", (c) => {
    const input = parse(ResolveInput, c.req.query());
    return graphResponse(c, deps, {
      operation: "resolve_entity",
      scope: input.scope,
      run: (g) => resolveEntity(g, input),
      refs: (r) => r.candidates.map((x) => entityRef(x.id)),
      status: () => 200,
    });
  });

  app.get("/v1/entities", (c) => {
    const input = parse(TopLevelQuery, c.req.query());
    return graphResponse(c, deps, {
      operation: "read_entity",
      scope: input.scope,
      run: (g) => entityTree(g, { page: input.page }),
      refs: () => [],
      status: () => 200,
    });
  });

  app.post("/v1/entities", async (c) => {
    const input = parse(CreateInput, await readJson(c));
    return graphResponse(c, deps, {
      operation: "create_entity",
      scope: input.scope,
      run: (g) => intakeCreate(g, input, { approval: deps.config.approval, log: deps.log }),
      refs: (r) => [r.entity.ref],
      status: () => 201,
      wrote: () => true,
    });
  });

  app.post("/v1/entities/:id/move", async (c) => {
    const { id, scope } = entityIdParam(c);
    const body = parse(MoveBody, await readJson(c));
    return graphResponse(c, deps, {
      operation: "move_entity",
      scope,
      run: (g) => intakeMove(g, { id, ...body }, { approval: deps.config.approval, log: deps.log }),
      refs: (r) => [r.entity.ref],
      status: (r) => (r.approval_required === true ? 202 : 200),
      wrote: (r) => r.moved || r.request !== undefined,
    });
  });

  app.get("/v1/entities/:id/path", (c) => {
    const { id, scope } = entityIdParam(c);
    parse(z.object({}).strict(), c.req.query());
    return graphResponse(c, deps, {
      operation: "read_entity",
      scope,
      run: (g) => readEntityPath(g, { id }),
      refs: (r) => ["redacted" in r ? r.ref : r.entity.ref],
      status: () => 200,
    });
  });

  app.get("/v1/entities/:id/tree", (c) => {
    const { id, scope } = entityIdParam(c);
    const query = parse(TreeQuery, c.req.query());
    return graphResponse(c, deps, {
      operation: "read_entity",
      scope,
      run: (g) => entityTree(g, { id, ...query }),
      refs: (r) => (r.root === null ? [] : [r.root.ref]),
      status: () => 200,
    });
  });
}
