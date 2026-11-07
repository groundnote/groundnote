import type { Context } from "hono";
import { html } from "hono/html";
import { z } from "zod";
import { csrfPasses } from "../auth/csrf.js";
import { checkAccess, logAccess, type Caller, type Operation } from "../auth/scope-check.js";
import type { Db } from "../db/connection.js";
import { ScopeName } from "../domain/schemas.js";
import { entityRef, scopeOfEntityId } from "../graph/ids.js";
import { pathNames } from "../graph/read.js";
import { callerOf, type App, type AppEnv, type RouteDeps } from "../http/app.js";
import { ApiError, readForm, readJson } from "../http/errors.js";
import { pendingStructure, type PendingEntity } from "../structure/pending.js";
import { mergeBatch, splitEntity, type MergeError, type MergeErrorCode, type MergeRequest, type MergeResult } from "../structure/merge.js";
import type { StructureContext } from "../structure/review.js";
import { send, viewer } from "./routes.js";
import { crumbs, IDENTITY_PAGE, identityHref, injectionNotice, layout, when, type Html, type Viewer } from "./views.js";

/*
 * "Same entity" (docs/memory.md §4, D301): merge candidates, a batch merge, open merges with their split,
 * and the history. Merging is a person's decision only: every path here lies under `/approval/`, the
 * approval channel (persons, `decide`), and each write needs the CSRF token and the same origin. Names and
 * reasons come from assistants or other persons and are escaped by `hono/html`.
 */

const MERGE_PATH = "/approval/identity/merge";
const SPLIT_PATH = "/approval/identity/split";
/** `from>into`, both entity ids of one scope. */
const PAIR = /^([a-z][a-z0-9-]*-e\d+)>([a-z][a-z0-9-]*-e\d+)$/;
const MAX_BATCH = 50;

type Done = "merge" | "split";

const DONE_TEXT: Readonly<Record<Done, string>> = {
  merge: "Merged. The given-up entities are archived; their names and ids still lead to the one that stays.",
  split: "Split. Both entities stand on their own again; what came later is listed for you below.",
};

const ERROR_TEXT: Readonly<Record<MergeErrorCode, string>> = {
  "not-found": "One of the entities is not in this scope.",
  "same-entity": "An entity cannot be merged into itself.",
  "type-mismatch": "Only entities of one type can be merged.",
  archived: "One of them is archived or already merged.",
  redacted: "One of them was deleted for good.",
  "has-children": "The entity you give up still has children.",
  "not-merged": "This entity has no merge to undo.",
  "version-outdated": "The entity changed after the merge.",
  "duplicate-candidate": "An entity of the same type and name now lives at the old place.",
  "reason-missing": "A reason is missing.",
  "link-conflict": "Both hold the same link with a different decision; decide that link first.",
};

const Query = z.object({
  scope: ScopeName,
  done: z.enum(["merge", "split"]).optional(),
  n: z.coerce.number().int().min(1).max(MAX_BATCH).optional(),
  error: z.enum(Object.keys(ERROR_TEXT) as [MergeErrorCode, ...MergeErrorCode[]]).optional(),
});

interface OpenMerge {
  id: string;
  from_id: string;
  into_id: string;
  decided_by: string;
  decided_at: string;
  reason: string;
}

interface PastSplit {
  id: string;
  merge_id: string;
  from_id: string;
  into_id: string;
  decided_by: string;
  decided_at: string;
  undecided: string;
}

export interface IdentityData {
  candidates: { entity: PendingEntity; into: PendingEntity["candidates"] }[];
  open: (OpenMerge & { from: string[]; into: string[] })[];
  splits: (PastSplit & { from: string[]; into: string[]; undecidedCount: number })[];
}

function readData(db: Db): IdentityData {
  const candidates = pendingStructure(db)
    .filter((i): i is PendingEntity => i.kind === "entity")
    .map((entity) => ({ entity, into: entity.candidates.filter((c) => c.type === entity.type && c.status !== "archived") }))
    .filter((c) => c.into.length > 0);
  const open = (
    db
      .prepare(
        `SELECT m.id, m.from_id, m.into_id, m.decided_by, m.decided_at, m.reason FROM entity_merge m
          WHERE NOT EXISTS (SELECT 1 FROM entity_split s WHERE s.merge_id = m.id) ORDER BY m.seq DESC LIMIT 200`,
      )
      .all() as OpenMerge[]
  ).map((m) => ({ ...m, from: pathNames(db, m.from_id), into: pathNames(db, m.into_id) }));
  const splits = (
    db
      .prepare(
        `SELECT s.id, s.merge_id, m.from_id, m.into_id, s.decided_by, s.decided_at, s.undecided FROM entity_split s
           JOIN entity_merge m ON m.id = s.merge_id ORDER BY s.seq DESC LIMIT 50`,
      )
      .all() as PastSplit[]
  ).map((s) => {
    const undecided = JSON.parse(s.undecided) as { identifiers: string[]; links: string[] };
    return { ...s, from: pathNames(db, s.from_id), into: pathNames(db, s.into_id), undecidedCount: undecided.identifiers.length + undecided.links.length };
  });
  return { candidates, open, splits };
}

function path(names: readonly string[]): Html {
  return html`<span class="path">${names.map((name, i) => html`${i === 0 ? "" : html`<span class="sep" aria-hidden="true"> › </span>`}<span>${name}</span>`)}</span>`;
}

function csrf(viewer: Viewer): Html {
  return html`<input type="hidden" name="csrf" value="${viewer.csrf}">`;
}

function candidateItem(c: IdentityData["candidates"][number], viewer: Viewer): Html {
  const e = c.entity;
  return html`<article class="change" id="${e.id}"><h3>${path(e.path)}</h3>
${e.unusualCharacters ? html`<p class="meta"><span class="pill-caution">The name holds letters that may imitate another name</span></p>` : ""}
${injectionNotice("this name", [e.name, ...e.aliases])}
<ul class="choices">${c.into.map(
    (into) =>
      html`<li><label><input type="checkbox" name="pair" value="${e.id}>${into.id}"> Same as ${path(into.path)} <span class="meta">(${into.match})</span></label></li>`,
  )}</ul>
${csrf(viewer)}</article>`;
}

function openItem(m: IdentityData["open"][number], viewer: Viewer): Html {
  return html`<article class="change" id="${m.id}"><h3>${path(m.from)} → ${path(m.into)}</h3>
<p class="meta">Merged ${when(m.decided_at, viewer.zone)} by ${viewer.grantLabel(m.decided_by)}: ${m.reason}</p>
<form method="post" action="${SPLIT_PATH}">${csrf(viewer)}<input type="hidden" name="from" value="${m.from_id}">
<label>Why are they two? <input type="text" name="reason" required maxlength="1000"></label> <button type="submit">Split</button></form></article>`;
}

function splitItem(s: IdentityData["splits"][number], viewer: Viewer): Html {
  return html`<li>${path(s.from)} split from ${path(s.into)} ${when(s.decided_at, viewer.zone)} by ${viewer.grantLabel(s.decided_by)}${
    s.undecidedCount === 0 ? "" : html` <span class="pill-caution">${String(s.undecidedCount)} later items stayed with ${s.into.at(-1) ?? s.into_id}</span>`
  }</li>`;
}

export function identityPage(viewer: Viewer, scope: string, data: IdentityData, query: Pick<z.infer<typeof Query>, "done" | "n" | "error">): Html {
  const done = query.done === undefined ? "" : html`<div class="done" role="status"><p><strong>${query.done === "merge" && query.n !== undefined ? `Merged ${String(query.n)}. ` : ""}${DONE_TEXT[query.done]}</strong></p></div>`;
  const error = query.error === undefined ? "" : html`<div class="error" role="alert"><p><strong>${ERROR_TEXT[query.error]}</strong> Nothing was changed.</p></div>`;
  const body = html`${crumbs([{ href: "/approval", text: "Open proposals" }, { href: null, text: `Same entity in ${scope}` }])}
${done}${error}
<div class="claim intro"><h1>Same entity in ${scope}</h1><p class="meta">Only you decide that two entities are one. A merge moves identifiers and links to the one that stays; a split undoes it.</p></div>
<section aria-labelledby="candidates-h"><h2 id="candidates-h">Might be the same</h2>
${
  data.candidates.length === 0
    ? html`<p class="empty">No merge candidates in ${scope}.</p>`
    : html`<form method="post" action="${MERGE_PATH}">${csrf(viewer)}<div class="changes">${data.candidates.map((c) => candidateItem(c, viewer))}</div>
<label>Why are they one? <input type="text" name="reason" required maxlength="1000"></label> <button type="submit">Merge the ticked</button></form>`
}</section>
<section aria-labelledby="open-h"><h2 id="open-h">Merged</h2>${data.open.length === 0 ? html`<p class="empty">No merges.</p>` : html`<div class="changes">${data.open.map((m) => openItem(m, viewer))}</div>`}</section>
${data.splits.length === 0 ? "" : html`<section aria-labelledby="splits-h"><h2 id="splits-h">Split again</h2><ul>${data.splits.map((s) => splitItem(s, viewer))}</ul></section>`}`;
  return layout(`Same entity in ${scope}`, viewer, body);
}

interface Body {
  fields: Record<string, string[]>;
  csrf: string | undefined;
  form: boolean;
}

/** JSON `{pairs?: string[], from?: string, reason: string}` or a form repeating `pair`; nothing else. */
async function readBody(c: Context<AppEnv>, allowed: readonly string[]): Promise<Body> {
  const type = (c.req.header("content-type") ?? "").split(";")[0]?.trim().toLowerCase();
  const fields: Record<string, string[]> = {};
  if (type === "application/json") {
    const body = await readJson(c);
    if (typeof body !== "object" || body === null || Array.isArray(body)) throw new ApiError(400, "validation-failed", { message: "body must be an object" });
    for (const [name, value] of Object.entries(body)) {
      const key = name === "pairs" ? "pair" : name;
      const list = Array.isArray(value) ? (value as unknown[]) : [value];
      if (!allowed.includes(key) || list.some((v) => typeof v !== "string")) throw new ApiError(400, "validation-failed", { message: `${name} is not accepted here` });
      fields[key] = list as string[];
    }
    return { fields, csrf: c.req.header("csrf"), form: false };
  }
  if (type !== "application/x-www-form-urlencoded" && type !== "multipart/form-data") throw new ApiError(400, "validation-failed", { message: "body must be JSON or a form" });
  let token: string | undefined;
  for (const [name, value] of Object.entries(await readForm(c, { all: true }))) {
    const list = Array.isArray(value) ? value : [value];
    if (list.some((v) => typeof v !== "string")) throw new ApiError(400, "validation-failed", { message: `${name} must be text` });
    if (name === "csrf") {
      token = list[0] as string;
      continue;
    }
    if (!allowed.includes(name)) throw new ApiError(400, "validation-failed", { message: `${name} is not accepted here` });
    fields[name] = list as string[];
  }
  return { fields, csrf: token ?? c.req.header("csrf"), form: true };
}

function requireCsrf(c: Context<AppEnv>, caller: Caller, token: string | undefined, deps: RouteDeps): void {
  const ok = csrfPasses({
    origin: c.req.header("origin"),
    secFetchSite: c.req.header("sec-fetch-site"),
    token,
    publicUrl: deps.config.public_url,
    secret: deps.auth.sessionSecret,
    identity: caller.credential.identity,
  });
  if (ok) return;
  deps.log.warn("access-denied", { grant: caller.grant.id, channel: caller.channel, code: "csrf-failed" });
  throw new ApiError(403, "csrf-failed");
}

function one(fields: Record<string, string[]>, name: string): string {
  const list = fields[name] ?? [];
  if (list.length !== 1 || list[0] === undefined) throw new ApiError(400, "validation-failed", { message: `${name} must be given once` });
  return list[0];
}

/** The bounds the store checks, said before it: 1 to 1000 characters after trimming. */
const Reason = z.string().trim().min(1).max(1000);

function reasonOf(fields: Record<string, string[]>): string {
  const parsed = Reason.safeParse(one(fields, "reason"));
  if (!parsed.success) throw new ApiError(400, "validation-failed", { message: "reason must be 1 to 1000 characters" });
  return parsed.data;
}

function context(caller: Caller, scope: string, deps: RouteDeps): StructureContext {
  return {
    scope,
    grantId: caller.grant.id,
    identity: caller.credential.identity,
    now: deps.now(),
    zone: deps.config.zone,
    maxDepth: deps.config.graph.max_depth,
    approval: deps.config.approval,
    log: deps.log,
  };
}

/** Scope check, then the write and its `search_log` row in one transaction. */
function decide<T extends { refs: string[] }>(caller: Caller, scope: string, deps: RouteDeps, write: (db: Db, ctx: StructureContext) => MergeResult<T>, failedRef: string): MergeResult<T> {
  const operation: Operation = "review_structure";
  const access = checkAccess(caller, { operation, scopes: [scope], crossScope: false }, deps);
  const db = access.dbs.get(scope);
  if (db === undefined) throw new Error("checked scope has no handle");
  const ctx = context(caller, scope, deps);
  const result = db.transaction(() => {
    const outcome = write(db, ctx);
    logAccess([db], { caller, operation, outcome: outcome.ok ? 200 : outcome.error.status, crossScope: false, refs: outcome.ok ? outcome.value.refs : [outcome.error.current ?? failedRef], at: ctx.now });
    return outcome;
  })();
  if (result.ok) deps.scopes.recordWrite(scope);
  return result;
}

function refuse(c: Context<AppEnv>, scope: string, error: MergeError, form: boolean): Response {
  if (form) return c.redirect(`${identityHref(scope)}&error=${error.code}`, 303);
  return c.json({ error: error.code, remedy: error.remedy, ...(error.current === undefined ? {} : { current: error.current }) }, error.status);
}

/** Every pair names entities of one scope; the batch is that scope. */
function parsePairs(raw: readonly string[]): { scope: string; requests: Omit<MergeRequest, "reason">[] } {
  if (raw.length === 0 || raw.length > MAX_BATCH) throw new ApiError(400, "validation-failed", { message: `tick 1 to ${String(MAX_BATCH)} pairs` });
  const requests = raw.map((pair) => {
    const parts = PAIR.exec(pair);
    if (parts?.[1] === undefined || parts[2] === undefined) throw new ApiError(400, "validation-failed", { message: "a pair is from>into" });
    return { from: parts[1], into: parts[2] };
  });
  const scopes = new Set(requests.flatMap((r) => [scopeOfEntityId(r.from), scopeOfEntityId(r.into)]));
  const [scope] = scopes;
  if (scopes.size !== 1 || scope === undefined || scope === null) throw new ApiError(400, "validation-failed", { message: "a batch stays in one scope" });
  return { scope, requests };
}

export function registerIdentityPages(app: App, deps: RouteDeps): void {
  app.get(IDENTITY_PAGE, (c) => {
    const caller = callerOf(c);
    const query = Query.safeParse(c.req.query());
    if (!query.success) throw new ApiError(400, "validation-failed", { message: "invalid query" });
    const { scope } = query.data;
    const access = checkAccess(caller, { operation: "list_structure", scopes: [scope], crossScope: false }, deps);
    const db = access.dbs.get(scope);
    if (db === undefined) throw new Error("checked scope has no handle");
    const data = readData(db);
    logAccess([db], { caller, operation: "list_structure", outcome: 200, crossScope: false, refs: [], at: deps.now() });
    return send(c, identityPage(viewer(caller, deps), scope, data, query.data));
  });

  app.post(MERGE_PATH, async (c) => {
    const caller = callerOf(c);
    const { fields, csrf: token, form } = await readBody(c, ["pair", "reason"]);
    requireCsrf(c, caller, token, deps);
    const { scope, requests } = parsePairs(fields.pair ?? []);
    const reason = reasonOf(fields);
    const result = decide(
      caller,
      scope,
      deps,
      (db, ctx) => {
        const merged = mergeBatch(db, requests.map((r) => ({ ...r, reason })), ctx);
        return merged.ok ? { ok: true, value: { merged: merged.value, refs: merged.value.flatMap((m) => m.refs) } } : merged;
      },
      entityRef(requests[0]?.from ?? ""),
    );
    if (!result.ok) return refuse(c, scope, result.error, form);
    if (form) return c.redirect(`${identityHref(scope)}&done=merge&n=${String(result.value.merged.length)}`, 303);
    return c.json({ merges: result.value.merged.map((m) => ({ id: m.merge, record: m.record })) }, 200);
  });

  app.post(SPLIT_PATH, async (c) => {
    const caller = callerOf(c);
    const { fields, csrf: token, form } = await readBody(c, ["from", "reason"]);
    requireCsrf(c, caller, token, deps);
    const from = one(fields, "from");
    const scope = scopeOfEntityId(from);
    if (scope === null) throw new ApiError(400, "validation-failed", { message: "invalid entity id" });
    const result = decide(caller, scope, deps, (db, ctx) => splitEntity(db, { from, reason: reasonOf(fields) }, ctx), entityRef(from));
    if (!result.ok) return refuse(c, scope, result.error, form);
    if (form) return c.redirect(`${identityHref(scope)}&done=split`, 303);
    return c.json({ id: result.value.split, record: result.value.record }, 200);
  });
}
