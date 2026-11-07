import { html } from "hono/html";
import type { LiveHint } from "../../contracts/connector.js";
import type { EntityRef } from "../../contracts/kinds.js";
import type { Channel, Coverage, EntryLine, LiveEntry, SourceKind } from "../../contracts/output.js";
import type { KindRenderers, QualityMetric } from "../../contracts/ports.js";
import { neutralize } from "../../security/untrusted.js";
import { crumbs, knowledgeHome, ruleHref, when, type Html, type Viewer } from "../views.js";

/*
 * What the knowledge pages share. Statements, names and titles come from mails and meetings: each
 * passes `shown` and the escaping of `hono/html`, and is marked `lang=""` because its language is not
 * the page's. Nothing here decides; these pages only link to where deciding happens.
 */

export interface PageContext {
  viewer: Viewer;
  renderers: KindRenderers;
  /** The current name of an entity; null when it is gone. */
  nameOf(ref: EntityRef): string | null;
}

export function shown(text: string): string {
  return neutralize(text).text;
}

const SOURCE_LABEL: Readonly<Record<SourceKind, string>> = {
  jamie: "Meeting",
  mail: "Mail",
  chat: "Chat",
  manual: "Entered by hand",
  notion: "Notion",
  clickup: "ClickUp",
};

/** The opening of the sentence that says where an entry was said. */
const SOURCE_FROM: Readonly<Record<SourceKind, string>> = {
  jamie: "From a meeting",
  mail: "From a mail",
  chat: "From a chat",
  manual: "Entered by hand",
  notion: "From Notion",
  clickup: "From ClickUp",
};

const CHANNEL_LABEL: Readonly<Record<Channel, string>> = {
  jamie: "Jamie",
  outlook: "Outlook",
  teams: "Teams",
  gmail: "Gmail",
  proton: "Proton",
  notion: "Notion",
  clickup: "ClickUp",
};

const METRIC_LABEL: Readonly<Record<QualityMetric, string>> = {
  capture_recall_commitments: "Commitments captured from sources",
  capture_recall_other: "Other entries captured from sources",
  capture_precision: "Captured entries that hold up",
  quote_rejection_rate: "Quotes refused by the check",
  hit_at_5_conversation: "Right answer among the first five",
  false_alarms_proactive: "False alarms in proactive hints",
  superseded_in_top_5: "Outdated entries among the first five",
  resolution_deterministic: "People and organisations matched by identifier",
  resolution_proposed_precision: "Proposed matches that hold up",
  person_duplicates: "Duplicate people",
  statements_with_ref: "Statements with a ref",
  summary_sentences_with_ref: "Summary sentences with a ref",
  auto_adoption_retract_rate: "Automatic adoptions taken back",
};

export function sourceLabel(kind: SourceKind): string {
  return SOURCE_LABEL[kind];
}

export function channelList(channels: readonly Channel[]): string {
  return channels.map((channel) => CHANNEL_LABEL[channel]).join(", ");
}

export function metricLabel(metric: QualityMetric): string {
  return METRIC_LABEL[metric];
}

/** A foreign system's name as the page shows it: a channel by its name, anything else as given. */
export function systemLabel(system: string): string {
  return Object.hasOwn(CHANNEL_LABEL, system) ? CHANNEL_LABEL[system as Channel] : shown(system);
}

export function openHref(scope: string, entity?: EntityRef): string {
  const filter = entity === undefined ? "" : `&entity=${encodeURIComponent(entity.slice("entity/".length))}`;
  return `/approval/knowledge/open?scope=${encodeURIComponent(scope)}${filter}`;
}

export function gapsHref(scope: string, days?: number): string {
  return `/approval/knowledge/gaps?scope=${encodeURIComponent(scope)}${days === undefined ? "" : `&days=${String(days)}`}`;
}

export function entityHref(ref: EntityRef): string {
  return `/approval/knowledge/entities/${encodeURIComponent(ref.slice("entity/".length))}`;
}

export function timelineHref(ref: EntityRef): string {
  return `${entityHref(ref)}/timeline`;
}

export function scopeCrumbs(scope: string, here: string, between: readonly { href: string; text: string }[] = []): Html {
  return crumbs([
    { href: "/approval", text: "Open proposals" },
    { href: knowledgeHome(scope), text: `Knowledge in ${scope}` },
    ...between,
    { href: null, text: here },
  ]);
}

/** A versioned ref, shown as it is, leading to the entry it names. */
export function entryRefLink(ref: string): Html {
  const id = /^rule\/(.+)@\d+$/.exec(ref)?.[1];
  return id === undefined ? html`${ref}` : html`<a href="${ruleHref(id)}">${ref}</a>`;
}

export function entityLink(ref: EntityRef, context: PageContext): Html {
  const name = context.nameOf(ref);
  if (name === null) return html`an entity no longer on record`;
  return html`<a href="${entityHref(ref)}" lang="">${shown(name)}</a>`;
}

/** Only an entry a person confirmed or one still waiting gets a pill; an adopted one reads as text. */
function origin(line: EntryLine): Html {
  if (line.origin === "person-confirmed") return html`<span class="status status-confirmed">Confirmed by a person</span> `;
  if (line.origin === "proposed") return html`<span class="status status-proposed">Proposed</span> `;
  return html`Adopted automatically. `;
}

export interface EntryOptions {
  /** The kind in front, where a list mixes kinds. */
  kind: boolean;
  /** False where the date already heads the item and is the same. */
  said: boolean;
}

function capitalized(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** Every statement with date, source, origin and ref: no page shows one without them (docs/memory.md §9). */
export function entryBody(line: EntryLine, context: PageContext, options: EntryOptions): Html {
  const kind = options.kind ? html`${capitalized(context.renderers[line.kind].label())}. ` : "";
  const said = options.said ? html` on ${when(line.said_at, context.viewer.zone)}` : "";
  const sources = line.corroborated_by > 0 ? html` ${String(line.corroborated_by + 1)} sources.` : "";
  const via = line.via === null ? "" : html` Via <span class="path" lang="">${line.via.map(shown).join(" / ")}</span>.`;
  return html`<p class="said path" lang="">${shown(line.statement)}</p>
<p class="meta">${origin(line)}${kind}${SOURCE_FROM[line.source_kind]}${said}.${sources}${via} ${entryRefLink(line.ref)}${
    line.recheck ? html` <span class="pill-caution">Due for a recheck</span>` : ""
  }</p>`;
}

export function entryList(lines: readonly EntryLine[], context: PageContext, options: EntryOptions): Html {
  return html`<ul class="list">${lines.map((line) => html`<li>${entryBody(line, context, options)}</li>`)}</ul>`;
}

/** „A page of a section“: what the numbers leave out is said, never implied. */
export function shownOf(count: number, total: number, truncated: boolean): Html {
  if (!truncated) return html``;
  return count < total ? html`<p class="meta">Showing ${String(count)} of ${String(total)}.</p>` : html`<p class="meta">There may be more.</p>`;
}

/** Only http(s) links are rendered as links, as on the approval pages. */
function safeHref(link: string | null): string | null {
  if (link === null || !URL.canParse(link)) return null;
  const url = new URL(link);
  return url.protocol === "https:" || url.protocol === "http:" ? url.href : null;
}

function hintLink(hint: LiveHint, system: string): Html {
  const href = safeHref(hint.url);
  const name = systemLabel(system);
  return href === null ? html`${name}` : html`<a href="${href}" rel="noopener noreferrer">${name}</a>`;
}

const COVERAGE_TEXT: Readonly<Record<Exclude<Coverage, "covered">, { pill: string; text: string }>> = {
  partial: { pill: "Partly on record", text: "Groundnote knows some of this. More may exist elsewhere." },
  none: { pill: "Nothing on record", text: "Groundnote holds nothing on this. That does not mean nothing exists." },
};

/** What the page can vouch for and what it cannot see, above the entries. */
export function coverage(answer: { coverage: Coverage; not_connected: readonly Channel[] }): Html {
  const said = answer.coverage === "covered" ? null : COVERAGE_TEXT[answer.coverage];
  const lines = [
    said === null ? null : html`<p class="meta"><span class="pill-caution">${said.pill}</span> ${said.text}</p>`,
    answer.not_connected.length === 0 ? null : html`<p class="meta">Groundnote cannot see ${channelList(answer.not_connected)} here.</p>`,
  ].filter((line) => line !== null);
  return lines.length === 0 ? html`` : html`<section>${lines}</section>`;
}

/** Where the state of a foreign system is to be fetched; after the entries, it is a pointer, not knowledge. */
export function liveState(live: readonly LiveEntry[], context: PageContext): Html {
  if (live.length === 0) return html``;
  return html`<section><h2>Live state in other systems</h2><ul class="list">${live.map(
    (entry) => html`<li><p>${hintLink(entry.hint, entry.system)} for ${entityLink(entry.entity, context)}</p><p class="meta" lang="">${shown(entry.note)}</p></li>`,
  )}</ul></section>`;
}
