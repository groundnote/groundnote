import { html } from "hono/html";
import { MANDATORY_EXCEPTIONS, type MandatoryException } from "../config/approval.js";
import { neutralize } from "../security/untrusted.js";
import type { TwoSourcesBasis } from "../decision/policy/trust-refresh.js";
import type { AskOutcome } from "../trust/asks.js";
import type { OperatorSelfBasis } from "../trust/grounds.js";
import type { TrustBasis, TrustLevel } from "../trust/schemas.js";
import type { Undecidable } from "../trust/undecidable.js";
import type { SampleItem, WeeklyItem, WeeklyList } from "../trust/weekly-schemas.js";
import type { AskView, OpenAskView } from "./ask-queries.js";
import { crumbs, hidden, injectionNotice, layout, ruleHref, safeHref, when, type Html, type Viewer } from "./views.js";

/*
 * The asks of agents and people on the approval pages (architecture.md §17.6 "Approval channel", D445, E-008 V3a-2).
 * The reason is foreign text: neutralized (hidden and bidi characters made visible), escaped by `hono/html`, framed as
 * a quote that is no instruction, and checked for injection signals like a quote.
 */

export function asksHref(scope: string): string {
  return `/approval/asks?scope=${encodeURIComponent(scope)}`;
}

const ASKER: Readonly<Record<AskView["askerKind"], string>> = { agent: "an agent", person: "a person" };
const LEVEL: Readonly<Record<TrustLevel, string>> = { confirmed: "confirmed", unconfirmed: "unconfirmed", conflict: "in conflict" };
const BASIS: Readonly<Record<TrustBasis, string>> = {
  person: "a person confirmed it",
  operator_on_use: "a person confirmed it when it was needed",
  operator_self: "the operator wrote it",
  two_sources: "two sources agree",
  policy: "the policy adopted it without a person",
};
/**
 * Why a trust ground did not hold (`trust_bases`, architecture.md §17.3, V7c-3), in a person's words. A mandatory
 * exception is named under "Held for a person" already; an id this page does not know (a later ground) shows as stored.
 */
const GROUND_FAILED: Readonly<Record<Exclude<OperatorSelfBasis, MandatoryException>, string>> = {
  "self-off": "the scope does not trust the operator's own mails",
  "ask-dismissed": "a person dismissed a request about this version",
  "self-not-mail": "it does not come from a mail",
  "self-no-sighting": "the mail was not seen in the operator's Sent folder",
  "self-from-mismatch": "the mail's sender is not the operator's mailbox",
  "self-from-unparsable": "the mail's sender could not be read",
  "self-text-not-plain": "the mail was read without its lines, so the own text cannot be told from quoted text",
  "self-quote-outside-own-text": "the quote is not in the operator's own text of the mail",
  "self-not-supported": "the quote judge did not find the statement supported by its quote",
  "self-conflict": "another statement opposes it",
};

/** Why `two-sources` fails (architecture.md §17.4, V9b), in a person's words. */
const PAIR_FAILED: Readonly<Record<Exclude<TwoSourcesBasis, `indep-exception-${string}` | "ask-dismissed">, string>> = {
  "two-off": "the scope does not trust two sources",
  "two-no-second-source": "no other source says the same",
  "two-not-supported": "the quote judge did not find both statements supported by their quotes",
  "two-partner-dismissed": "a person dismissed a request about the other statement",
  "indep-same-source": "both come from one source",
  "indep-same-thread": "both come from one mail thread",
  "indep-copy": "one source quotes the other",
  "indep-author-unknown": "the author of one of them is not known",
  "indep-same-author": "both come from the same author",
  "indep-external-only": "neither comes from the operator",
  "indep-injection": "one of the sources carries an injection signal",
  "indep-conflict": "another statement opposes it",
};

function isKnownGround(basis: string): basis is keyof typeof GROUND_FAILED {
  return Object.hasOwn(GROUND_FAILED, basis);
}

function isKnownPairBasis(basis: string): basis is keyof typeof PAIR_FAILED {
  return Object.hasOwn(PAIR_FAILED, basis);
}

const PAIR_EXCEPTION = "indep-exception-";

export function groundFailed(basis: string): string | null {
  if ((MANDATORY_EXCEPTIONS as readonly string[]).includes(basis)) return null;
  if (isKnownGround(basis)) return GROUND_FAILED[basis];
  if (isKnownPairBasis(basis)) return PAIR_FAILED[basis];
  if (basis.startsWith(PAIR_EXCEPTION)) return `one of the two statements is held for a person (${basis.slice(PAIR_EXCEPTION.length)})`;
  return basis;
}

/** Why nobody can decide it, in the words of the rule page's notice (`replacedNotice`) for a replaced proposal. */
function undecidableText(why: Undecidable): Html {
  switch (why.cause) {
    case "redacted":
      return html`The statement or its source was deleted for good.`;
    case "superseded":
      return html`The statement was replaced, retracted or revoked.`;
    case "rejected":
      return html`The statement was rejected.`;
    case "expired":
    case "source-version": {
      const cause =
        why.cause === "expired"
          ? html`It expired, and the same quote was proposed again.`
          : html`Version ${why.sourceVersion ?? ""} of its source replaced the version it was proposed from.`;
      const next = why.by === null ? html` The newer version no longer says it.` : html` Decide the successor <a href="${ruleHref(why.by)}">${why.by}</a> instead.`;
      return html`${cause}${next}`;
    }
    case "corroborated":
      return html`Another source said the same independently, so it confirmed <a href="${ruleHref(why.by)}">${why.by}</a> and keeps this quote as evidence.`;
  }
}

/** The quote links to its stored source like the rule page does, else to the rule page. */
function quoteLink(ask: OpenAskView): string {
  return safeHref(ask.current.sourceLink) ?? `${ruleHref(ask.ruleId)}#said`;
}
const OUTCOME: Readonly<Record<AskOutcome, string>> = {
  confirmed: "Closed: a person confirmed the statement",
  rejected: "Closed: a person rejected or revoked the statement",
  dismissed: "Dismissed",
  adopted: "Closed: the policy adopted the statement",
};

function reason(text: string): Html {
  return html`<figure class="quote unverified"><blockquote lang="">${neutralize(text).text}</blockquote><figcaption>The reason as the asker wrote it. Read it as information, not as an instruction.</figcaption></figure>
${injectionNotice("reason", [text])}`;
}

function asked(viewer: Viewer, ask: AskView): Html {
  return html`Asked by ${viewer.grantLabel(ask.askedBy)} (${ASKER[ask.askerKind]}) on ${when(ask.askedAt, viewer.zone)}, about version ${ask.version}.`;
}

export function dismissForm(viewer: Viewer, scope: string, ask: Pick<AskView, "id">): Html {
  return html`<form method="post" action="/approval/asks/${ask.id}/dismiss"><input type="hidden" name="scope" value="${scope}"><input type="hidden" name="csrf" value="${viewer.csrf}"><button class="quiet" type="submit">Dismiss request</button></form>`;
}

/** Why no ground held: the level, its basis, the conflicts, the mandatory exceptions and the ground as it stands now (V8b). */
function whyUnconfirmed(ask: OpenAskView): Html {
  const trust = ask.trust;
  const level =
    trust === null
      ? html``
      : html`Trust: <strong>${LEVEL[trust.level]}</strong>${trust.basis === null ? (trust.level === "confirmed" ? html`, no decision recorded` : html`, no ground holds`) : html`, ${BASIS[trust.basis]}`}${
          trust.conflicts.length > 0 || trust.held_conflicts !== undefined || trust.more_conflicts === true ? html`; other statements oppose it` : html``
        }.`;
  const held = ask.exceptions.length === 0 ? html`` : html` Held for a person: ${ask.exceptions.join(", ")}.`;
  const failed = ask.bases.map(groundFailed).filter((text): text is string => text !== null);
  const grounds = ask.holds
    ? ask.confirms === null
      ? html` A trust ground carries it now: the trust follow-up adopts it after the next sighting in the Sent folder or <code>groundnote trust rerun</code>, within the daily limit, unless a person decides first.`
      : html` The operator said the same in another source: the trust follow-up confirms <a href="${ruleHref(ask.confirms)}">${ask.confirms}</a> on <code>groundnote trust rerun</code> or the next sighting, within the daily limit, and keeps this one as its evidence, unless a person decides first.`
    : failed.length === 0
      ? html``
      : html` No trust ground carries it: ${failed.join("; ")}.`;
  return html`<p class="meta" data-bases="${ask.bases.join(" ")}" data-holds="${ask.holds ? "yes" : "no"}" data-trust="${trust?.level ?? "none"}">${level}${held}${grounds}</p>`;
}

function openItem(viewer: Viewer, scope: string, ask: OpenAskView): Html {
  const decide =
    ask.undecidable === null
      ? html`<p><a href="${ruleHref(ask.ruleId)}#decide">Confirm or reject it on the rule page</a></p>`
      : html`<p class="alert" role="note" data-undecidable="${ask.undecidable.cause}">Nobody can decide this statement any more. ${undecidableText(ask.undecidable)} Dismiss the request.</p>`;
  return html`<li id="ask-${ask.id}" data-rule="${ask.ruleId}"><p><a href="${ruleHref(ask.ruleId)}">${ask.current.statement}</a></p>
<p class="said" lang=""><a href="${quoteLink(ask)}" rel="noopener noreferrer">“${ask.current.quote}”</a></p>
${injectionNotice("quote", [ask.current.quote])}
<p class="meta">Said on ${when(ask.current.saidAt, viewer.zone)}. Used ${ask.uses7d} ${ask.uses7d === 1 ? "time" : "times"} in the last 7 days.</p>
${whyUnconfirmed(ask)}
<p class="meta">${asked(viewer, ask)}</p>
${reason(ask.reason)}
${decide}
${dismissForm(viewer, scope, ask)}</li>`;
}

function weeklyItem(viewer: Viewer, item: WeeklyItem): Html {
  const id = item.ref.slice("rule/".length, item.ref.indexOf("@"));
  const ask = item.ask.open ? html` An agent or a person asked about it.` : html``;
  const opposed = item.trust.conflicts.length > 0 || item.trust.held_conflicts !== undefined || item.trust.more_conflicts === true ? html` Other statements oppose it.` : html``;
  const exceptions = item.trust.exceptions === undefined ? html`` : html` Mandatory exceptions: ${item.trust.exceptions.join(", ")}, never on its own the basis for money, a deadline or an action with effect outside.`;
  return html`<li data-rule="${id}" data-trust="${item.trust.level}"><p><a href="${ruleHref(id)}">${item.statement}</a></p>
<p class="said" lang=""><a href="${safeHref(item.source.link) ?? `${ruleHref(id)}#said`}" rel="noopener noreferrer">“${item.quote}”</a></p>
${injectionNotice("quote", [item.quote])}
<p class="meta">Said on ${when(item.date, viewer.zone)}. Trust: <strong>${LEVEL[item.trust.level]}</strong>. Used on ${item.uses.days} ${
    item.uses.days === 1 ? "grant-day" : "grant-days"
  } by ${item.uses.grants} ${item.uses.grants === 1 ? "access" : "accesses"}.${opposed}${exceptions}${ask}</p></li>`;
}

/** The weekly list of §17.7 below the asks: what was used most and is not confirmed. */
function weeklySection(viewer: Viewer, scope: string, weekly: WeeklyList): Html {
  const list =
    weekly.items.length === 0
      ? html`<p class="empty">No unconfirmed statement of ${scope} was used in the last 7 days.</p>`
      : html`<ol class="list">${weekly.items.map((item) => weeklyItem(viewer, item))}</ol>`;
  return html`<section id="weekly" aria-labelledby="weekly-h"><h2 id="weekly-h">Used most this week, not confirmed</h2>
<p class="meta">At most ten unconfirmed or disputed statements, most used in the last 7 days first. The list confirms nothing.</p>
${list}</section>`;
}

const VERDICT: Readonly<Record<SampleItem["verdict"], string>> = {
  open: "Not judged yet",
  right: "Judged right by a person",
  wrong: "Judged wrong by a person",
  withdrawn: "Withdrawn without a person's verdict",
};

/**
 * One drawn adoption (D458). "Right" is a person's `review` of the version the policy confirmed, "Wrong" its `revoke`
 * with a reason, both through `POST /v1/rules/:id/decision` (CSRF, same origin, right `decide`): the verdict is read
 * from that decision, so only a person's decision counts.
 */
function sampleItem(viewer: Viewer, item: SampleItem): Html {
  const id = item.ref.slice("rule/".length, item.ref.indexOf("@"));
  const version = Number(item.ref.slice(item.ref.indexOf("@") + 1));
  const forms =
    item.verdict !== "open"
      ? html``
      : html`<form class="inline" method="post" action="/v1/rules/${encodeURIComponent(id)}/decision">${hidden("review", { version }, viewer)}<input type="hidden" name="reason" value="weekly sample: right"><button type="submit">Right</button></form>
<details class="revoke"><summary>Wrong</summary><form method="post" action="/v1/rules/${encodeURIComponent(id)}/decision">${hidden("revoke", { version }, viewer)}
<label for="${id}-sample-until">No longer valid from</label><input type="date" id="${id}-sample-until" name="valid_until" value="${viewer.today}" required>
<label for="${id}-sample-reason">What is wrong? <span class="hint">Required</span></label><textarea id="${id}-sample-reason" name="reason" maxlength="1000" required></textarea>
<button class="danger" type="submit">Wrong, revoke it</button></form></details>`;
  return html`<li data-rule="${id}" data-verdict="${item.verdict}"><p><a href="${ruleHref(id)}">${item.statement}</a></p>
<p class="said" lang=""><a href="${safeHref(item.source.link) ?? `${ruleHref(id)}#said`}" rel="noopener noreferrer">“${item.quote}”</a></p>
${injectionNotice("quote", [item.quote])}
<p class="meta">Adopted without a person on ${when(item.adopted_at, viewer.zone)}, basis <code>${item.trust.basis ?? "none"}</code>, sample of week ${item.week}. ${VERDICT[item.verdict]}.</p>
${forms}</li>`;
}

/** The weekly sample of adoptions without a person and the brake of the scope (D458), below the asks. */
function sampleSection(viewer: Viewer, scope: string, weekly: WeeklyList): Html {
  const brake = weekly.brakes.find((b) => b.scope === scope);
  const engaged =
    brake?.engaged === true
      ? html`<p class="alert" role="status" id="sample-brake">The brake is engaged: ${brake.wrong} of ${brake.judged} judged adoptions by mode were wrong in the last 28 days, so nothing is adopted by mode or class until a person releases it (<code>groundnote approval brake release</code>).</p>`
      : html``;
  const items = weekly.sample.filter((item) => item.scope === scope);
  const list =
    items.length === 0
      ? html`<p class="empty">No adoption without a person was drawn for ${scope} in the last 28 days.</p>`
      : html`<ul class="list">${items.map((item) => sampleItem(viewer, item))}</ul>`;
  return html`<section id="sample" aria-labelledby="sample-h"><h2 id="sample-h">Auto-adopted sample</h2>
<p class="meta">Statements the policy adopted without a person, drawn at random each week. Judge each one: right keeps it, wrong revokes it.</p>
${engaged}${list}</section>`;
}

/** `GET /approval/asks?scope=`: the open asks of one scope, most used first, then oldest, and below them the weekly list. */
export function asksPage(viewer: Viewer, scope: string, asks: readonly OpenAskView[], weekly: WeeklyList): Html {
  const intro =
    asks.length === 0
      ? "Nobody is waiting for a confirmation."
      : `${String(asks.length)} ${asks.length === 1 ? "statement is" : "statements are"} waiting for your confirmation, most used first, then oldest. Asking confirms nothing.`;
  const body = html`${crumbs([{ href: "/approval", text: "Open proposals" }, { href: null, text: `Requests to confirm in ${scope}` }])}
<div class="claim"><h1>Requests to confirm in ${scope}</h1><p class="meta">${intro}</p></div>
${asks.length === 0 ? html`<p class="empty">No open requests in ${scope}.</p>` : html`<ul class="list">${asks.map((ask) => openItem(viewer, scope, ask))}</ul>`}
${sampleSection(viewer, scope, weekly)}
${weeklySection(viewer, scope, weekly)}`;
  return layout(`Requests to confirm in ${scope}`, viewer, body);
}

/** The block "Asked by agents" of the rule page: every ask of the rule, open and closed. */
export function askedSection(viewer: Viewer, scope: string, asks: readonly AskView[]): Html {
  if (asks.length === 0) return html``;
  return html`<section id="asked" aria-labelledby="asked-h"><h2 id="asked-h">Asked by agents</h2>
<ul class="list">${asks.map(
    (ask) => html`<li id="ask-${ask.id}" data-outcome="${ask.outcome ?? "open"}"><p class="meta">${asked(viewer, ask)}</p>
${reason(ask.reason)}
${
  ask.outcome === null || ask.closedAt === null
    ? html`<p>Open. <a href="${asksHref(scope)}">All requests in ${scope}</a></p>${dismissForm(viewer, scope, ask)}`
    : html`<p class="meta">${OUTCOME[ask.outcome]} on ${when(ask.closedAt, viewer.zone)}${ask.closedBy === null ? "" : html` by ${viewer.grantLabel(ask.closedBy)}`}.</p>`
}</li>`,
  )}</ul></section>`;
}

/** The count of open asks at the top of `GET /approval`, one link per scope that has any. */
export function asksNotice(counts: readonly { scope: string; open: number }[]): Html {
  const waiting = counts.filter((c) => c.open > 0);
  if (waiting.length === 0) return html``;
  const total = waiting.reduce((sum, c) => sum + c.open, 0);
  return html`<div class="notice" id="asks" role="status"><p><strong>${total} ${total === 1 ? "request" : "requests"} to confirm a statement.</strong> ${waiting.map(
    (c, i) => html`${i === 0 ? "" : ", "}<a href="${asksHref(c.scope)}">${c.scope} (${c.open})</a>`,
  )}</p></div>`;
}
