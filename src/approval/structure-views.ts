import { html } from "hono/html";
import { preselected, type LinkEnd, type OpenMoveRequest, type PendingChange, type PendingEntity, type PendingItem, type PendingLink, type SourceGroup, type StructureSummary } from "../structure/pending.js";
import { entityRef, linkRef, scopeOfEntityId, scopeOfLinkId } from "../graph/ids.js";
import { redactLink } from "./redaction-views.js";
import type { SealedListing } from "./sealed-listing.js";
import { sealedSection } from "./sealed-views.js";
import { crumbs, injectionNotice, layout, when, type Html, type Viewer } from "./views.js";

/*
 * "Structure changes" (docs/graph.md §12). Names, aliases, reasons and evidence come from
 * assistants and are never trusted: every interpolation is escaped by `hono/html`, and the
 * injection detector runs over them as it does for rules.
 */

export type StructureDone = "confirm" | "revert" | "reject" | "archive" | "bulk" | "apply" | "decline";

const CHANNEL: Readonly<Record<PendingChange["channel"], string>> = { mcp: "by an assistant", api: "through the service API" };
const STATUS_TEXT: Readonly<Record<PendingEntity["status"], string>> = {
  unconfirmed: "Unconfirmed",
  active: "Active",
  archived: "Archived",
};
const DONE_TEXT: Readonly<Record<StructureDone, string>> = {
  confirm: "Confirmed. The change stays as it is.",
  revert: "Reverted. The entity is back where it was before the assistant's change.",
  reject: "Rejected. The link stays in the history but never counts.",
  archive: "Archived. Assistants no longer find it, and it takes no new children or links.",
  bulk: "Confirmed the selected changes.",
  apply: "Moved. The whole subtree now sits at the new place.",
  decline: "Declined. Nothing moved, and this move will not be adopted automatically.",
};

const REASON_TEXT: Readonly<Record<string, string>> = {
  "large-subtree": "Changes the path of a large subtree",
  duplicate: "Might be a duplicate",
  "scope-question": "Decides what this scope is about",
  "parent-unconfirmed": "Its parent is not confirmed yet",
  "end-unconfirmed": "One end is not confirmed yet",
  "earlier-pending": "An earlier change still waits",
  "reverted-before": "You reverted this before",
  uncertain: "The assistant is unsure",
  contradiction: "Says two rules contradict",
  review: "Needs your review",
  mode: "This scope is set to confirm everything",
  "daily-limit": "The daily limit of automatic adoptions was reached",
  "sealed-unreadable": "Not preselected: sealed subjects could not be read",
};

/**
 * Why bulk would refuse an entity or the page holds it back (§9): its name is listed above under sealed subjects, its
 * name differs from the confirmed one, or the subjects could not be read (fail-closed, architecture.md §16.13 3c).
 */
type Hold = "listed" | "differs" | "unreadable" | null;

function holdOf(listing: SealedListing): (id: string) => Hold {
  if (!listing.readable) return () => "unreadable";
  const listed = new Set(listing.subjects.map((s) => s.id));
  return (id) => (listed.has(id) ? "listed" : listing.held.has(id) ? "differs" : null);
}

function namesWaiting(listing: SealedListing): number {
  return listing.readable ? listing.subjects.length : 0;
}

function namesLine(names: number): string {
  return names === 1 ? "1 name of a sealed subject waits for your confirmation." : `${String(names)} names of sealed subjects wait for your confirmation.`;
}

function waits(reasons: readonly string[]): Html {
  const shown = reasons.filter((r) => r !== "mode");
  if (shown.length === 0) return html``;
  return html`<p class="meta">${shown.map((r, i) => html`${i === 0 ? "" : ", "}<span class="pill-caution">${REASON_TEXT[r] ?? r}</span>`)}</p>`;
}

export function structureHref(scope: string, id?: string): string {
  return `/approval/structure?scope=${encodeURIComponent(scope)}${id === undefined ? "" : `#${encodeURIComponent(id)}`}`;
}

function path(names: readonly string[]): Html {
  return html`<span class="path">${names.map((name, i) => html`${i === 0 ? "" : html`<span class="sep" aria-hidden="true"> › </span>`}<span>${name}</span>`)}</span>`;
}

function parentOf(names: readonly string[]): readonly string[] {
  return names.slice(0, -1);
}

function what(change: PendingChange, subtreeSize: number): Html {
  switch (change.change) {
    case "create": {
      const parent = parentOf(change.pathAfter);
      return parent.length === 0 ? html`New at the top level` : html`New under ${path(parent)}`;
    }
    case "move": {
      const below = subtreeSize - 1;
      const along = below <= 0 ? "" : html`, with ${String(below)} ${below === 1 ? "entity" : "entities"} below it`;
      return html`Moved from ${path(change.pathBefore ?? [])} to ${path(change.pathAfter)}${along}`;
    }
    case "update": {
      const parts: Html[] = [];
      if (change.nameBefore !== null && change.nameBefore !== change.name) parts.push(html`Renamed from “${change.nameBefore}” to “${change.name}”`);
      if (change.aliasesAdded.length > 0) parts.push(html`Aliases added: ${change.aliasesAdded.join(", ")}`);
      if (change.aliasesRemoved.length > 0) parts.push(html`Aliases removed: ${change.aliasesRemoved.join(", ")}`);
      return parts.length === 0 ? html`Changed` : html`${parts.map((p, i) => html`${i === 0 ? "" : "; "}${p}`)}`;
    }
  }
}

function changeLine(change: PendingChange, subtreeSize: number, viewer: Viewer): Html {
  const evidence = change.evidence === null ? "" : html`<p class="meta">Evidence: <span lang="">${change.evidence}</span></p>`;
  return html`<li><p>${what(change, subtreeSize)}.</p>
<p class="meta">Version ${String(change.version)}, ${CHANNEL[change.channel]} for ${viewer.grantLabel(change.changedBy)}, ${when(change.changedAt, viewer.zone)}.</p>
<p class="meta">Reason given: <span lang="">${change.reason}</span></p>${evidence}</li>`;
}

function hidden(viewer: Viewer, fields: Readonly<Record<string, string>>): Html {
  return html`${Object.entries(fields).map(([name, value]) => html`<input type="hidden" name="${name}" value="${value}">`)}<input type="hidden" name="csrf" value="${viewer.csrf}">`;
}

function entityForms(e: PendingEntity, viewer: Viewer): Html {
  const target = `entity/${e.id}@${String(e.version)}`;
  const key = e.id;
  const creates = e.changes[0]?.change === "create";
  const revertText = creates ? "Revert: archive the new entity" : "Revert to the state before";
  const revertBlocked = creates && e.children > 0;
  return html`<div class="decide">
<form method="post" action="/v1/reviews">${hidden(viewer, { target, verdict: "confirm" })}
<label for="c-${key}">Note for the history <span class="hint">Optional</span></label><input type="text" id="c-${key}" name="reason" maxlength="1000">
<button type="submit">${e.status === "unconfirmed" ? "Confirm entity" : "Confirm change"}</button></form>
<form method="post" action="/v1/reviews">${hidden(viewer, { target, verdict: "revert" })}
<label for="r-${key}">Why undo it? <span class="hint">Required</span></label><textarea id="r-${key}" name="reason" maxlength="1000" required></textarea>
${revertBlocked ? html`<p class="meta">It has ${String(e.children)} live ${e.children === 1 ? "child" : "children"}: move or archive them first.</p>` : ""}
<button class="danger" type="submit">${revertText}</button></form>
<details><summary>Archive</summary>
<form method="post" action="/v1/entities/${encodeURIComponent(e.id)}/archive">${hidden(viewer, { version: String(e.version) })}
<p class="meta">Archiving is final. Archived entities take no new children or links.</p>
<label for="a-${key}">Why archive it? <span class="hint">Required</span></label><textarea id="a-${key}" name="reason" maxlength="1000" required></textarea>
${e.children > 0 ? html`<label class="check"><input type="checkbox" name="cascade" value="true"> Also archive everything below it (${String(e.subtreeSize - 1)})</label>` : ""}
<button class="danger" type="submit">Archive entity</button></form></details>
</div>`;
}

function candidates(e: PendingEntity): Html {
  if (e.candidates.length === 0) return html``;
  return html`<div class="signals" role="note"><p>Might already exist</p><ul>${e.candidates.map(
    (c) => html`<li>${path(c.path)} <span class="meta">(${c.type}, ${STATUS_TEXT[c.status].toLowerCase()}, match ${Math.round(c.score * 100)} %)</span></li>`,
  )}</ul></div>`;
}

/** A yes takes over what it stands on, so the person sees that before saying it (§8). */
function takenOver(count: number): Html | string {
  return count === 0 ? "" : html`<p class="alert">A yes here also accepts ${String(count)} earlier auto-adopted ${count === 1 ? "change" : "changes"} of this entity, which you can no longer take back afterwards. Look at them under Auto-adopted first.</p>`;
}

/** Says that a name may imitate, never which one: nothing of the name reaches an attribute here. */
function lettersWarning(item: PendingItem): Html | string {
  return item.kind === "entity" && item.unusualCharacters ? html`<p class="meta"><span class="pill-caution">Unusual characters: may imitate another name</span></p>` : "";
}

/** An entity with unusual letters says so itself, and they are why it is `uncertain`: the assistant is not unsure of anything. */
function reasonsOf(item: PendingItem): readonly string[] {
  return item.kind === "entity" && item.unusualCharacters ? item.waits.reasons.filter((r) => r !== "uncertain") : item.waits.reasons;
}

function entityItem(e: PendingEntity, viewer: Viewer, hold: Hold): Html {
  const texts = [e.name, ...e.aliases, ...e.changes.flatMap((c) => [c.reason, c.evidence ?? "", c.nameBefore ?? ""])];
  return html`<article class="change" id="${e.id}" aria-labelledby="h-${e.id}">
<div class="read"><span class="status status-${e.status === "unconfirmed" ? "proposed" : "confirmed"}">${STATUS_TEXT[e.status]}</span>
<h2 id="h-${e.id}">${e.name} <span class="meta">${e.type}</span></h2>
${waits(reasonsOf(e))}
${lettersWarning(e)}
${hold === "listed" ? html`<p class="meta"><a href="#sealed-${e.id}">Its name waits above, under Names of sealed subjects</a></p>` : ""}
${takenOver(e.adoptionsTaken)}
<p class="meta">Now at ${path(e.path)}${e.aliases.length === 0 ? "" : html`. Also called: ${e.aliases.join(", ")}`}</p>
${injectionNotice("text the assistant wrote", texts)}
<ol class="events">${e.changes.map((c) => changeLine(c, e.subtreeSize, viewer))}</ol>
${candidates(e)}</div>
${entityForms(e, viewer)}
${redactLink(viewer, scopeOfEntityId(e.id) ?? "", entityRef(e.id))}
</article>`;
}

const END_KIND: Readonly<Record<LinkEnd["kind"], string>> = {
  entity: "Entity",
  rule: "Rule",
  note: "Note",
  source: "Source",
  attachment: "Attachment",
  unknown: "Unknown",
};

function end(label: string, e: LinkEnd): Html {
  return html`<dt>${label}</dt><dd><span class="meta">${END_KIND[e.kind]}:</span> ${e.kind === "entity" ? path(e.text.split(" › ")) : html`<span lang="">${e.text}</span>`}</dd>`;
}

/** A waiting end as a link to where a person decides it; `own` is the rule whose page this is. */
function waitingEnd(e: LinkEnd, own: string | undefined): Html {
  const id = e.ref.replace(/^[a-z]+\//, "").replace(/@\d+$/, "");
  if (e.ref.startsWith("rule/")) return id === own ? html`<a href="#decide">this rule</a>` : html`<a href="/approval/rules/${encodeURIComponent(id)}">the rule “<span lang="">${e.text}</span>”</a>`;
  const scope = scopeOfEntityId(id);
  const name = e.text.split(" › ").at(-1) ?? e.text;
  return scope === null ? html`<span lang="">${name}</span>` : html`<a href="${structureHref(scope, id)}" lang="">${name}</a>`;
}

/**
 * The confirm form, or while an end is undecided the note that the link follows it: deciding the rule or
 * entity decides the link with it (`end-unconfirmed`, D309), so the note names every waiting end and links
 * to where it is decided. Rejecting the link stays possible.
 */
function confirmLink(l: PendingLink, form: Html, own?: string): Html {
  const waiting = [l.from, l.to].filter((e) => l.unsettledEnds.includes(e.ref));
  if (waiting.length === 0) return form;
  const [first, second] = waiting.map((e) => waitingEnd(e, own));
  return html`<p class="meta" role="note">Decide ${first}${second === undefined ? "" : html` and ${second}`} first. This link follows ${second === undefined ? "it" : "them"}.</p>`;
}

/** A link that follows a proposal has no number of its own (D416); 0 % would read as a model that doubted it. */
function confidenceOf(l: PendingLink): string {
  return l.followsProposal || l.confidence === null ? "follows the proposal" : `${String(Math.round(l.confidence * 100))} %`;
}

/**
 * Signals in a link's texts, named by whose words they are: for a link that follows a proposal reason and evidence are
 * the quote of the source, while the ends (statements, names) stay text the assistant wrote (D416).
 */
function linkNotice(l: PendingLink, ends: readonly string[]): Html {
  if (!l.followsProposal) return injectionNotice("text the assistant wrote", [l.reason, l.evidence ?? "", ...ends]);
  return html`${injectionNotice("quote from the source", [l.reason, l.evidence ?? ""])}${injectionNotice("text the assistant wrote", ends)}`;
}

function linkItem(l: PendingLink, viewer: Viewer): Html {
  const target = `link/${l.id}`;
  return html`<article class="change" id="${l.id}" aria-labelledby="h-${l.id}">
<div class="read"><span class="status status-proposed">Proposed link</span>
<h2 id="h-${l.id}">${l.type.replace(/_/g, " ")}</h2>
${waits(l.waits.reasons)}
<dl class="facts">${end("From", l.from)}${end("To", l.to)}
<dt>Confidence</dt><dd>${confidenceOf(l)}</dd>
<dt>Reason given</dt><dd lang="">${l.reason}</dd>
${l.evidence === null ? "" : html`<dt>Evidence</dt><dd lang="">${l.evidence}</dd>`}
<dt>Proposed</dt><dd>for ${viewer.grantLabel(l.createdBy)}, ${when(l.createdAt, viewer.zone)}</dd></dl>
${linkNotice(l, [l.from.text, l.to.text])}</div>
<div class="decide">
${confirmLink(l, html`<form method="post" action="/v1/reviews">${hidden(viewer, { target, verdict: "confirm" })}
<button type="submit">Confirm link</button></form>`)}
<form method="post" action="/v1/reviews">${hidden(viewer, { target, verdict: "reject" })}
<label for="j-${l.id}">Why reject it? <span class="hint">Required</span></label><textarea id="j-${l.id}" name="reason" maxlength="1000" required></textarea>
<button class="danger" type="submit">Reject link</button></form>
</div>
${redactLink(viewer, scopeOfLinkId(l.id) ?? "", linkRef(l.id))}
</article>`;
}

const LINKED_TEXT: Readonly<Record<"confirm" | "reject", string>> = {
  confirm: "Link confirmed. It now counts for this rule.",
  reject: "Link rejected. It stays in the history but never counts.",
};

/** G8 on the rule page: the rule's pending `concerns` links, each with confirm and reject. */
export function concernsSection(viewer: Viewer, ruleId: string, links: readonly PendingLink[], linked: "confirm" | "reject" | null): Html {
  const notice = linked === null ? "" : html`<div class="done" role="status"><p><strong>${LINKED_TEXT[linked]}</strong></p></div>`;
  if (links.length === 0 && linked === null) return html``;
  const next = `/approval/rules/${encodeURIComponent(ruleId)}`;
  const other = (l: PendingLink): LinkEnd => (l.from.ref === `rule/${ruleId}` ? l.to : l.from);
  return html`<section id="concerns" aria-labelledby="concerns-h"><h2 id="concerns-h">About which entities</h2>${notice}
${links.length === 0 ? html`<p class="meta">No proposed links are waiting.</p>` : html`<p class="meta">An assistant proposed these links. Confirmed, they put the rule in the structure; rejected, they never count.</p>
<ul class="list">${links.map((l) => {
    const target = `link/${l.id}`;
    const end = other(l);
    return html`<li id="${l.id}"><p>${end.kind === "entity" ? path(end.text.split(" › ")) : html`<span lang="">${end.text}</span>`}</p>
<p class="meta">Confidence ${confidenceOf(l)}, proposed for ${viewer.grantLabel(l.createdBy)}, ${when(l.createdAt, viewer.zone)}. Reason given: <span lang="">${l.reason}</span></p>
${linkNotice(l, [end.text])}
${confirmLink(l, html`<form method="post" action="/v1/reviews">${hidden(viewer, { target, verdict: "confirm", next })}<button type="submit">Confirm link</button></form>`, ruleId)}
<form method="post" action="/v1/reviews">${hidden(viewer, { target, verdict: "reject", next })}
<label for="j-${l.id}">Why reject it? <span class="hint">Required</span></label><textarea id="j-${l.id}" name="reason" maxlength="1000" required></textarea>
<button class="danger" type="submit">Reject link</button></form></li>`;
  })}</ul>`}</section>`;
}

function count(entities: number, links: number): string {
  const parts: string[] = [];
  if (entities > 0) parts.push(`${String(entities)} ${entities === 1 ? "entity" : "entities"}`);
  if (links > 0) parts.push(`${String(links)} ${links === 1 ? "link" : "links"}`);
  return parts.join(" and ");
}

function requestItem(r: OpenMoveRequest, viewer: Viewer): Html {
  const action = `/v1/move-requests/${encodeURIComponent(r.id)}/decision`;
  return html`<article class="change" id="${r.id}" aria-labelledby="h-${r.id}">
<div class="read"><span class="status status-proposed">Move request</span>
<h2 id="h-${r.id}">${r.name} <span class="meta">with ${String(r.subtreeSize)} entities</span></h2>
<p>From ${path(r.pathBefore)} to ${path(r.pathAfter)}. Nothing has moved yet.</p>
${r.stale ? html`<p class="alert">The entity has moved or was archived since this was requested. This request can only be declined.</p>` : ""}
${!r.stale && r.entityPending ? html`<p class="alert">This entity has changes waiting below. Decide them first, then apply the move.</p>` : ""}
${takenOver(r.adoptionsTaken)}
<p class="meta">Requested for ${viewer.grantLabel(r.requestedBy)}, ${when(r.requestedAt, viewer.zone)}. Reason given: <span lang="">${r.reason}</span></p>
${injectionNotice("text the assistant wrote", [r.reason, r.name])}</div>
<div class="decide">
${r.stale ? "" : html`<form method="post" action="${action}">${hidden(viewer, { verdict: "apply", subtree_size: String(r.subtreeSize) })}<button type="submit">Apply move</button></form>`}
<form method="post" action="${action}">${hidden(viewer, { verdict: "decline" })}
<label for="d-${r.id}">Why decline it? <span class="hint">Required</span></label><textarea id="d-${r.id}" name="reason" maxlength="1000" required></textarea>
<button class="danger" type="submit">Decline move</button></form>
</div></article>`;
}

function bulkLabel(item: PendingItem): Html {
  if (item.kind === "link") return html`Link ${item.type.replace(/_/g, " ")}: <span lang="">${item.from.text}</span> → <span lang="">${item.to.text}</span>`;
  return summaryLine(item);
}

function bulkRow(item: PendingItem, group: number, ticked: boolean, hold: Hold): Html {
  const target = item.kind === "entity" ? `entity/${item.id}@${String(item.version)}` : `link/${item.id}`;
  const id = `b${String(group)}-${item.id}`;
  const box = ticked
    ? html`<input type="checkbox" id="${id}" name="target" value="${target}" checked>`
    : hold === "listed" || hold === "differs"
      ? html`<input type="checkbox" id="${id}" name="target" value="${target}" disabled>`
      : html`<input type="checkbox" id="${id}" name="target" value="${target}">`;
  const shown = item.waits.reasons.length > 0 || ticked ? reasonsOf(item) : ["review"];
  const reasons = hold === null ? shown : [...shown.filter((r) => r !== "review"), ...(hold === "unreadable" ? ["sealed-unreadable"] : [])];
  const link = (href: string, text: string): Html => html`<p class="meta"><a class="pill-caution" href="${href}">${text}</a></p>`;
  const above =
    hold === "listed" ? link(`#sealed-${item.id}`, "Confirm its name above first") : hold === "differs" ? link(`#${item.id}`, "Confirm its name on its own first") : "";
  return html`<li>${box} <label class="check" for="${id}">${bulkLabel(item)}</label>${waits(reasons)}${above}${lettersWarning(item)}</li>`;
}

function sourceSection(g: SourceGroup, index: number, viewer: Viewer, ticked: ReadonlySet<string>, hold: (id: string) => Hold): Html {
  const flagged = g.items.filter((item) => !ticked.has(item.id)).length;
  const title = g.sourceId === null ? "No source named" : (g.title ?? g.sourceId);
  return html`<details class="bulk" open><summary><span lang="">${title}</span> <span class="meta">${String(g.items.length)} waiting${flagged === 0 ? "" : html`, ${String(flagged)} not preselected`}</span></summary>
<form method="post" action="/v1/reviews/bulk"><input type="hidden" name="csrf" value="${viewer.csrf}">
<ul class="list">${g.items.map((item) => bulkRow(item, index, ticked.has(item.id), item.kind === "entity" ? hold(item.id) : null))}</ul>
<button type="submit">Confirm selected</button></form></details>`;
}

export interface StructureData {
  items: readonly PendingItem[];
  groups: readonly SourceGroup[];
  requests: readonly OpenMoveRequest[];
  sealed: SealedListing;
}


export function structurePage(viewer: Viewer, scope: string, data: StructureData, done: StructureDone | null, bulkCount: number | null): Html {
  const { items, requests, groups } = data;
  const hold = holdOf(data.sealed);
  const ticked = preselected(groups, (id) => hold(id) !== null);
  const entities = items.filter((i) => i.kind === "entity").length;
  const names = namesWaiting(data.sealed);
  const nameLine = names === 0 ? "" : ` ${namesLine(names)}`;
  const intro =
    items.length === 0
      ? names === 0
        ? "Nothing is waiting for you."
        : `${namesLine(names)} Nothing else is waiting.`
      : `${count(entities, items.length - entities)} waiting, newest first. Assistants already work with these changes; confirm keeps one, revert undoes it.${nameLine}`;
  const body = html`${crumbs([{ href: "/approval", text: "Open proposals" }, { href: null, text: `Structure changes in ${scope}` }])}
${done === null ? "" : html`<div class="done" role="status"><p><strong>${done === "bulk" && bulkCount !== null ? `Confirmed ${String(bulkCount)} selected changes.` : DONE_TEXT[done]}</strong></p></div>`}
<div class="claim intro"><h1>Structure changes in ${scope}</h1><p class="meta">${intro}</p></div>
${sealedSection(viewer, data.sealed)}
${requests.length === 0 ? "" : html`<section aria-labelledby="requests-h"><h2 id="requests-h">Move requests</h2><div class="changes">${requests.map((r) => requestItem(r, viewer))}</div></section>`}
${groups.length === 0 ? "" : html`<section aria-labelledby="sources-h"><h2 id="sources-h">By source</h2><p class="meta">Everything from one source in one step, oldest first: a child needs its parent confirmed before it. Untick what you want to look at on its own; unticked items stay below.</p>${groups.map((g, i) => sourceSection(g, i, viewer, ticked, hold))}</section><h2 id="single-h">One by one</h2>`}
${items.length === 0 ? html`<p class="empty">${names === 0 ? "No" : "No other"} structure changes in ${scope}.</p>` : html`<div class="changes">${items.map((item) => (item.kind === "entity" ? entityItem(item, viewer, hold(item.id)) : linkItem(item, viewer)))}</div>`}`;
  return layout(`Structure changes in ${scope}`, viewer, body);
}

function summaryLine(item: PendingItem): Html {
  if (item.kind === "link") return html`Link ${item.type.replace(/_/g, " ")}: ${item.from.text} → ${item.to.text}`;
  const last = item.changes.at(-1)?.change ?? "create";
  const verb = last === "create" ? "New" : last === "move" ? "Moved" : "Changed";
  return html`${verb}: ${path(item.path)}`;
}

/** The overview's line on sealed subjects: how many names wait, or that they could not be read. */
function sealedOverview(scope: string, sealed: SealedListing): Html | string {
  const href = structureHref(scope, "sealed-h");
  if (!sealed.readable) return html`<p class="alert" role="alert">The subjects of sealed entries could not be read. <a href="${href}">Look at the structure changes in ${scope}</a></p>`;
  const names = namesWaiting(sealed);
  return names === 0 ? "" : html`<p class="meta"><a href="${href}">${namesLine(names)}</a></p>`;
}

/** The section on `GET /approval` for one scope: counts, the names of sealed subjects, newest five, link to the full page. */
export function structureSection(scope: string, summary: StructureSummary, sealed: SealedListing): Html {
  const total = summary.entities + summary.links;
  const names = sealedOverview(scope, sealed);
  return html`<section class="structure" aria-labelledby="structure-${scope}">
<div class="scope-head"><h3 id="structure-${scope}">Structure changes</h3><a href="${structureHref(scope)}">All structure changes in ${scope}</a></div>
${names}
${
  total === 0
    ? names === ""
      ? html`<p class="empty">No structure changes in ${scope}.</p>`
      : ""
    : html`<p class="meta">${count(summary.entities, summary.links)} waiting.</p><ul class="list">${summary.newest.map(
        (item) => html`<li><a href="${structureHref(scope, item.id)}">${summaryLine(item)}</a></li>`,
      )}</ul>`
}
</section>`;
}
