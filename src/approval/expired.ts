import { html } from "hono/html";
import { z } from "zod";
import { checkAccess, logAccess } from "../auth/scope-check.js";
import type { Db } from "../db/connection.js";
import { restoreProposal } from "../decision/policy/expire.js";
import { RULE_ID, ruleRef, scopeOfRuleId } from "../domain/ids.js";
import { RULE_NOT_REDACTED } from "../domain/redacted.js";
import { ScopeName } from "../domain/schemas.js";
import { callerOf } from "../http/route-context.js";
import type { App, RouteDeps } from "../http/app.js";
import { ApiError, validationFailed } from "../http/errors.js";
import { readBody, requireCsrf } from "./identity.js";
import { send, viewer } from "./routes.js";
import { crumbs, expiredHref, layout, ruleHref, when, type Html, type Viewer } from "./views.js";

/*
 * The page "Expired" (docs/approval-modes.md §10, D393): proposals that waited `approval.proposal_ttl_days` untouched
 * and left the queues. Commitments without a due date stand apart, so none is lost unseen. "Back to the queue" is a
 * person's write: it lies under `/approval/` (approval channel, persons), needs `decide` on the scope, the CSRF token
 * and the same origin, and starts the clock again. Statements come from assistants and are escaped by `hono/html`.
 */

export const EXPIRED_PAGE = "/approval/expired";
export const RESTORE_PATH = "/approval/expired/restore";
/** `<rule id>@<version>`, the version the person saw. */
const RULE_AT = /^([^@]+)@([1-9]\d{0,8})$/;

const Query = z.object({ scope: ScopeName, done: z.literal("restore").optional() }).strict();

export interface ExpiredProposal {
  id: string;
  version: number;
  kind: string;
  statement: string;
  sourceId: string;
  expiredAt: string;
  ttlDays: number;
  /** The proposal of the same quote that replaced this one (`proposal_replaced`); decided there, not restorable. */
  replacedBy: string | null;
  /** Why it was replaced (D410): a newer source version may retire it without a successor. */
  replacedCause: "expired" | "source-version" | null;
}

/** The expired proposals of a scope, newest expiry first; commitments (none with a due date expires) apart. */
export function expiredProposals(db: Db): { commitments: ExpiredProposal[]; others: ExpiredProposal[] } {
  const rows = db
    .prepare(
      `SELECT c.rule_id AS id, c.version, c.kind, c.statement, c.source_id AS sourceId, x.expired_at AS expiredAt, x.ttl_days AS ttlDays,
              p.by_rule_id AS replacedBy, p.cause AS replacedCause
         FROM rule r JOIN expired_proposal x ON x.rule_id = r.id JOIN current_version c ON c.rule_id = x.rule_id AND c.version = x.version
         LEFT JOIN proposal_replaced p ON p.rule_id = x.rule_id
        WHERE ${RULE_NOT_REDACTED} ORDER BY x.expired_at DESC, r.seq`,
    )
    .all() as ExpiredProposal[];
  return { commitments: rows.filter((r) => r.kind === "commitment"), others: rows.filter((r) => r.kind !== "commitment") };
}

function item(p: ExpiredProposal, viewer: Viewer): Html {
  return html`<li><a href="${ruleHref(p.id)}">${p.id}</a> ${p.statement}
<p class="meta">Expired ${when(p.expiredAt, viewer.zone)} after ${String(p.ttlDays)} days untouched</p>
${p.replacedBy !== null ? html`<p>Proposed again as <a href="${ruleHref(p.replacedBy)}">${p.replacedBy}</a>; decide that one.</p>` : p.replacedCause === null ? restoreForm(p, viewer) : html`<p>A newer version of its source no longer says it; nothing is left to decide.</p>`}</li>`;
}

function restoreForm(p: ExpiredProposal, viewer: Viewer): Html {
  return html`<form method="post" action="${RESTORE_PATH}"><input type="hidden" name="rule" value="${p.id}@${String(p.version)}"><input type="hidden" name="csrf" value="${viewer.csrf}"><button type="submit">Back to the queue</button></form>`;
}

function list(id: string, title: string, rows: readonly ExpiredProposal[], viewer: Viewer): Html {
  return html`<section aria-labelledby="${id}"><h2 id="${id}">${title}</h2>${rows.length === 0 ? html`<p class="empty">None.</p>` : html`<ul>${rows.map((p) => item(p, viewer))}</ul>`}</section>`;
}

function expiredPage(viewer: Viewer, scope: string, data: ReturnType<typeof expiredProposals>, done: boolean): Html {
  const body = html`${crumbs([{ href: "/approval", text: "Open proposals" }, { href: null, text: `Expired in ${scope}` }])}
<h1>Expired proposals in ${scope}</h1>
<p>Nobody decided these within the configured days, so they left the queues. Assistants still find them with proposals included. You can still confirm or reject one on its page, or put it back into the queue.</p>
${done ? html`<div class="done" role="status"><p><strong>Back in the queue.</strong> Its clock starts again.</p></div>` : ""}
${list("expired-commitments", "Commitments without a due date", data.commitments, viewer)}
${list("expired-others", "Other expired proposals", data.others, viewer)}`;
  return layout(`Expired in ${scope}`, viewer, body);
}

export function registerExpiredPages(app: App, deps: RouteDeps): void {
  app.get(EXPIRED_PAGE, (c) => {
    const caller = callerOf(c);
    const query = Query.safeParse(c.req.query());
    if (!query.success) throw validationFailed(query.error);
    const { scope } = query.data;
    const access = checkAccess(caller, { operation: "list_proposals", scopes: [scope], crossScope: false }, deps);
    const db = access.dbs.get(scope);
    if (db === undefined) throw new Error("checked scope has no handle");
    const data = expiredProposals(db);
    logAccess([db], { caller, operation: "list_proposals", outcome: 200, crossScope: false, refs: [], at: deps.now() });
    return send(c, expiredPage(viewer(caller, deps), scope, data, query.data.done !== undefined));
  });

  app.post(RESTORE_PATH, async (c) => {
    const caller = callerOf(c);
    const { fields, csrf: token, form } = await readBody(c, ["rule"]);
    requireCsrf(c, caller, token, deps);
    const parts = fields.rule?.length === 1 ? RULE_AT.exec(fields.rule[0] ?? "") : null;
    const scope = parts?.[1] === undefined || !RULE_ID.test(parts[1]) ? null : scopeOfRuleId(parts[1]);
    if (parts?.[1] === undefined || parts[2] === undefined || scope === null) throw new ApiError(400, "validation-failed", { message: "rule must be given once as <id>@<version>" });
    const [id, version] = [parts[1], Number(parts[2])];
    const access = checkAccess(caller, { operation: "decide", scopes: [scope], crossScope: false }, deps);
    const db = access.dbs.get(scope);
    if (db === undefined) throw new Error("checked scope has no handle");
    const now = deps.now();
    const result = db.transaction(() => {
      const restored = restoreProposal(db, id, version, { grantId: caller.grant.id, identity: caller.credential.identity }, now);
      logAccess([db], { caller, operation: "decide", outcome: restored.ok ? 200 : 409, crossScope: false, refs: [ruleRef(id, version)], at: now });
      return restored;
    })();
    if (!result.ok && result.code === "proposed-again") {
      throw new ApiError(409, "proposed-again", { current: ruleRef(result.current.id, result.current.version), message: `The quote of ${id} was proposed again as ${result.current.id}; decide that one.` });
    }
    if (!result.ok && result.code === "source-version-replaced") throw new ApiError(409, "source-version-replaced", { current: ruleRef(id, version) });
    if (!result.ok) throw new ApiError(409, "not-expired", { current: ruleRef(id, version) });
    deps.scopes.recordWrite(scope);
    if (form) return c.redirect(`${expiredHref(scope)}&done=restore`, 303);
    return c.json({ ref: ruleRef(id, version), status: "proposed" }, 200);
  });
}
