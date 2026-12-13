import { html } from "hono/html";
import { z } from "zod";
import { agentEmailsOf } from "../config/file.js";
import type { QualityGatePort } from "../contracts/ports.js";
import type { Db } from "../db/connection.js";
import { agentApplicationEmails } from "../auth/credentials.js";
import { checkAccess, logAccess, personStillDecides } from "../auth/scope-check.js";
import { attestDiscardPolicy, previewDiscardPolicy, revokeDiscardPolicy, withdrawDiscardPolicy } from "../decision/discard-attest.js";
import { attestStandingDiscard, revokeStandingDiscard } from "../decision/standing-discard.js";
import type { DiscardReading } from "../decision/policy/discard-match.js";
import { RULE_NOT_REDACTED } from "../domain/redacted.js";
import { searchSettings } from "../domain/rules.js";
import { scopeOfRuleId } from "../domain/ids.js";
import { RuleId, ScopeName } from "../domain/schemas.js";
import { callerOf } from "../http/route-context.js";
import type { Context } from "hono";
import type { App, AppEnv, RouteDeps } from "../http/app.js";
import { ApiError, validationFailed } from "../http/errors.js";
import { discardPolicies, type PolicyOutcome } from "../trust/discard.js";
import type { DiscardPolicyPreview, DiscardPolicyState } from "../trust/discard-schemas.js";
import { FALLEN_LAST_PAGE, FALLEN_PAGE, fallenOriginals, rejectedBehindPage, standingDiscardsByDay, standingPolicies, STANDING_HITS, type FallenPage, type RejectedPage, type StandingCount, type StandingDay, type StandingDiscardState, type StandingHit } from "../trust/standing-discard.js";
import { readBody, requireCsrf } from "./identity.js";
import type { StandingFailure, StandingJobState } from "./standing-jobs.js";
import { send, viewer } from "./routes.js";
import { crumbs, day, layout, ruleHref, when, type Html, type Viewer } from "./views.js";

/*
 * The discard policies of a scope on the approval page (docs/approval-modes.md §17, D465, #412). The list reads no dry
 * run; a person opens one draft, which computes its dry run alone (#432 R3), and attests it with the count and the hash
 * of the matched set shown, or withdraws it; an attested policy is revoked from the list. Every write needs CSRF and the
 * right `decide`, as on every decision path of the page. The page shows ids, enums, counts, hashes and dates only.
 */

/** The writes on a policy, set-bound and standing: decision paths for the limit `decisions_per_minute` (`src/http/app.ts`). */
export const DISCARD_ACTION_PATH = /^\/approval\/discard-policies\/(?:[^/]+\/(?:attest|revoke|withdraw)|standing\/attest|standing\/[^/]+\/revoke)$/;

const STANDING_PATH = "/approval/discard-policies/standing";

/** The list, one draft's dry run and the rules behind one fallen original: reads under `requests_per_minute` (#432 S2). */
export const DISCARD_READ_PATH = /^\/approval\/discard-policies(?:\/[^/]+|\/fallen\/[^/]+)?$/;

export const DISCARD_PAGE_PATH = "/approval/discard-policies";

const PageQuery = z.object({ scope: ScopeName }).strict();
/** The list's page of fallen originals: 1 to the last the count's cap leaves, anything else 400. */
const ListQuery = PageQuery.extend({
  page: z
    .string()
    .regex(/^[1-9][0-9]{0,2}$/, "invalid page")
    .transform(Number)
    .refine((n) => n <= FALLEN_LAST_PAGE, `page is at most ${String(FALLEN_LAST_PAGE)}`)
    .optional(),
}).strict();
const PolicyId = z.string().regex(/^[1-9][0-9]{0,15}$/, "invalid policy id").transform(Number);
const Sha256 = z.string().regex(/^[0-9a-f]{64}$/);
const Count = z.string().regex(/^(?:0|[1-9][0-9]{0,8})$/).transform(Number);
const ACTIONS = { attest: ["scope", "policy_sha256", "dry_run_count", "match_sha256"], revoke: ["scope"], withdraw: ["scope"] } as const;
const STANDING_ACTIONS = { attest: ["scope", "typed_scope", "hits", "volume"], revoke: ["scope"] } as const;
/** A hit of the attest form; an empty choice reaches the writer, which answers `400 no-hits`. */
const Hit = z.enum(STANDING_HITS);
/** The form's one choice for `volume` (D10): none, `volume` or `volume-any`. */
const VOLUME_NONE = "none";
const VolumeChoice = z.enum([VOLUME_NONE, "volume", "volume-any"]);

/** The hits a sent form names: the boxes, and the `volume` choice unless none; a forged pair still reaches the writer. */
function formHits(fields: Record<string, string[]>): StandingHit[] {
  const hits = (fields.hits ?? []).map((hit) => parsed(Hit, hit));
  const volume = fields.volume === undefined ? VOLUME_NONE : parsed(VolumeChoice, once(fields, "volume"));
  return volume === VOLUME_NONE ? hits : [...hits, volume];
}
const TypedScope = z.string().max(64);

export function discardHref(scope: string): string {
  return `${DISCARD_PAGE_PATH}?scope=${encodeURIComponent(scope)}`;
}

/** The rules rejected behind one fallen original, beyond the first the list names (D480, S5). */
export function fallenHref(scope: string, original: string): string {
  return `${DISCARD_PAGE_PATH}/fallen/${encodeURIComponent(original)}?scope=${encodeURIComponent(scope)}`;
}

function policyHref(scope: string, id: number): string {
  return `${DISCARD_PAGE_PATH}/${String(id)}?scope=${encodeURIComponent(scope)}`;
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

const POLICY_STATE: Readonly<Record<DiscardPolicyState["state"], string>> = { draft: "Draft", withdrawn: "Withdrawn", active: "Active", revoked: "Revoked" };

/** One row of a policy's facts; a value the policy does not have yet leaves its row out. */
function fact(label: string, value: Html | string | number | null): Html | string {
  return value === null ? "" : html`<dt>${label}</dt><dd>${value}</dd>`;
}

function policyItem(viewer: Viewer, scope: string, policy: DiscardPolicyState): Html {
  const action = `${DISCARD_PAGE_PATH}/${String(policy.id)}`;
  const ended = policy.revoked_at ?? policy.withdrawn_at;
  const attested = policy.attested_at === null ? "" : html`${fact("Attested by", policy.attested_by_identity)}<dt>Since</dt><dd>${when(policy.attested_at, viewer.zone)}</dd>${fact("Dry run", policy.dry_run_count)}<dt>Rejected</dt><dd>${policy.applied}</dd>`;
  const acts =
    policy.state === "draft"
      ? html`<div class="acts"><a href="${policyHref(scope, policy.id)}">Compute its dry run</a><form method="post" action="${action}/withdraw">${hiddenFields(viewer, scope, {})}<button class="quiet" type="submit">Withdraw</button></form></div>`
      : policy.state === "active"
        ? html`<div class="acts"><form method="post" action="${action}/revoke">${hiddenFields(viewer, scope, {})}<button class="quiet" type="submit">Revoke</button></form></div>`
        : "";
  return html`<li><h2>Policy ${policy.id}</h2><p class="meta">${filterText(policy)}</p>
<dl class="facts"><dt>State</dt><dd>${POLICY_STATE[policy.state]}${ended === null ? "" : html` ${when(ended, viewer.zone)}`}</dd>${attested}</dl>${acts}</li>`;
}

/** What the standing section reads (D480, S5): the policies, their last seven zone days, and one page of fallen originals with the wording of every rule named. */
interface StandingView {
  policies: readonly StandingDiscardState[];
  byDay: ReadonlyMap<number, readonly StandingDay[]>;
  fallen: FallenPage;
  page: number;
  statements: ReadonlyMap<string, string>;
}

/** The wording of each rule not erased, in one read; an erased one keeps its id only (docs/redaction.md 4.2). */
function statementsOf(db: Db, ids: readonly string[]): Map<string, string> {
  if (ids.length === 0) return new Map();
  const rows = db
    .prepare(`SELECT r.id, c.statement FROM rule r JOIN current_version c ON c.rule_id = r.id WHERE r.id IN (SELECT value FROM json_each(?)) AND ${RULE_NOT_REDACTED}`)
    .all(JSON.stringify(ids)) as { id: string; statement: string }[];
  return new Map(rows.map((row) => [row.id, row.statement]));
}

function ruleLink(id: string, statements: ReadonlyMap<string, string>): Html {
  return html`<a href="${ruleHref(id)}">${statements.get(id) ?? id}</a>`;
}

function standingItem(viewer: Viewer, scope: string, p: StandingDiscardState, days: readonly StandingDay[]): Html {
  const zone = viewer.zone;
  const counts = p.hits.map((hit) => `${hit} ${String(p.discarded[hit] ?? 0)}`).join(", ");
  const rows = days.map((d) => html`<tr><td>${day(d.day)}</td>${p.hits.map((hit) => html`<td class="num">${d.discarded[hit] ?? 0}</td>`)}</tr>`);
  const revoke =
    p.revoked_at === null
      ? html`<div class="acts"><form method="post" action="${STANDING_PATH}/${String(p.id)}/revoke">${hiddenFields(viewer, scope, {})}<button class="quiet" type="submit">Revoke</button></form></div>`
      : "";
  return html`<li><h3>Standing policy ${p.id}</h3>
<dl class="facts"><dt>State</dt><dd>${p.revoked_at === null ? "Active" : html`Revoked ${when(p.revoked_at, zone)}`}</dd><dt>Hits</dt><dd>${p.hits.join(", ")}</dd><dt>Attested by</dt><dd>${p.attested_by_identity}</dd><dt>Since</dt><dd>${when(p.attested_at, zone)}</dd><dt>Rejected</dt><dd>${counts}</dd></dl>${revoke}
<div class="scroll"><table class="days"><caption>Rejected per day</caption><thead><tr><th scope="col">Day</th>${p.hits.map((hit) => html`<th scope="col" class="num">${hit}</th>`)}</tr></thead><tbody>${rows}</tbody></table></div></li>`;
}

/** One hit's count of the dry run, emphasised as a set-bound draft's; a lower bound where the read stopped at the cap (Q2 of the cut). */
function hitCount(count: StandingCount, hit: StandingHit): Html {
  const n = html`<strong class="count">${count.hits[hit] ?? 0}</strong>`;
  return count.capped ? html`rejects at least ${n} now` : html`rejects ${n} now`;
}

/**
 * The attestation of a standing policy (D480, S6) on its own page, as a set-bound draft's (#432 R3): per hit what the dry
 * run would reject now, the hits and the scope typed again. `volume` and `volume-any` exclude each other (E-083), so the
 * form offers them as one choice (field `volume`, D10); the writer still refuses both together (`hits-conflict`).
 */
function standingAttestPage(viewer: Viewer, scope: string, count: StandingCount, finished: Html): Html {
  const read = count.capped ? `first ${String(count.examined)}` : String(count.examined);
  const volume = (value: string, label: string, hit: StandingHit | null): Html =>
    html`<label class="check"><input type="radio" name="volume" value="${value}"${hit === null ? html` checked` : ""}> ${label}${hit === null ? "" : html` <span class="meta">${hitCount(count, hit)}</span>`}</label>`;
  const body = html`${crumbs([{ href: discardHref(scope), text: `Discard policies of ${scope}` }, { href: null, text: "Standing policy" }])}
<div class="claim"><h1>Standing policy of ${scope}</h1><p class="meta">Dry run over ${read} open proposals, finished ${finished}</p></div>
<form method="post" action="${STANDING_PATH}/attest" class="standing-attest">${hiddenFields(viewer, scope, {})}
<fieldset><legend>Hits</legend><label class="check"><input type="checkbox" name="hits" value="duplicate"> duplicate <span class="meta">${hitCount(count, "duplicate")}</span></label></fieldset>
<fieldset><legend>volume</legend>${volume(VOLUME_NONE, "none", null)}${volume("volume", "first exception", "volume")}${volume("volume-any", "any place", "volume-any")}</fieldset>
<label for="typed-scope">Type ${scope} to confirm</label><input type="text" id="typed-scope" name="typed_scope" autocomplete="off" spellcheck="false" required>
<div class="acts"><button type="submit">Attest standing policy for ${scope}</button></div></form>`;
  return layout(`Standing policy of ${scope}`, viewer, body);
}

/** The page of the standing policy's dry run (D498); the page reloads itself every 5 s while it runs, without script. */
const REFRESH = html`<meta http-equiv="refresh" content="5">\n`;

/** `refresh=0`: the running page without its reload, for a person who reads at their own pace (WCAG 2.2.1). */
const StandingQuery = PageQuery.extend({ refresh: z.literal("0").optional() }).strict();

function standingHref(scope: string, still = false): string {
  return `${STANDING_PATH}?scope=${encodeURIComponent(scope)}${still ? "&refresh=0" : ""}`;
}

/** What failed and the next step, per code; the error itself is in the log only (#577 S1). */
const FAILURE_TEXT: Record<StandingFailure, string> = {
  "scope-closed": "The scope is no longer open. Compute its dry run again once it is.",
  "scope-locked": "The scope is locked until its data is restored. Compute its dry run again afterwards.",
  internal: "The dry run stopped on an error. Compute it again.",
};

function runningState(scope: string, job: Extract<StandingJobState, { state: "running" }>, zone: string, reloads: boolean): Html {
  const read = job.of === null ? html`${job.examined} open proposals read` : html`${job.examined} of ${job.of} open proposals read`;
  const toggle = reloads ? html`<a href="${standingHref(scope, true)}">Stop reloading</a>` : html`<a href="${standingHref(scope, true)}">Reload</a>`;
  return html`<div class="notice" role="status"><p><strong>Dry run running: ${read}</strong></p><p class="meta">Started ${when(job.started_at, zone)} · ${toggle}</p></div>`;
}

/**
 * The standing policy's page in each state of its dry run (D498): the attest form only beside a finished count, as before
 * only after the run; while it runs when it started and how many open proposals it read, no form; without a run or after
 * a failed one the form that starts it.
 */
function standingJobPage(viewer: Viewer, scope: string, job: StandingJobState, zone: string, reloads: boolean): Html {
  if (job.state === "done") return standingAttestPage(viewer, scope, job.count, when(job.finished_at, zone));
  const start = (label: string): Html => html`<div class="acts"><form method="post" action="${STANDING_PATH}">${hiddenFields(viewer, scope, {})}<button type="submit">${label}</button></form></div>`;
  const state =
    job.state === "running"
      ? runningState(scope, job, zone, reloads)
      : job.state === "failed"
        ? html`<p class="alert" role="alert">Dry run failed ${when(job.finished_at, zone)}. ${FAILURE_TEXT[job.code]}</p>${start("Compute its dry run again")}`
        : start("Compute its dry run");
  const body = html`${crumbs([{ href: discardHref(scope), text: `Discard policies of ${scope}` }, { href: null, text: "Standing policy" }])}
<div class="claim"><h1>Standing policy of ${scope}</h1></div>
${state}`;
  return layout(`Standing policy of ${scope}`, viewer, body, job.state === "running" && reloads ? REFRESH : "");
}

/** Links to the neighbouring pages of `base`, {@link FALLEN_PAGE} a page of `total`; links only, no form. */
function pageLinks(base: string, page: number, total: number): Html {
  const href = (n: number): string => `${base}&page=${String(n)}`;
  const links = [page > 1 ? html` <a href="${href(page - 1)}">Previous</a>` : null, page * FALLEN_PAGE < total ? html` <a href="${href(page + 1)}">Next</a>` : null].filter((link) => link !== null);
  return links.length === 0 ? html`` : html`<p class="meta pages">Page ${page}${links}</p>`;
}

/**
 * The standing policies with their revocation, while none is active and the viewer decides in the scope the form that
 * computes the attestation's dry run (the list computes none, as for a set-bound draft), and the fallen originals.
 */
function standingSection(viewer: Viewer, scope: string, view: StandingView, decides: boolean): Html {
  const list = view.policies.length === 0 ? html`<p class="empty">No standing policy.</p>` : html`<ul class="list policies">${view.policies.map((p) => standingItem(viewer, scope, p, view.byDay.get(p.id) ?? []))}</ul>`;
  const attest = html`<div class="acts"><form method="post" action="${STANDING_PATH}">${hiddenFields(viewer, scope, {})}<button class="quiet" type="submit">Standing policy: compute its dry run</button></form></div>`;
  const policies = !decides || view.policies.some((p) => p.revoked_at === null) ? list : html`${list}${attest}`;
  const fallen = view.fallen.fallen.map((f) => {
    const more = f.behind - f.rejected.length;
    return html`<li>${ruleLink(f.original, view.statements)}<p class="meta">Rejected behind it: ${f.behind}</p><ul class="behind">${f.rejected.map((id) => html`<li>${ruleLink(id, view.statements)}</li>`)}${more > 0 ? html`<li><a href="${fallenHref(scope, f.original)}">${more} more</a></li>` : ""}</ul></li>`;
  });
  const total = view.fallen.capped ? `at least ${String(view.fallen.total)}` : String(view.fallen.total);
  return html`<section class="standing"><h2>Standing policies</h2>${policies}${
    view.fallen.total === 0 ? "" : html`<h2>Fallen originals <span class="meta">${total}</span></h2><ul class="list">${fallen}</ul>${pageLinks(discardHref(scope), view.page, view.fallen.total)}`
  }</section>`;
}

function listPage(viewer: Viewer, scope: string, policies: readonly DiscardPolicyState[], standing: StandingView, decides: boolean): Html {
  const body = html`${crumbs([{ href: "/approval", text: "Open proposals" }, { href: null, text: `Discard policies of ${scope}` }])}
<div class="claim"><h1>Discard policies of ${scope}</h1></div>
${policies.length === 0 ? html`<p class="empty">No discard policy in ${scope}.</p>` : html`<ul class="list policies">${policies.map((policy) => policyItem(viewer, scope, policy))}</ul>`}
${standingSection(viewer, scope, standing, decides)}`;
  return layout(`Discard policies of ${scope}`, viewer, body);
}

/** The standing section's reads, all from the scope file the list route already opened. */
function standingView(db: Db, zone: string, now: Date, page: number): StandingView {
  const fallen = fallenOriginals(db, page);
  const named = fallen.fallen.flatMap((f) => [f.original, ...f.rejected]);
  return { policies: standingPolicies(db), byDay: standingDiscardsByDay(db, zone, now), fallen, page, statements: statementsOf(db, named) };
}

/** The rules rejected behind one fallen original, a page of them, read only (D480, S5). */
function fallenRulesPage(viewer: Viewer, scope: string, original: string, behind: RejectedPage, page: number, statements: ReadonlyMap<string, string>): Html {
  const total = behind.capped ? `at least ${String(behind.total)}` : String(behind.total);
  const body = html`${crumbs([{ href: discardHref(scope), text: `Discard policies of ${scope}` }, { href: null, text: "Fallen original" }])}
<div class="claim"><h1>${statements.get(original) ?? original}</h1><p class="meta">Rejected behind it: ${total}</p><p><a href="${ruleHref(original)}">Original rule</a></p></div>
<ul class="list">${behind.rejected.map((id) => html`<li>${ruleLink(id, statements)}</li>`)}</ul>
${pageLinks(fallenHref(scope, original), page, behind.total)}`;
  return layout(`Fallen original of ${scope}`, viewer, body);
}

function draftPage(viewer: Viewer, scope: string, preview: DiscardPolicyPreview): Html {
  const policy = preview.policy;
  const left = Object.entries(preview.skipped).map(([reason, count]) => html`<li>${reason}: ${count}</li>`);
  const fields = { policy_sha256: policy.policy_sha256, dry_run_count: String(preview.dry_run_count), match_sha256: preview.match_sha256 };
  const body = html`${crumbs([{ href: discardHref(scope), text: `Discard policies of ${scope}` }, { href: null, text: `Policy ${String(policy.id)}` }])}
<div class="claim"><h1>Policy ${policy.id}</h1><p class="meta">${filterText(policy)}</p></div>
<p>It would reject <strong>${preview.dry_run_count}</strong> open proposals now (set ${preview.match_sha256.slice(0, 12)}); only these, never a later one.</p>
${left.length === 0 ? "" : html`<p>Left alone:</p><ul>${left}</ul>`}
${policy.state === "draft" ? html`<form method="post" action="${DISCARD_PAGE_PATH}/${String(policy.id)}/attest">${hiddenFields(viewer, scope, fields)}<button type="submit">Attest: reject these ${preview.dry_run_count}</button></form>` : html`<p>${policy.state}: what it would still reject of its set.</p>`}`;
  return layout(`Policy ${String(policy.id)} of ${scope}`, viewer, body);
}

/**
 * The person's attestation and revocation of the standing policy on the page (approval-modes.md §17.8, D480, S6): CSRF
 * and the right `decide` as on every decision path of the page; the writer checks the person, the right to decide in
 * the scope (P-10574), the typed scope and the hits. Refused and logged as the D465 actions.
 */
function registerStandingActions(app: App, deps: RouteDeps): void {
  const handle = async (c: Context<AppEnv>, action: "attest" | "revoke"): Promise<Response> => {
    const caller = callerOf(c);
    const id = action === "revoke" ? parsed(PolicyId, c.req.param("id") ?? "") : null;
    const { fields, csrf } = await readBody(c, STANDING_ACTIONS[action]);
    requireCsrf(c, caller, csrf, deps);
    const scope = parsed(ScopeName, once(fields, "scope"));
    const db = checkAccess(caller, { operation: "decide", scopes: [scope], crossScope: false }, deps).dbs.get(scope);
    if (db === undefined) throw new Error("checked scope has no handle");
    const agentEmails = new Set([...agentEmailsOf(deps.config), ...agentApplicationEmails(deps.auth)]);
    const person = { grantId: caller.grant.id, identity: caller.credential.identity, agentEmails, via: "approval" as const };
    const now = deps.now();
    const outcome =
      id === null
        ? attestStandingDiscard(db, scope, person, { scope: parsed(TypedScope, once(fields, "typed_scope")).trim(), hits: formHits(fields) }, {
            now,
            decides: (grant, on) => personStillDecides(deps.ops.listGrants(), grant, on, now, agentEmails),
          })
        : revokeStandingDiscard(db, person, id, now);
    logAccess([db], { caller, operation: "decide", outcome: outcome.ok ? 200 : outcome.error.status, crossScope: false, refs: [], at: now });
    if (!outcome.ok) {
      const { status, code } = outcome.error;
      deps.log.info(`standing-discard-${action}-refused`, { scope, policy: id, grant: caller.grant.id, code });
      // The page names each code's title and next step (`ERROR_TEXT` of views.ts).
      throw new ApiError(status, code);
    }
    deps.scopes.recordWrite(scope);
    // The page's dry run of the scope no longer describes it (D498).
    deps.standingJobs.forget(scope);
    deps.log.info(`standing-discard-${action}`, { scope, policy: outcome.policy.id, grant: caller.grant.id });
    return c.redirect(discardHref(scope), 303);
  };
  app.post(`${STANDING_PATH}/attest`, (c) => handle(c, "attest"));
  app.post(`${STANDING_PATH}/:id/revoke`, (c) => handle(c, "revoke"));
}

/** The pages and the person's attestation, revocation and withdrawal (§17, D465). `quality`: the gate the classification reads. */
export function registerDiscardPages(app: App, deps: RouteDeps, quality?: QualityGatePort): void {
  const reading = (): DiscardReading => ({ now: deps.now(), search: searchSettings(deps.config), approval: deps.config.approval, feeders: deps.config.feeders, log: deps.log, ...(quality === undefined ? {} : { gate: quality }) });

  app.get(DISCARD_PAGE_PATH, (c) => {
    const caller = callerOf(c);
    const query = ListQuery.safeParse(c.req.query());
    if (!query.success) throw validationFailed(query.error);
    const { scope, page = 1 } = query.data;
    const db = checkAccess(caller, { operation: "list_proposals", scopes: [scope], crossScope: false }, deps).dbs.get(scope);
    if (db === undefined) throw new Error("checked scope has no handle");
    logAccess([db], { caller, operation: "list_proposals", outcome: 200, crossScope: false, refs: [], at: deps.now() });
    const decides = caller.grant.rights.includes("decide") && caller.grant.scopes.includes(scope);
    return send(c, listPage(viewer(caller, deps), scope, discardPolicies(db), standingView(db, deps.config.zone, deps.now(), page), decides));
  });

  app.get(`${DISCARD_PAGE_PATH}/fallen/:rule`, (c) => {
    const caller = callerOf(c);
    const original = parsed(RuleId, c.req.param("rule"));
    const query = ListQuery.safeParse(c.req.query());
    if (!query.success) throw validationFailed(query.error);
    const { scope, page = 1 } = query.data;
    const db = checkAccess(caller, { operation: "list_proposals", scopes: [scope], crossScope: false }, deps).dbs.get(scope);
    if (db === undefined) throw new Error("checked scope has no handle");
    const behind = scopeOfRuleId(original) === scope ? rejectedBehindPage(db, original, page) : undefined;
    logAccess([db], { caller, operation: "list_proposals", outcome: behind === undefined ? 404 : 200, crossScope: false, refs: [], at: deps.now() });
    if (behind === undefined) throw new ApiError(404, "not-found");
    return send(c, fallenRulesPage(viewer(caller, deps), scope, original, behind, page, statementsOf(db, [original, ...behind.rejected])));
  });

  // The attestation's dry run reads up to DISCARD_COUNT_MAX open proposals, page by page with a turn of the event loop
  // between two pages, so its memory stays flat and other requests are served (P-13386). It takes 17 to 19 s at 2700 and
  // 54 s at 5000 on a laptop, about 69 s at 2230 in production (D498; the 10 to 12 s of D497 were wrong), so it runs as a
  // job of the scope (`StandingJobs`): the POST starts it, or attaches to the one running, and answers 303 at once.
  // A POST with CSRF, as `/approval/auto`: a GET would let another site start it in a decider's session (A-9288). Only
  // the right `decide` runs it, since only a person who decides may attest (P-10574); one refused runs none.
  app.post(STANDING_PATH, async (c) => {
    const caller = callerOf(c);
    const { fields, csrf } = await readBody(c, ["scope"]);
    requireCsrf(c, caller, csrf, deps);
    const scope = parsed(ScopeName, once(fields, "scope"));
    const db = checkAccess(caller, { operation: "decide", scopes: [scope], crossScope: false }, deps).dbs.get(scope);
    if (db === undefined) throw new Error("checked scope has no handle");
    const active = standingPolicies(db).some((p) => p.revoked_at === null);
    logAccess([db], { caller, operation: "decide", outcome: active ? 409 : 200, crossScope: false, refs: [], at: deps.now() });
    if (active) throw new ApiError(409, "already-active");
    deps.standingJobs.start(scope, () => (deps.scopes.exists(scope) ? deps.scopes.open(scope) : undefined), caller.grant.id);
    return c.redirect(standingHref(scope), 303);
  });

  // The job's state, read only: it starts nothing (A-9288). The right `decide` as the POST, since only a person who may
  // attest sees the count and the form. Before `/:id`, which would read `standing` as a policy id.
  app.get(STANDING_PATH, (c) => {
    const caller = callerOf(c);
    const query = StandingQuery.safeParse(c.req.query());
    if (!query.success) throw validationFailed(query.error);
    const { scope, refresh } = query.data;
    const db = checkAccess(caller, { operation: "decide", scopes: [scope], crossScope: false }, deps).dbs.get(scope);
    if (db === undefined) throw new Error("checked scope has no handle");
    const active = standingPolicies(db).some((p) => p.revoked_at === null);
    logAccess([db], { caller, operation: "decide", outcome: active ? 409 : 200, crossScope: false, refs: [], at: deps.now() });
    if (active) throw new ApiError(409, "already-active");
    return send(c, standingJobPage(viewer(caller, deps), scope, deps.standingJobs.read(scope), deps.config.zone, refresh === undefined));
  });

  app.get(`${DISCARD_PAGE_PATH}/:id`, (c) => {
    const caller = callerOf(c);
    const id = parsed(PolicyId, c.req.param("id"));
    const query = PageQuery.safeParse(c.req.query());
    if (!query.success) throw validationFailed(query.error);
    const { scope } = query.data;
    const db = checkAccess(caller, { operation: "list_proposals", scopes: [scope], crossScope: false }, deps).dbs.get(scope);
    if (db === undefined) throw new Error("checked scope has no handle");
    const preview = previewDiscardPolicy(db, scope, id, reading());
    logAccess([db], { caller, operation: "list_proposals", outcome: preview.ok ? 200 : preview.error.status, crossScope: false, refs: [], at: deps.now() });
    if (!preview.ok) throw new ApiError(preview.error.status, preview.error.code);
    return send(c, draftPage(viewer(caller, deps), scope, preview.preview));
  });

  // Before `/:id/:action`, which would read `standing` as a policy id.
  registerStandingActions(app, deps);

  app.post(`${DISCARD_PAGE_PATH}/:id/:action`, async (c) => {
    const caller = callerOf(c);
    const id = parsed(PolicyId, c.req.param("id"));
    const action = c.req.param("action");
    if (action !== "attest" && action !== "revoke" && action !== "withdraw") throw new ApiError(404, "not-found");
    const { fields, csrf } = await readBody(c, ACTIONS[action]);
    requireCsrf(c, caller, csrf, deps);
    const scope = parsed(ScopeName, once(fields, "scope"));
    const db = checkAccess(caller, { operation: "decide", scopes: [scope], crossScope: false }, deps).dbs.get(scope);
    if (db === undefined) throw new Error("checked scope has no handle");
    const person = { grantId: caller.grant.id, identity: caller.credential.identity, agentEmails: agentEmailsOf(deps.config), via: "approval" as const };
    const request = (): { id: number; policySha256: string; dryRunCount: number; matchSha256: string } => ({
      id,
      policySha256: parsed(Sha256, once(fields, "policy_sha256")),
      dryRunCount: parsed(Count, once(fields, "dry_run_count")),
      matchSha256: parsed(Sha256, once(fields, "match_sha256")),
    });
    const outcome: PolicyOutcome =
      action === "attest"
        ? attestDiscardPolicy(db, scope, person, request(), reading())
        : action === "revoke"
          ? revokeDiscardPolicy(db, person, id, deps.now())
          : withdrawDiscardPolicy(db, id, caller.grant.id, deps.now());
    logAccess([db], { caller, operation: "decide", outcome: outcome.ok ? 200 : outcome.error.status, crossScope: false, refs: [], at: deps.now() });
    if (!outcome.ok) {
      const { status, code } = outcome.error;
      deps.log.info(`discard-policy-${action}-refused`, { scope, policy: id, grant: caller.grant.id, code });
      // A count that moved since the page was read: the person reads the policy again before attesting.
      const moved = "dry_run_count" in outcome.error ? { message: `The dry run now rejects ${String(outcome.error.dry_run_count)}; read the policy again before attesting.` } : {};
      throw new ApiError(status, code, moved);
    }
    deps.scopes.recordWrite(scope);
    deps.log.info(`discard-policy-${action}`, { scope, policy: id, grant: caller.grant.id });
    return c.redirect(discardHref(scope), 303);
  });
}
