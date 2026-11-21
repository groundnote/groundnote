import { html } from "hono/html";
import { z } from "zod";
import { agentEmailsOf } from "../config/file.js";
import { checkAccess, logAccess } from "../auth/scope-check.js";
import type { QualityGatePort } from "../contracts/ports.js";
import { attestDiscardPolicy, previewDiscardPolicy, revokeDiscardPolicy } from "../decision/discard-attest.js";
import type { DiscardReading } from "../decision/policy/discard-match.js";
import { searchSettings } from "../domain/rules.js";
import { ScopeName } from "../domain/schemas.js";
import { callerOf } from "../http/route-context.js";
import type { App, RouteDeps } from "../http/app.js";
import { ApiError, validationFailed } from "../http/errors.js";
import { discardPolicies, type PolicyOutcome } from "../trust/discard.js";
import type { DiscardPolicyState } from "../trust/discard-schemas.js";
import { readBody, requireCsrf } from "./identity.js";
import { send, viewer } from "./routes.js";
import { crumbs, layout, type Html, type Viewer } from "./views.js";

/*
 * The discard policies of a scope on the approval page (docs/approval-modes.md §17, D465, #412): a person reads each
 * policy with its dry run now and attests or revokes it, with CSRF and the right `decide`, as on every decision path of
 * the page. The page shows ids, enums, counts and dates only; a policy holds no text.
 */

/** The attestation and revocation of a policy: decision paths for the limit `decisions_per_minute` (`src/http/app.ts`). */
export const DISCARD_ACTION_PATH = /^\/approval\/discard-policies\/[^/]+\/(?:attest|revoke)$/;

export const DISCARD_PAGE_PATH = "/approval/discard-policies";

const PageQuery = z.object({ scope: ScopeName }).strict();
const PolicyId = z.string().regex(/^[1-9][0-9]{0,15}$/, "invalid policy id").transform(Number);
const Sha256 = z.string().regex(/^[0-9a-f]{64}$/);
const Count = z.string().regex(/^(?:0|[1-9][0-9]{0,8})$/).transform(Number);

export function discardHref(scope: string): string {
  return `${DISCARD_PAGE_PATH}?scope=${encodeURIComponent(scope)}`;
}

function once(fields: Record<string, string[]>, name: string): string {
  const list = fields[name] ?? [];
  if (list.length !== 1 || list[0] === undefined) throw new ApiError(400, "validation-failed", { message: `${name} must be given once` });
  return list[0];
}

function parsed<T>(schema: z.ZodType<T>, value: string): T {
  const result = schema.safeParse(value);
  if (!result.success) throw validationFailed(result.error);
  return result.data;
}

function filterText(policy: DiscardPolicyState): string {
  const f = policy.filter;
  const parts = [`first exception ${f.exception}`];
  if (f.source_ids !== null) parts.push(`${String(f.source_ids.length)} named source(s): ${f.source_ids.join(", ")}`);
  if (f.source_kind !== null) parts.push(`source kind ${f.source_kind}`);
  if (f.proposal_kind !== null) parts.push(`kind ${f.proposal_kind}`);
  if (f.extracted_before !== null) parts.push(`proposed before ${f.extracted_before}`);
  return `${f.action} where ${parts.join(", ")}`;
}

function hiddenFields(viewer: Viewer, scope: string, fields: Record<string, string>): Html {
  return html`<input type="hidden" name="scope" value="${scope}">${Object.entries(fields).map(([name, value]) => html`<input type="hidden" name="${name}" value="${value}">`)}<input type="hidden" name="csrf" value="${viewer.csrf}">`;
}

function policyItem(viewer: Viewer, scope: string, policy: DiscardPolicyState, count: number | null): Html {
  const action = `${DISCARD_PAGE_PATH}/${String(policy.id)}`;
  const state =
    policy.state === "draft"
      ? html`<p>Draft. Rejects nothing until you attest it. ${count === null ? html`The dry run reads too many proposals: narrow the policy.` : html`It would reject <strong>${count}</strong> open proposals now.`}</p>
${count === null ? "" : html`<form method="post" action="${action}/attest">${hiddenFields(viewer, scope, { policy_sha256: policy.policy_sha256, dry_run_count: String(count) })}<button type="submit">Attest: reject these ${count}</button></form>`}`
      : policy.state === "active"
        ? html`<p>Active since ${policy.attested_at ?? ""} (attested by ${policy.attested_by ?? ""} for ${String(policy.dry_run_count ?? 0)}); rejected so far: ${policy.applied}.</p>
<form method="post" action="${action}/revoke">${hiddenFields(viewer, scope, {})}<button class="quiet" type="submit">Revoke</button></form>`
        : html`<p>Revoked at ${policy.revoked_at ?? ""}; it rejected ${policy.applied}.</p>`;
  return html`<li><h2>Policy ${policy.id}</h2><p class="meta">${filterText(policy)}</p>${state}</li>`;
}

function discardPage(viewer: Viewer, scope: string, items: readonly { policy: DiscardPolicyState; count: number | null }[]): Html {
  const body = html`${crumbs([{ href: "/approval", text: "Open proposals" }, { href: null, text: `Discard policies of ${scope}` }])}
<div class="claim"><h1>Discard policies of ${scope}</h1><p class="meta">A discard policy only rejects held proposals whose first exception is volume and that existed when you attested it. Each rejection is a normal decision in your name; you can revoke the policy at any time.</p></div>
${items.length === 0 ? html`<p class="empty">No discard policy in ${scope}.</p>` : html`<ul class="list">${items.map((item) => policyItem(viewer, scope, item.policy, item.count))}</ul>`}`;
  return layout(`Discard policies of ${scope}`, viewer, body);
}

/** The page and the person's attestation and revocation (§17, D465). `quality`: the nightly gate the classification reads. */
export function registerDiscardPages(app: App, deps: RouteDeps, quality?: QualityGatePort): void {
  const reading = (): DiscardReading => ({ now: deps.now(), search: searchSettings(deps.config), approval: deps.config.approval, feeders: deps.config.feeders, log: deps.log, ...(quality === undefined ? {} : { gate: quality }) });

  app.get(DISCARD_PAGE_PATH, (c) => {
    const caller = callerOf(c);
    const query = PageQuery.safeParse(c.req.query());
    if (!query.success) throw validationFailed(query.error);
    const { scope } = query.data;
    const access = checkAccess(caller, { operation: "list_proposals", scopes: [scope], crossScope: false }, deps);
    const db = access.dbs.get(scope);
    if (db === undefined) throw new Error("checked scope has no handle");
    const items = discardPolicies(db).map((policy) => {
      if (policy.state !== "draft") return { policy, count: null };
      const preview = previewDiscardPolicy(db, scope, policy.id, reading());
      return { policy, count: preview.ok ? preview.preview.dry_run_count : null };
    });
    logAccess([db], { caller, operation: "list_proposals", outcome: 200, crossScope: false, refs: [], at: deps.now() });
    return send(c, discardPage(viewer(caller, deps), scope, items));
  });

  app.post(`${DISCARD_PAGE_PATH}/:id/:action`, async (c) => {
    const caller = callerOf(c);
    const id = parsed(PolicyId, c.req.param("id"));
    const action = c.req.param("action");
    if (action !== "attest" && action !== "revoke") throw new ApiError(404, "not-found");
    const { fields, csrf } = await readBody(c, action === "attest" ? ["scope", "policy_sha256", "dry_run_count"] : ["scope"]);
    requireCsrf(c, caller, csrf, deps);
    const scope = parsed(ScopeName, once(fields, "scope"));
    const access = checkAccess(caller, { operation: "decide", scopes: [scope], crossScope: false }, deps);
    const db = access.dbs.get(scope);
    if (db === undefined) throw new Error("checked scope has no handle");
    const person = { grantId: caller.grant.id, identity: caller.credential.identity, agentEmails: agentEmailsOf(deps.config), via: "approval" as const };
    const outcome: PolicyOutcome =
      action === "attest"
        ? attestDiscardPolicy(db, scope, person, { id, policySha256: parsed(Sha256, once(fields, "policy_sha256")), dryRunCount: parsed(Count, once(fields, "dry_run_count")) }, reading())
        : revokeDiscardPolicy(db, person, id, deps.now());
    logAccess([db], { caller, operation: "decide", outcome: outcome.ok ? 200 : outcome.error.status, crossScope: false, refs: [], at: deps.now() });
    if (!outcome.ok) {
      const { status, code } = outcome.error;
      deps.log.info(`discard-policy-${action}-refused`, { scope, policy: id, grant: caller.grant.id, code });
      // A count that moved since the page was read: the person reads the policy again before attesting.
      const moved = "dry_run_count" in outcome.error ? { message: `The dry run now rejects ${String(outcome.error.dry_run_count)}; read the page again before attesting.` } : {};
      throw new ApiError(status, code, moved);
    }
    deps.scopes.recordWrite(scope);
    deps.log.info(`discard-policy-${action}`, { scope, policy: id, grant: caller.grant.id });
    return c.redirect(discardHref(scope), 303);
  });
}
