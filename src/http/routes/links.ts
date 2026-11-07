import { z } from "zod";
import { ScopeName } from "../../config/file.js";
import { linkRef } from "../../graph/ids.js";
import { listLinks } from "../../graph/links.js";
import { PageQuery } from "../../graph/page.js";
import { Endpoint, LinkType, ProposeLinkInput } from "../../graph/schemas.js";
import { intakeLink } from "../../structure/policy/intake.js";
import type { App, RouteDeps } from "../app.js";
import { readJson } from "../errors.js";
import { graphResponse, parse } from "./entities.js";

const LinksQuery = z
  .object({
    scope: ScopeName,
    ref: Endpoint,
    type: LinkType.optional(),
    grouped: z.enum(["true", "false"]).default("false").transform((v) => v === "true"),
    page: PageQuery,
  })
  .strict();

/** `/v1/links` (contract H): list as `link_list`, propose as `link_propose` (201, or 200 when it exists). */
export function registerLinks(app: App, deps: RouteDeps): void {
  app.get("/v1/links", (c) => {
    const input = parse(LinksQuery, c.req.query());
    return graphResponse(c, deps, {
      operation: "list_links",
      scope: input.scope,
      run: (g) => listLinks(g, input),
      refs: () => [input.ref],
      status: () => 200,
    });
  });

  app.post("/v1/links", async (c) => {
    const input = parse(ProposeLinkInput, await readJson(c));
    return graphResponse(c, deps, {
      operation: "propose_link",
      scope: input.scope,
      run: (g) => intakeLink(g, input, { approval: deps.config.approval, log: deps.log }),
      refs: (r) => (r.link.id === null ? [] : [linkRef(r.link.id)]),
      status: (r) => (r.created ? 201 : 200),
      wrote: (r) => r.created,
    });
  });
}
