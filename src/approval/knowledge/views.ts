import { html } from "hono/html";
import { KNOWLEDGE_SECTIONS, type KnowledgePage, type KnowledgeSection, type OpenItems, type Timeline } from "../../contracts/output.js";
import type { EntityRef } from "../../contracts/kinds.js";
import type { Candidate } from "../../graph/errors.js";
import { crumbs, day, layout, when, type Html, type Viewer } from "../views.js";
import { GAP_DAYS_DEFAULT, GAP_DAYS_MAX, type GapReport } from "./gaps.js";
import {
  channelList,
  coverage,
  entityHref,
  entityLink,
  entryBody,
  entryList,
  entryRefLink,
  gapsHref,
  liveState,
  metricLabel,
  openHref,
  scopeCrumbs,
  shown,
  shownOf,
  sourceLabel,
  systemLabel,
  timelineHref,
  type PageContext,
} from "./parts.js";

const SECTION_TITLE: Readonly<Record<KnowledgeSection, string>> = {
  facts: "Facts",
  resolutions: "Decisions",
  commitments_by: "Commitments by them",
  commitments_to: "Commitments to them",
  questions: "Open questions",
  traits: "Traits",
  rules: "Rules",
  notes: "Notes",
  events: "Recent events",
};

const PLAIN = { kind: false, said: true } as const;
const MIXED = { kind: true, said: true } as const;

/** The reading column of the rule page: its width, with the right column left empty. */
function reading(body: Html): Html {
  return html`<div class="layout"><div class="read">${body}</div></div>`;
}

function scopeLinks(scope: string): Html {
  return html`<p class="meta"><a href="${openHref(scope)}">What is open</a> · <a href="${gapsHref(scope)}">Gap report</a></p>`;
}

function label(raw: string): string {
  const words = raw.replaceAll("_", " ");
  return words.charAt(0).toUpperCase() + words.slice(1);
}

// ---------------------------------------------------------------- finding an entity

function candidateItem(candidate: Candidate): Html {
  const parents = candidate.path.slice(0, -1);
  return html`<li><a href="${entityHref(`entity/${candidate.id}`)}" lang="">${shown(candidate.name)}</a>
<p class="meta">${label(candidate.type)}${parents.length === 0 ? "" : html`, in <span class="path" lang="">${parents.map(shown).join(" / ")}</span>`}</p></li>`;
}

export function findPage(viewer: Viewer, scope: string, q: string, found: readonly Candidate[]): Html {
  const answer =
    q === ""
      ? ""
      : found.length === 0
        ? html`<p class="empty">Nothing in this scope goes by that name.</p>`
        : html`<ul class="list">${found.map(candidateItem)}</ul>`;
  return layout(
    `Knowledge in ${scope}`,
    viewer,
    html`${crumbs([{ href: "/approval", text: "Open proposals" }, { href: null, text: `Knowledge in ${scope}` }])}
<div class="intro"><h1>Knowledge in ${scope}</h1>${scopeLinks(scope)}</div>
${reading(html`<form method="get" action="/approval/knowledge" role="search">
<input type="hidden" name="scope" value="${scope}">
<label for="q">Person, organisation or project</label>
<input type="text" id="q" name="q" value="${q}" maxlength="200" autocomplete="off" spellcheck="false">
<button type="submit">Find</button>
</form>
<section class="structure">${answer}</section>`)}`,
  );
}

// ---------------------------------------------------------------- knowledge page

function pageHead(page: KnowledgePage, scope: string, context: PageContext): Html {
  const name = page.path.at(-1)?.name ?? page.entity;
  const parents = page.path.slice(0, -1).map((step) => ({ href: entityHref(step.ref), text: shown(step.name) }));
  return html`${scopeCrumbs(scope, shown(name), parents)}
<div class="intro"><h1 class="path" lang="">${shown(name)}</h1>
<p class="meta"><a href="${timelineHref(page.entity)}">Timeline</a> · <a href="${openHref(scope, page.entity)}">What is open here</a></p>
${page.merged_into === null ? "" : html`<p class="meta"><span class="pill-caution">Merged</span> This entity now lives on as ${entityLink(page.merged_into, context)}.</p>`}
</div>`;
}

function identity(page: KnowledgePage): Html {
  if (page.aliases.length === 0 && page.identifiers.length === 0) return html``;
  return html`<section><h2>Known as</h2><dl class="facts">
${page.aliases.length === 0 ? "" : html`<dt>Aliases</dt><dd lang="">${page.aliases.map(shown).join(", ")}</dd>`}
${page.identifiers.map((id) => html`<dt>${label(id.kind)}${id.system === null ? "" : html` (${shown(id.system)})`}</dt><dd lang="">${shown(id.value)}</dd>`)}
</dl></section>`;
}

function summary(page: KnowledgePage): Html {
  if (page.summary === null) return html``;
  return html`<section><h2>Summary</h2><p class="meta">Written by a model. Every sentence names the entries it rests on.</p>
${page.summary.map((sentence) => html`<p lang="">${shown(sentence.text)} <span class="meta">${sentence.refs.map((ref, i) => html`${i === 0 ? "" : ", "}${entryRefLink(ref)}`)}</span></p>`)}
</section>`;
}

function section(page: KnowledgePage, name: KnowledgeSection, context: PageContext): Html {
  const { items, total, truncated } = page.sections[name];
  return html`<section><h2>${SECTION_TITLE[name]}</h2>${entryList(items, context, PLAIN)}${shownOf(items.length, total, truncated)}</section>`;
}

export function knowledgePage(context: PageContext, scope: string, page: KnowledgePage): Html {
  const filled = KNOWLEDGE_SECTIONS.filter((name) => page.sections[name].items.length > 0);
  const empty = KNOWLEDGE_SECTIONS.filter((name) => page.sections[name].items.length === 0);
  const name = page.path.at(-1)?.name ?? page.entity;
  return layout(
    shown(name),
    context.viewer,
    html`${pageHead(page, scope, context)}
${reading(html`${coverage(page)}
${identity(page)}
${summary(page)}
${filled.map((part) => section(page, part, context))}
${empty.length === 0 ? "" : html`<section><p class="meta">Nothing on record for: ${empty.map((part) => SECTION_TITLE[part]).join(", ")}.</p></section>`}
${liveState(page.live, context)}
<section><p class="meta">Derived from the entries, never a source of its own. Built ${when(page.built_at, context.viewer.zone)}.</p></section>`)}`,
  );
}

// ---------------------------------------------------------------- timeline

type TimelineEntry = Extract<Timeline["items"][number], { type: "entry" }>;

function timelineAt(item: TimelineEntry, zone: string): Html {
  if (item.precision === "instant") return when(item.at, zone);
  if (item.precision === "day") return day(item.at);
  const text = new Intl.DateTimeFormat("en-GB", { timeZone: "UTC", year: "numeric", month: "long" }).format(new Date(`${item.at}-01T00:00:00Z`));
  return html`<time datetime="${item.at}">${text}</time> <span class="meta">(month only)</span>`;
}

function timelineItem(item: Timeline["items"][number], context: PageContext): Html {
  if (item.type === "source") {
    return html`<li><p>${when(item.at, context.viewer.zone)}</p><p class="said path">${sourceLabel(item.source_kind)}${
      item.title === null ? "" : html`: <span lang="">${shown(item.title)}</span>`
    }</p><p class="meta">Version ${String(item.version)}</p></li>`;
  }
  const same = item.precision === "instant" && item.at === item.line.said_at;
  return html`<li><p>${timelineAt(item, context.viewer.zone)}</p>${entryBody(item.line, context, { kind: true, said: !same })}</li>`;
}

export interface TimelineFilter {
  from?: string | undefined;
  to?: string | undefined;
}

function periodForm(entity: EntityRef, filter: TimelineFilter): Html {
  const open = filter.from !== undefined || filter.to !== undefined;
  return html`<section><details${open ? " open" : ""}><summary>Choose a period</summary>
<form method="get" action="${timelineHref(entity)}">
<label for="from">From</label><input type="date" id="from" name="from" value="${filter.from ?? ""}">
<label for="to">To</label><input type="date" id="to" name="to" value="${filter.to ?? ""}">
<button class="quiet" type="submit">Show</button>
</form></details></section>`;
}

export function timelinePage(context: PageContext, scope: string, entity: { ref: EntityRef; name: string }, timeline: Timeline, filter: TimelineFilter): Html {
  const { ref, name } = entity;
  return layout(
    `Timeline of ${shown(name)}`,
    context.viewer,
    html`${scopeCrumbs(scope, "Timeline", [{ href: entityHref(ref), text: shown(name) }])}
<div class="intro"><h1 class="path">Timeline of <span lang="">${shown(name)}</span></h1></div>
${reading(html`${coverage(timeline)}
${periodForm(ref, filter)}
<section>${
      timeline.items.length === 0
        ? html`<p class="empty">Nothing dated in this period.</p>`
        : html`<ol class="list">${timeline.items.map((item) => timelineItem(item, context))}</ol>`
    }${timeline.truncated ? html`<p class="meta">The list ends here: there is more. Narrow the period to see it.</p>` : ""}</section>
${liveState(timeline.live, context)}`)}`,
  );
}

// ---------------------------------------------------------------- what is open

function commitment(item: OpenItems["commitments"]["items"][number], context: PageContext): Html {
  const owed = item.creditor === null ? html`` : html` to ${entityLink(item.creditor, context)}`;
  const due =
    item.due === "none"
      ? html`No due date`
      : html`Due ${day(item.due)}${item.due_basis === "derived" ? " (worked out, not stated)" : ""}`;
  return html`<li><p>${item.overdue ? html`<span class="pill-caution">Overdue</span> ` : ""}${entityLink(item.debtor, context)}${owed}. ${due}.${
    item.handed_off === null ? "" : html` Handed off to ${systemLabel(item.handed_off.system)}: <span lang="">${shown(item.handed_off.ref)}</span>.`
  }</p>${entryBody(item.line, context, PLAIN)}</li>`;
}

function question(item: OpenItems["questions"]["items"][number], context: PageContext): Html {
  const by = item.asked_by === null ? null : html`Asked by ${entityLink(item.asked_by, context)}`;
  const of = item.asked_of === null ? null : by === null ? html`Asked of ${entityLink(item.asked_of, context)}` : html` of ${entityLink(item.asked_of, context)}`;
  const asked = by === null && of === null ? "" : html`<p>${by ?? ""}${of ?? ""}.</p>`;
  return html`<li>${asked}${entryBody(item.line, context, PLAIN)}</li>`;
}

function openSection(title: string, count: number, total: number, truncated: boolean, rows: Html): Html {
  return html`<section><h2>${title} <span class="meta">${String(total)}</span></h2>${
    count === 0 ? html`<p class="empty">None.</p>` : html`<ul class="list">${rows}</ul>`
  }${shownOf(count, total, truncated)}</section>`;
}

/** Overdue first; the order within each part stays as it came. */
function overdueFirst(items: OpenItems["commitments"]["items"]): OpenItems["commitments"]["items"] {
  return [...items.filter((item) => item.overdue), ...items.filter((item) => !item.overdue)];
}

export function openPage(context: PageContext, scope: string, items: OpenItems, entity: EntityRef | undefined): Html {
  const { commitments, questions, rechecks, proposals } = items;
  const title = entity === undefined ? `What is open in ${scope}` : "What is open here";
  return layout(
    title,
    context.viewer,
    html`${scopeCrumbs(scope, "What is open")}
<div class="intro"><h1>${title}</h1>${entity === undefined ? "" : html`<p class="meta">For ${entityLink(entity, context)}. <a href="${openHref(scope)}">Show the whole scope</a></p>`}</div>
${reading(html`${coverage(items)}
${openSection("Commitments", commitments.items.length, commitments.total, commitments.truncated, html`${overdueFirst(commitments.items).map((item) => commitment(item, context))}`)}
${openSection("Questions", questions.items.length, questions.total, questions.truncated, html`${questions.items.map((item) => question(item, context))}`)}
${openSection("Due for a recheck", rechecks.items.length, rechecks.total, rechecks.truncated, html`${rechecks.items.map((line) => html`<li>${entryBody(line, context, MIXED)}</li>`)}`)}
${openSection("Waiting for a decision", proposals.items.length, proposals.total, proposals.truncated, html`${proposals.items.map(
      (item) => html`<li>${entryBody(item.line, context, MIXED)}<p class="meta">Waiting since ${when(item.since, context.viewer.zone)}.</p></li>`,
    )}`)}
${liveState(items.live, context)}`)}`,
  );
}

// ---------------------------------------------------------------- gap report

const WINDOWS = [7, GAP_DAYS_DEFAULT, GAP_DAYS_MAX] as const;

function windowLinks(report: GapReport): Html {
  return html`<p class="meta">Period: ${WINDOWS.map(
    (days, i) => html`${i === 0 ? "" : " · "}${days === report.days ? html`<strong>${String(days)} days</strong>` : html`<a href="${gapsHref(report.scope, days)}">${String(days)} days</a>`}`,
  )}</p>`;
}

function times(count: number): string {
  return count === 1 ? "Searched once" : `Searched ${String(count)} times`;
}

function askedSection(report: GapReport, viewer: Viewer): Html {
  const { items, total } = report.asked;
  return html`<section><h2>Asked, nothing found</h2>
<p class="meta">Lookups by people and agents in this scope alone that returned no entry. Only the search terms are kept, never the question. Searches made while reading a new mail are not counted.</p>
${
  items.length === 0
    ? html`<p class="empty">Every lookup in this period found something.</p>`
    : html`<ul class="list">${items.map(
        (group) => html`<li><p class="path" lang="">${group.terms.map(shown).join(" ")}</p><p class="meta">${times(group.count)}, last on ${when(group.last_at, viewer.zone)}.</p></li>`,
      )}</ul>`
}
${shownOf(items.length, total, total > items.length)}</section>`;
}

function qualitySection(report: GapReport): Html {
  const paused = [report.adoption_paused ? "Adoption without a person is paused." : null, report.proactive_paused ? "Proactive hints are paused." : null].filter((text) => text !== null);
  return html`<section><h2>Quality below target</h2>${
    report.red.length === 0
      ? html`<p class="empty">Every measure of the last run is on target.</p>`
      : html`<ul class="list">${report.red.map((metric) => html`<li>${metricLabel(metric)}<p class="meta">${metric}</p></li>`)}</ul>`
  }${paused.map((text) => html`<p class="meta"><span class="pill-caution">Paused</span> ${text}</p>`)}</section>`;
}

export function gapsPage(context: PageContext, report: GapReport): Html {
  const { scope, undated } = report;
  return layout(
    `Gaps in ${scope}`,
    context.viewer,
    html`${scopeCrumbs(scope, "Gap report")}
<div class="intro"><h1>Gaps in ${scope}</h1><p class="meta">Where knowledge is missing. This page changes nothing.</p>${windowLinks(report)}</div>
${reading(html`${askedSection(report, context.viewer)}
<section><h2>Channels not connected</h2>${
      report.not_connected.length === 0
        ? html`<p class="empty">Every channel is connected.</p>`
        : html`<p>Groundnote cannot see ${channelList(report.not_connected)} for this scope.</p>`
    }</section>
${qualitySection(report)}
<section><h2>Commitments without a due date</h2>${
      undated.items.length === 0 ? html`<p class="empty">None.</p>` : entryList(undated.items, context, PLAIN)
    }${undated.truncated ? html`<p class="meta">Only part of the open commitments was checked. See <a href="${openHref(scope)}">what is open</a>.</p>` : ""}</section>`)}`,
  );
}
