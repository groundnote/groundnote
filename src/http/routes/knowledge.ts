import type { Context } from "hono";
import type { z } from "zod";
import { KnowledgeQuery, OpenQuery, TimelineQuery } from "../../contracts/output.js";
import type { KnowledgeReadPort } from "../../contracts/ports.js";
import { limitSections, readOpen, readPage, readTimeline } from "../../knowledge/read.js";
import { callerOf } from "../route-context.js";
import type { App, AppEnv, RouteDeps } from "../app.js";
import { ApiError, validationFailed } from "../errors.js";

function parse<T>(schema: z.ZodType<T>, input: unknown): T {
  const parsed = schema.safeParse(input);
  if (!parsed.success) throw validationFailed(parsed.error);
  return parsed.data;
}

const query = (c: Context<AppEnv>): Record<string, string> => c.req.query();

/**
 * `GET /v1/entities/:id/knowledge`, `GET /v1/timeline`, `GET /v1/open` (docs/memory.md §9): the full form,
 * as HTTP keeps it. `limit` caps each section of a page. Registered by the integration with the real port.
 */
export function knowledgeRoutes(knowledge: KnowledgeReadPort): (app: App, deps: Pick<RouteDeps, "scopes" | "log" | "now">) => void {
  return (app, deps) => {
    const reads = { ...deps, knowledge };
    app.get("/v1/entities/:id/knowledge", async (c) => {
      const input = parse(KnowledgeQuery, { ...query(c), id: c.req.param("id") });
      const { value } = await readPage(reads, callerOf(c), input.id, "write");
      if (value === null) throw new ApiError(404, "not-found");
      return c.json(input.limit === undefined ? value : limitSections(value, input.limit), 200);
    });
    app.get("/v1/timeline", async (c) => c.json((await readTimeline(reads, callerOf(c), parse(TimelineQuery, query(c)))).value, 200));
    app.get("/v1/open", async (c) => c.json((await readOpen(reads, callerOf(c), parse(OpenQuery, query(c)))).value, 200));
  };
}
