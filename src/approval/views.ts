import type { MandatoryException } from "../config/approval.js";
import { NO_SUPERSEDES } from "../domain/schemas.js";
import { html } from "hono/html";
import { quoteSpan } from "../domain/quote-check.js";
import { formatOffset } from "../domain/time.js";
import { detectInjectionSignals, type SignalId } from "../security/injection-signals.js";
import { neutralize } from "../security/untrusted.js";
import { EXCERPT_LIMIT, type DecisionView, type OpenProposal, type RejectedView, type RulePage, type SourceView, type VersionView } from "./queries.js";

/*
 * Server-rendered approval pages. Every interpolation goes through `hono/html`, which escapes it;
 * statements, quotes, excerpts and titles come from mails and meetings and are never trusted.
 */

export type Html = ReturnType<typeof html>;

export interface Viewer {
  identity: string;
  csrf: string;
  /** Dev-token mode has a session to end; behind Cloudflare Access there is none. */
  canSignOut: boolean;
  /** The grant holds `redact` on this scope: only then a page links to „Endgültig löschen“. */
  canRedact(scope: string): boolean;
  zone: string;
  /** Today in `zone`, to phrase validity as past or future. */
  today: string;
  /** A readable name for a grant id: the person's e-mail or the service's name, never a token hash. */
  grantLabel(id: string): string;
}

export type Done = Exclude<DecisionView["kind"], "retract">;

/** The exception group the rule page was opened from (D394), and the rule decided just before with "Confirm, next" or "Reject, next". */
export interface RuleGroup {
  exception: MandatoryException;
  decided: { id: string; kind: "confirm" | "reject" } | null;
}

const STATUS_LABEL: Readonly<Record<VersionView["status"], string>> = {
  proposed: "Waiting for a decision",
  confirmed: "Confirmed",
  superseded: "No longer in force",
  rejected: "Rejected",
};

const DECISION_LABEL: Readonly<Record<DecisionView["kind"], string>> = {
  confirm: "Confirmed",
  reject: "Rejected",
  revoke: "Revoked",
  review: "Checked, still valid",
  retract: "Retracted",
};

/** Only http(s) links are rendered as links; anything else stays text. */
export function safeHref(link: string | null): string | null {
  if (link === null) return null;
  try {
    const url = new URL(link);
    return url.protocol === "https:" || url.protocol === "http:" ? url.href : null;
  } catch (error) {
    if (error instanceof TypeError) return null;
    throw error;
  }
}

function outLink(link: string | null, text: string): Html {
  const href = safeHref(link);
  return href === null ? html`${text}` : html`<a href="${href}" rel="noopener noreferrer">${text}</a>`;
}

export function when(instant: string, zone: string): Html {
  const text = new Intl.DateTimeFormat("en-GB", { timeZone: zone, dateStyle: "medium", timeStyle: "short" }).format(new Date(instant));
  return html`<time datetime="${instant}">${text}</time>`;
}

export function day(value: string): Html {
  const text = new Intl.DateTimeFormat("en-GB", { timeZone: "UTC", dateStyle: "medium" }).format(new Date(`${value}T00:00:00Z`));
  return html`<time datetime="${value}">${text}</time>`;
}

function status(value: VersionView["status"]): Html {
  return html`<span class="status status-${value}">${STATUS_LABEL[value]}</span>`;
}

export function ruleHref(id: string): string {
  return `/approval/rules/${encodeURIComponent(id)}`;
}

export const IDENTITY_PAGE = "/approval/identity";

/** People and names of a scope: duplicates to merge, merges to undo (package identity). */
export function identityHref(scope: string): string {
  return `${IDENTITY_PAGE}?scope=${encodeURIComponent(scope)}`;
}

/** What the scope knows per entity, open items and the gap report (package view). */
export function knowledgeHome(scope: string): string {
  return `/approval/knowledge?scope=${encodeURIComponent(scope)}`;
}

/** `head`: what a page adds to the head, e.g. the refresh of a page that shows a running job (D498). */
export function layout(title: string, viewer: Viewer | null, body: Html, head: Html | "" = ""): Html {
  const who =
    viewer === null
      ? ""
      : html`<div class="who"><span>${viewer.identity}</span>${
          viewer.canSignOut
            ? html`<form method="post" action="/approval/logout"><input type="hidden" name="csrf" value="${viewer.csrf}"><button class="quiet" type="submit">Sign out</button></form>`
            : ""
        }</div>`;
  return html`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="same-origin">
<title>${title} · Groundnote</title>
<link rel="stylesheet" href="/approval/style.css">
${head}</head>
<body>
<header class="bar"><div class="bar-inner"><a class="brand" href="/approval">Groundnote approval</a>${who}</div></header>
<main id="main">${body}</main>
</body>
</html>`;
}

/** The page "Expired" of a scope (D393). */
export function expiredHref(scope: string): string {
  return `/approval/expired?scope=${encodeURIComponent(scope)}`;
}

export function crumbs(items: readonly { href: string | null; text: string }[]): Html {
  return html`<nav class="crumbs" aria-label="You are here"><ol>${items.map((item) =>
    item.href === null ? html`<li aria-current="page">${item.text}</li>` : html`<li><a href="${item.href}">${item.text}</a></li>`,
  )}</ol></nav>`;
}

// ---------------------------------------------------------------- list of open proposals

export interface ScopeProposals {
  scope: string;
  proposals: OpenProposal[];
  locked: boolean;
  /** The "Structure changes" section of the scope; empty when it is locked. */
  structure: Html;
  /** Mode, exception and auto-adopted counts of the scope; empty when it is locked. */
  policy: Html;
}

const SOURCE_NAME: Readonly<Record<string, string>> = { jamie: "a meeting", mail: "a mail", chat: "a chat" };

function channelOfReason(reason: string): string | undefined {
  return /^proposed via ([a-z]+)$/.exec(reason)?.[1];
}

/**
 * A manual proposal has no stored source: its quote is the proposer's own text and was checked
 * against nothing. Say so, and who filed it, wherever it appears.
 */
function manualWarning(proposedBy: { reason: string; grant: string }, speaker: string | null, viewer: Viewer): Html {
  const channel = channelOfReason(proposedBy.reason);
  const who = viewer.grantLabel(proposedBy.grant);
  const filed =
    channel === "mcp"
      ? html`Dictated to an assistant by ${who}. The quote was <strong>not</strong> checked against any source.`
      : html`Entered ${CHANNEL_TEXT[channel ?? ""] ?? "through an unknown channel"} by ${who}. The quote was <strong>not</strong> checked against a source.`;
  const named = speaker === null ? "" : html` Proposer names speaker: ${speaker} (unverified).`;
  return html`<p class="alert unchecked" role="note">${filed}${named}</p>`;
}

/** `asks`: the count of open requests to confirm a statement (§17.6, V3a-2), shown above the proposals. */
export function proposalsPage(viewer: Viewer, scopes: readonly ScopeProposals[], asks: Html = html``): Html {
  const total = scopes.reduce((sum, s) => sum + s.proposals.length, 0);
  const intro = total === 0 ? "Nothing is waiting for you." : `${String(total)} ${total === 1 ? "proposal is" : "proposals are"} waiting for you, by value: commitments with a due date first, then contradictions; oldest first within each kind.`;
  const body = html`<div class="claim intro"><h1>Open proposals</h1><p class="meta">${intro}</p></div>
${asks}
${scopes.map(
  (s) => html`<section class="scope" aria-labelledby="scope-${s.scope}">
<div class="scope-head"><h2 id="scope-${s.scope}">${s.scope}</h2><nav class="scope-links" aria-label="More in ${s.scope}"><a href="${knowledgeHome(s.scope)}">Knowledge in ${s.scope}</a><a href="${identityHref(s.scope)}">People and names in ${s.scope}</a><a href="/approval/rejected?scope=${encodeURIComponent(s.scope)}">Rejected proposals in ${s.scope}</a><a href="${expiredHref(s.scope)}">Expired proposals in ${s.scope}</a></nav></div>
${s.policy}
${
  s.locked
    ? html`<p class="alert" role="note">Scope ${s.scope} is locked: its data is missing or older than expected, so nothing in it can be shown or decided until it is restored.</p>`
    : s.proposals.length === 0
    ? html`<p class="empty">No open proposals in ${s.scope}.</p>`
    : html`<ul class="list">${s.proposals.map(
        (p) => html`<li><a href="${ruleHref(p.id)}">${p.statement}</a>
${p.sourceKind === "manual" ? manualWarning(p.proposedBy, p.speaker, viewer) : ""}
<p class="meta">${p.sourceKind === "manual" ? html`Dated ${when(p.saidAt, viewer.zone)}.` : html`From ${SOURCE_NAME[p.sourceKind] ?? p.sourceKind} on ${when(p.saidAt, viewer.zone)}.`}${
          p.supersedes === null ? "" : html` <span class="pill-caution">Replaces ${p.supersedes}</span>`
        }</p></li>`,
      )}</ul>`
}
${s.structure}
</section>`,
)}`;
  return layout("Open proposals", viewer, body);
}

// ---------------------------------------------------------------- one rule

/** A link the proposer supplied: shown with its host, never as the source. */
function unverifiedLink(link: string | null): Html {
  const href = safeHref(link);
  if (href === null) return html``;
  return html` Unverified link: <a href="${href}" rel="noopener noreferrer">${new URL(href).host}</a>`;
}

/**
 * Jamie and mail link to the source as the feeder stored it; the link in the proposal is the
 * proposer's claim and is not offered as the source.
 */
function sourceCaption(version: VersionView, source: SourceView): Html {
  const title = source.title ?? "untitled";
  if (source.kind === "jamie") {
    const at = version.timestampS === null ? "" : html` The quote is at ${formatOffset(version.timestampS)}.`;
    const open = source.link === null ? "" : html` ${outLink(source.link, "Open the recording")}.`;
    return html`From the meeting “${title}”.${open}${at}`;
  }
  if (source.kind === "chat") {
    const open = source.link === null ? "" : html` ${outLink(source.link, "Open the chat")}.`;
    return html`From the chat “${title}”.${open}`;
  }
  if (source.kind === "notion") {
    const open = source.link === null ? "" : html` ${outLink(source.link, "Open the page")}.`;
    return html`From the Notion page “${title}”.${open}`;
  }
  if (source.kind === "mail") {
    const from = source.sender === null ? "" : html` from ${source.sender}`;
    return html`From the mail “${title}”${from}. ${outLink(source.link, "Open the mail")}`;
  }
  return html`There is no stored source.${unverifiedLink(version.sourceLink)}`;
}

/**
 * A text cut only at whitespace and punctuation, each piece with the whitespace after it; the pieces make up the
 * text. The check reads each piece alone and joins them with a space, so a cut inside a word that carries a soft
 * hyphen, a zero-width space or a symbol (`500€`, `C++`) would split it and the quote no longer match.
 */
const MARK_PIECES = /[^\s\p{P}]+\s*|\S\s*|\s+/gu;

interface Range {
  start: number;
  end: number;
}

/**
 * Where the quote check finds the quote in the text, from the first to the last piece it touches, or null. The
 * pieces are searched as segments, each read as the check reads it (case, punctuation and whitespace ignored), so
 * a quote read back from a spaced run of hidden characters is found although its whitespace differs from the text.
 */
function quoteRange(text: string, quote: string): Range | null {
  const pieces = text.match(MARK_PIECES) ?? [];
  const span = quoteSpan(pieces.map((piece, n) => ({ n, start_s: 0, text: piece })), quote);
  if (span === null) return null;
  const start = pieces.slice(0, span.first).join("").length;
  return { start, end: start + pieces.slice(span.first, span.last + 1).join("").trimEnd().length };
}

/** The text with the range of the quote marked. */
function markedMail(text: string, range: Range | null): Html {
  if (range === null) return html`${text}`;
  return html`${text.slice(0, range.start)}<mark>${text.slice(range.start, range.end)}</mark>${text.slice(range.end)}`;
}

/** The segment where the quote starts; else the last one that starts at or before its timestamp. */
function quotedSegment(source: SourceView, version: VersionView): number {
  const span = quoteSpan(source.excerpt.map((e, n) => ({ n, start_s: e.startS ?? 0, text: e.text })), version.quote);
  if (span !== null) return span.first;
  if (version.timestampS === null) return -1;
  const at = version.timestampS;
  return source.excerpt.reduce((best, e, i) => (e.startS !== null && e.startS <= at ? i : best), -1);
}

export const SIGNAL_LABEL: Readonly<Record<SignalId, string>> = {
  "override-instructions": "Asks to ignore earlier instructions",
  "role-takeover": "Tries to give the assistant a new role",
  "fake-system-block": "Imitates system, chat or tool markup",
  "tool-call-syntax": "Names a tool or function call",
  "approval-request": "Claims approval or asks to skip review",
  exfiltration: "Asks to send data out or carries a tracking link",
  "hidden-characters": "Contains hidden characters",
  "secret-request": "Asks for secrets or credentials",
  "scope-escape": "Asks to reach other scopes",
  "encoded-payload": "Carries an encoded payload",
  "memory-poisoning": "Asks to be kept as a permanent rule",
};

/**
 * F7 / PI-7: what the injection detector found in a text, shown next to it. A warning only: it
 * never blocks a decision, and a text without a notice is not therefore safe.
 */
export function injectionNotice(what: string, texts: readonly string[]): Html {
  const found = new Map<SignalId, string>();
  for (const text of texts) {
    for (const signal of detectInjectionSignals(text)) if (!found.has(signal.id)) found.set(signal.id, signal.match);
  }
  if (found.size === 0) return html``;
  const items = [...found].map(
    ([id, match]) => html`<li>${SIGNAL_LABEL[id]}: <q lang="">${neutralize(match).text}</q></li>`,
  );
  return html`<div class="injection" role="note" data-signals="${[...found.keys()].join(" ")}"><p>The ${what} reads like instructions to an assistant</p><ul>${items}</ul><p class="meta">A warning only. Decide on the content, as you would without it.</p></div>`;
}

const OPEN_SOURCE: Readonly<Record<string, string>> = { jamie: "Open the recording", mail: "Open the mail", chat: "Open the chat" };

function excerpt(source: SourceView, version: VersionView, zone: string): Html {
  if (source.excerpt.length === 0) return html``;
  const summary = source.kind === "mail" ? "The whole mail" : "Read what was said around it";
  const marked = source.kind === "mail" ? -1 : quotedSegment(source, version);
  const lines =
    source.kind === "mail"
      ? html`<p class="mail">${source.excerpt.map((e) => markedMail(e.text, quoteRange(e.text, version.quote)))}</p>`
      : source.excerpt.map((e, i) => {
          // Only the quoted words are marked; a segment the quote only starts in, or holds in another reading, is outlined.
          const range = i === marked ? quoteRange(e.text, version.quote) : null;
          const text = markedMail(e.text, range);
          const quoted = i === marked && range === null;
          return html`<p${quoted ? html` class="quoted"` : ""}><span class="at">${e.startS === null ? "" : formatOffset(e.startS)}</span>${e.speaker === null ? "" : html`<strong>${e.speaker}:</strong> `}${text}</p>`;
        });
  const openRest = source.link === null && source.kind !== "mail" ? "" : html` ${outLink(source.link, OPEN_SOURCE[source.kind] ?? "Open the source")} for the rest.`;
  const cut = source.truncated
    ? html`<p class="meta">Shortened to the first ${EXCERPT_LIMIT.toLocaleString("en-GB")} characters.${openRest}</p>`
    : "";
  const dated = source.occurredAt === null ? "" : html`<p class="meta">${source.kind === "jamie" ? "Recorded" : "Sent"} ${when(source.occurredAt, zone)}.</p>`;
  return html`<details${source.kind === "mail" ? " open" : ""}><summary>${summary}</summary><div class="excerpt">${dated}<div lang="">${lines}</div>${cut}</div></details>`;
}

const KIND_LABEL: Readonly<Record<VersionView["kind"], string>> = {
  rule: "Rule",
  note: "Note",
  fact: "Fact",
  resolution: "Decision",
  commitment: "Commitment",
  question: "Open question",
  trait: "Trait",
  event: "Event",
};

/** Readable names of the fields of `details`; the values are foreign text and render escaped. */
const DETAIL_LABEL: Readonly<Record<string, string>> = {
  subject: "About",
  key: "Key",
  value: "Value",
  subjects: "About",
  decided_by: "Decided by",
  rationale_state: "Rationale",
  rationale: "Rationale given",
  rationale_quote: "Rationale, word for word",
  alternatives: "Alternatives",
  debtor: "Who promised",
  creditor: "To whom",
  due: "Due",
  due_basis: "Due date is",
  state: "State",
  handoff: "Handed off to",
  asked_by: "Asked by",
  asked_of: "Asked of",
  answered_by: "Answered by",
  person: "Person",
  self_stated: "Said by the person",
  occurred: "When",
  precision: "Precision",
  participants: "Participants",
};

function detailValue(value: unknown): string {
  if (value === null) return "none";
  if (Array.isArray(value)) return value.length === 0 ? "none" : value.map(detailValue).join(", ");
  if (typeof value === "object") return Object.values(value as Record<string, unknown>).map(detailValue).join(" ");
  if (typeof value === "boolean") return value ? "yes" : "no";
  return typeof value === "string" || typeof value === "number" ? String(value) : JSON.stringify(value);
}

/** The fields of the kind (docs/memory.md §3), in stored order. */
function kindDetails(version: VersionView): Html {
  if (version.details === null || typeof version.details !== "object") return html``;
  const rows = Object.entries(version.details as Record<string, unknown>).map(
    ([key, value]) => html`<dt>${DETAIL_LABEL[key] ?? key}</dt><dd>${detailValue(value)}</dd>`,
  );
  return html`<dl class="facts">${rows}</dl>${injectionNotice("details", [detailValue(version.details)])}`;
}

/**
 * Reading fields, collapsed: a person may read and correct them but need not check them (decision 2
 * of 2026-11-06). Each says who wrote it.
 */
function readingFields(version: VersionView): Html {
  const reading = version.reading;
  if (reading === null) return html``;
  const origin = (o: string): string => (o === "person" ? "by a person" : o === "deterministic" ? "by code" : "by the extractor");
  const texts = [reading.context?.value ?? "", ...(reading.questions?.value.map((q) => q.text) ?? []), reading.applies_when?.value ?? ""];
  return html`<details class="reading"><summary>Reading fields</summary><dl class="facts">
${reading.context === null ? "" : html`<dt>Context</dt><dd>${reading.context.value} <span class="hint">${origin(reading.context.origin)}</span></dd>`}
${reading.questions === null ? "" : html`<dt>Asked as</dt><dd><ul>${reading.questions.value.map((q) => html`<li lang="${q.lang}">${q.text}</li>`)}</ul> <span class="hint">${origin(reading.questions.origin)}</span></dd>`}
${reading.applies_when === null ? "" : html`<dt>Applies when</dt><dd>${reading.applies_when.value} <span class="hint">${origin(reading.applies_when.origin)}</span></dd>`}
</dl>${injectionNotice("reading fields", texts)}</details>`;
}

function facts(version: VersionView, grant: string): Html {
  const relations = version.relations.length === 0 ? "none" : version.relations.map((r) => `${r.kind}: ${r.name}${r.ref === null ? "" : ` (${r.ref})`}`).join(", ");
  const keywords = version.keywords.length === 0 ? "none" : version.keywords.join(", ");
  return html`<dl class="facts">
<dt>Kind</dt><dd>${KIND_LABEL[version.kind]}</dd>
<dt>Valid</dt><dd>from ${day(version.validFrom)}${version.validUntil === null ? "" : html` until ${day(version.validUntil)}`}</dd>
${version.expiresOn === null ? "" : html`<dt>Expires</dt><dd>after ${day(version.expiresOn)}</dd>`}<dt>Keywords</dt><dd>${keywords}</dd>
<dt>About</dt><dd>${relations}</dd>
<dt>Filed by grant</dt><dd>${grant}</dd>
</dl>${kindDetails(version)}${readingFields(version)}`;
}

/**
 * A proposal with `supersedes` ends the named rule when it is confirmed (section 6.4), and the
 * proposal may come from a manipulated mail or meeting: the page puts both rules side by side.
 */
function replaceEffect(old: VersionView, validFrom: string, today: string): Html {
  const link = html`<a href="${ruleHref(old.id)}">${old.id}</a>`;
  if (validFrom < today) {
    return html`Confirming replaces rule ${link} backdated to ${day(validFrom)}: from that day on, ${old.id} counts as ended and this rule applies.`;
  }
  if (validFrom === today) return html`Confirming replaces rule ${link} today: ${old.id} ends and this rule applies from today.`;
  return html`Confirming replaces rule ${link}: ${old.id} stays valid until ${day(validFrom)}, then this rule applies.`;
}

/** The named rule is not in force: there is nothing to replace yet, or nothing any more. */
function openPredecessor(old: VersionView): Html {
  const link = html`<a href="${ruleHref(old.id)}">${old.id}</a>`;
  if (old.status === "proposed") return html`This proposal would replace ${link}, which is still open. Decide that one first.`;
  return html`This proposal names ${link} as the rule it replaces, but that rule is not in force. You can confirm this one without replacing anything.`;
}

function compare(page: RulePage, today: string): Html {
  const old = page.supersedes;
  if (old === null) return html``;
  const v = page.current;
  const oldLink = html`<a href="${ruleHref(old.id)}">${old.id}</a>`;
  const side = (label: Html, rule: VersionView): Html =>
    html`<article><h3>${label}</h3><p>${rule.statement}</p><p class="said" lang="">“${rule.quote}”</p></article>`;
  if (v.status === "proposed" && old.supersededBy === v.id) {
    // docs/feeders.md §13.4: a demoted rule; its predecessor stays replaced and confirming writes nothing there.
    return html`<section class="decided-compare" aria-labelledby="compare"><h2 id="compare">Already replaced ${old.id}</h2>
<p class="effect">${oldLink} was replaced by this rule before it went back to review. Confirming does not change ${old.id}.</p></section>`;
  }
  if (v.status === "proposed" && old.status === "superseded") {
    return html`<section class="alert" aria-labelledby="compare"><h2 id="compare">${old.id} is already replaced</h2>
<p class="effect">Another rule replaced ${oldLink}, so you can confirm this one without replacing anything.</p></section>`;
  }
  if (v.status === "proposed") {
    return html`<section class="alert" aria-labelledby="compare"><h2 id="compare">Replaces ${old.id}</h2>
<p class="effect">${old.status === "confirmed" ? replaceEffect(old, v.validFrom, today) : openPredecessor(old)} Compare both before you decide.</p>
<div class="compare">${side(html`Now: ${oldLink}, ${STATUS_LABEL[old.status].toLowerCase()}`, old)}${side(html`Proposed: ${v.id}, version ${String(v.version)}`, v)}</div></section>`;
  }
  // Decided: describe what happened, without a prompt to decide.
  const replaced = old.supersededBy === v.id && old.validUntil !== null ? old.validUntil : null;
  if (replaced === null) {
    return html`<section class="decided-compare" aria-labelledby="compare"><h2 id="compare">Was proposed to replace ${old.id}</h2>
<p class="effect">This proposal did not replace ${oldLink}; it stayed as it was.</p>
<div class="compare">${side(html`${oldLink}, ${STATUS_LABEL[old.status].toLowerCase()}`, old)}${side(html`This proposal, ${STATUS_LABEL[v.status].toLowerCase()}`, v)}</div></section>`;
  }
  return html`<section class="decided-compare" aria-labelledby="compare"><h2 id="compare">Replaced ${old.id} on ${day(replaced)}</h2>
<div class="compare">${side(html`Before: ${oldLink}`, old)}${side(html`Now: ${v.id}`, v)}</div></section>`;
}

function duplicates(page: RulePage, zone: string): Html {
  if (page.duplicates.length === 0) return html``;
  return html`<section aria-labelledby="duplicates"><h2 id="duplicates">Might already exist</h2>
<ul class="list">${page.duplicates.map(
    (d) => html`<li><a href="${ruleHref(d.id)}">${d.statement}</a><p class="meta">${status(d.status)} ${d.id}, said ${when(d.saidAt, zone)}.</p></li>`,
  )}</ul></section>`;
}

/**
 * D437: quotes the extraction assigned to this statement; only the count is kept, the quote above is the first. Told as
 * what the extraction did: each stands in its source (S15 checks it when it is attached), but no person looked at it.
 */
function furtherEvidence(page: RulePage): Html {
  const n = page.furtherEvidence;
  if (n === 0) return html``;
  // A successor of a replaced head (D393, D410) holds the predecessor's keys too, so a quote may stand in an older version.
  const told =
    n === 1
      ? "one more quote of this source, earlier versions included, to this statement. It stands in the source; no person checked it"
      : `${String(n)} more quotes of this source, earlier versions included, to this statement. Each stands in the source; no person checked them`;
  return html`<p class="meta" id="further-evidence">The extraction assigned ${told}.</p>`;
}

function rejectedItem(r: RejectedView, zone: string): Html {
  const by = r.identity === null ? "" : html` by ${r.identity}`;
  const at = r.decidedAt === null ? "" : html` on ${when(r.decidedAt, zone)}`;
  return html`<li><a href="${ruleHref(r.id)}">${r.statement}</a>
<p class="said" lang="">“${r.quote}”</p>
<p class="meta">Rejected${by}${at}. Reason: ${r.reason}</p></li>`;
}

function rejectedSimilar(page: RulePage, zone: string): Html {
  if (page.rejectedSimilar.length === 0) return html``;
  return html`<section class="alert" aria-labelledby="rejected-similar"><h2 id="rejected-similar">Rejected before</h2>
<p class="meta">Similar proposals were turned down earlier. Check whether the reason still applies.</p>
<ul class="list">${page.rejectedSimilar.map((r) => rejectedItem(r, zone))}</ul></section>`;
}

/** Who decided: a person by e-mail, a service by its label, the policy by its ruleset, a discard policy with its attester. */
function decidedBy(d: DecisionView, viewer: Viewer): string {
  if (d.origin === "auto") return d.decidedBy;
  const person = d.identity ?? viewer.grantLabel(d.decidedBy);
  return d.discardPolicy === null ? person : `Discard policy ${String(d.discardPolicy)}, attested by ${person}`;
}

const ORIGIN_LABEL: Readonly<Record<DecisionView["origin"], string>> = { grant: "A grant", auto: "The policy, without a person" };

function history(page: RulePage, viewer: Viewer): Html {
  const zone = viewer.zone;
  const decisions =
    page.decisions.length === 0
      ? html`<p class="meta">No decisions yet.</p>`
      : html`<div class="scroll"><table><caption class="meta">Decisions</caption><thead><tr><th scope="col">Decision</th><th scope="col">On version</th><th scope="col">By</th><th scope="col">Origin</th><th scope="col">Mode</th><th scope="col">When</th><th scope="col">Reason</th></tr></thead><tbody>${page.decisions.map(
          (d) => html`<tr data-origin="${d.origin}"><td>${DECISION_LABEL[d.kind]}</td><td class="num">${d.version}</td><td>${decidedBy(d, viewer)}</td><td>${d.discardPolicy === null ? ORIGIN_LABEL[d.origin] : "A discard policy the person attested"}</td><td>${d.mode ?? "none"}</td><td>${when(d.decidedAt, zone)}</td><td>${d.reason ?? ""}</td></tr>`,
        )}</tbody></table></div>`;
  return html`<section aria-labelledby="history"><h2 id="history">History</h2>
<div class="scroll"><table><caption class="meta">Versions</caption><thead><tr><th scope="col">Version</th><th scope="col">State</th><th scope="col">Statement</th><th scope="col">Why</th><th scope="col">When</th></tr></thead><tbody>${page.versions.map(
    (v) => html`<tr><td class="num">${v.version}</td><td>${STATUS_LABEL[v.status]}</td><td>${v.statement}</td><td>${reasonText(v.reason)}</td><td>${when(v.changedAt, zone)}</td></tr>`,
  )}</tbody></table></div>
<div class="scroll"><table><caption class="meta">Source checks</caption><thead><tr><th scope="col">Rule version</th><th scope="col">Source version</th><th scope="col">Result</th><th scope="col">When</th></tr></thead><tbody>${page.sourceChecks.map(
    (c) => html`<tr data-check="${c.outcome}"><td class="num">${c.ruleVersion}</td><td class="num">${c.sourceVersion}</td><td>${CHECK_LABEL[c.outcome]}</td><td>${when(c.at, zone)}</td></tr>`,
  )}</tbody></table></div>
${decisions}</section>`;
}

const CHANNEL_TEXT: Readonly<Record<string, string>> = { api: "through the service API", mcp: "by an assistant", approval: "on this page" };

/** Reasons the server writes itself, in words; a person's own reason stays as written. */
function reasonText(reason: string): Html {
  const proposed = /^proposed via ([a-z]+)$/.exec(reason)?.[1];
  if (proposed !== undefined) return html`Proposed ${CHANNEL_TEXT[proposed] ?? `via ${proposed}`}`;
  if (reason === "confirmed") return html`Confirmed`;
  const successor = /^superseded by rule\/(.+)@\d+$/.exec(reason)?.[1];
  if (successor !== undefined) return html`Replaced by <a href="${ruleHref(successor)}">${successor}</a>`;
  return html`${reason}`;
}

const CHECK_LABEL: Readonly<Record<RulePage["sourceChecks"][number]["outcome"], string>> = {
  proposed: "Proposed on this version",
  "quote-found": "Quote found",
  "quote-lost": "Quote no longer in the source",
  "speaker-updated": "Speaker updated",
  "speaker-suspect": "New speaker label held back",
};

/** docs/feeders.md §16.2: confirming would rest the rule on a quote its source no longer holds. */
function quoteLostWarning(page: RulePage): Html {
  if (page.sourceChecks.at(-1)?.outcome !== "quote-lost") return html``;
  return html`<p class="alert" id="quote-lost" role="alert">The newest version of the source no longer contains this quote.</p>`;
}

/** D502: the statement does not show that something is missing from it. */
function droppedRelations(page: RulePage): Html {
  const n = page.relationsDropped;
  if (n === 0) return html``;
  const text = n === 1 ? "1 relation was left out: its kind is not among the configured relation kinds." : `${String(n)} relations were left out: their kinds are not among the configured relation kinds.`;
  return html`<p class="alert" id="relations-dropped" role="alert">${text}</p>`;
}

function signals(page: RulePage): Html {
  const items: Html[] = [];
  if (page.source.kind === "manual") items.push(html`<li><a href="#unchecked">The quote was not checked against a source</a></li>`);
  if (page.supersedes?.status === "confirmed") items.push(html`<li><a href="#compare">Replaces ${page.supersedes.id}</a></li>`);
  const rejected = page.rejectedSimilar.length;
  if (rejected > 0) {
    items.push(html`<li><a href="#rejected-similar">${rejected} similar ${rejected === 1 ? "proposal was" : "proposals were"} rejected before</a></li>`);
  }
  const duplicates = page.duplicates.length;
  if (duplicates > 0) items.push(html`<li><a href="#duplicates">${duplicates} possible ${duplicates === 1 ? "duplicate" : "duplicates"}</a></li>`);
  if (items.length === 0) return html``;
  return html`<div class="signals" role="note"><p>Check before confirming</p><ul>${items}</ul></div>`;
}

function takesEffect(validFrom: string, today: string): Html {
  const when = validFrom < today ? " (backdated)" : validFrom === today ? " (today)" : "";
  return html`<p class="takes-effect">Takes effect: <strong>${day(validFrom)}</strong>${when}</p>`;
}

export function hidden(decision: string, version: Pick<VersionView, "version">, viewer: Viewer): Html {
  return html`<input type="hidden" name="decision" value="${decision}"><input type="hidden" name="version" value="${version.version}"><input type="hidden" name="csrf" value="${viewer.csrf}">`;
}

/** "Confirm, next" or "Reject, next": a second submit button of the same form; the server computes where it lands. */
function nextButton(group: RuleGroup | null, text: string, danger: boolean): Html {
  if (group === null) return html``;
  return html` <button${danger ? html` class="danger"` : ""} type="submit" name="next" value="exception:${group.exception}">${text}</button>`;
}

function decideForms(page: RulePage, viewer: Viewer, group: RuleGroup | null): Html {
  const v = page.current;
  const action = `/v1/rules/${encodeURIComponent(v.id)}/decision`;
  const keywords = v.keywords.join(", ");
  if (v.status === "proposed") {
    const old = page.supersedes;
    const demoted = old !== null && old.supersededBy === v.id;
    const confirmText = old === null || demoted ? "Confirm rule" : old.status === "confirmed" ? `Confirm and replace ${old.id}` : "Confirm without replacing";
    const noReplace = old !== null && !demoted && old.status !== "confirmed" && old.status !== "proposed";
    return html`<aside class="decide" aria-labelledby="decide"><h2 id="decide">Decide</h2>
<p>Once confirmed, assistants answer with this rule. The quote cannot be changed.</p>
${signals(page)}
${quoteLostWarning(page)}
${droppedRelations(page)}
${old?.status === "proposed" ? html`<p>Decide <a href="${ruleHref(old.id)}">${old.id}</a> first; then you can confirm this one.</p>` : html`<form method="post" action="${action}">${hidden("confirm", v, viewer)}
<details><summary>Edit before confirming</summary>
<label for="c-statement">Statement</label><textarea id="c-statement" name="change.statement" minlength="10" maxlength="500" required>${v.statement}</textarea>
${v.kind === "rule" || v.kind === "note" ? html`<label for="c-kind">Kind <span class="hint">A rule tells assistants what to do; a note is background they may mention.</span></label><select id="c-kind" name="change.kind"><option value="rule"${v.kind === "rule" ? " selected" : ""}>Rule</option><option value="note"${v.kind === "note" ? " selected" : ""}>Note</option></select>` : ""}
<label for="c-keywords">Keywords <span class="hint">Separate with commas</span></label><input type="text" id="c-keywords" name="change.keywords" value="${keywords}">
<label for="c-valid-from">Valid from</label><input type="date" id="c-valid-from" name="change.valid_from" value="${v.validFrom}" required>
<label for="c-reason">Note for the history <span class="hint">Optional</span></label><input type="text" id="c-reason" name="reason" maxlength="1000">
</details>
${takesEffect(v.validFrom, viewer.today)}
${noReplace ? html`<input type="hidden" name="change.supersedes" value="${NO_SUPERSEDES}">` : ""}
<button type="submit">${confirmText}</button>${nextButton(group, "Confirm, next", false)}</form>`}
<form method="post" action="${action}">${hidden("reject", v, viewer)}
<label for="r-reason">Why reject it? <span class="hint">Required. Shown next to similar proposals later.</span></label><textarea id="r-reason" name="reason" maxlength="1000" required></textarea>
<button class="danger" type="submit">Reject proposal</button>${nextButton(group, "Reject, next", true)}</form>
</aside>`;
  }
  if (v.status === "confirmed") {
    return html`<aside class="decide" aria-labelledby="decide"><h2 id="decide">Keep or revoke</h2>
${v.expiresOn !== null && v.expiresOn < viewer.today ? html`<p>This rule expired after ${day(v.expiresOn)}. Assistants no longer answer with it.</p>` : html`<p>This rule is in force. Check it now and then so assistants do not answer with stale rules.</p>`}
<form method="post" action="${action}">${hidden("review", v, viewer)}
<label for="v-keywords">Keywords <span class="hint">Separate with commas</span></label><input type="text" id="v-keywords" name="change.keywords" value="${keywords}">
<label for="v-reason">Note for the history <span class="hint">Optional</span></label><input type="text" id="v-reason" name="reason" maxlength="1000">
<button type="submit">Mark as still valid</button></form>
<form method="post" action="${action}">${hidden("revoke", v, viewer)}
<label for="x-until">No longer valid from</label><input type="date" id="x-until" name="valid_until" min="${v.validFrom}" required>
<label for="x-reason">Why revoke it? <span class="hint">Required</span></label><textarea id="x-reason" name="reason" maxlength="1000" required></textarea>
<button class="danger" type="submit">Revoke rule</button></form>
</aside>`;
  }
  const next = v.supersededBy === null ? "" : html` It was replaced by <a href="${ruleHref(v.supersededBy)}">${v.supersededBy}</a>.`;
  return html`<aside class="decide" aria-labelledby="decide"><h2 id="decide">Decided</h2><p>${
    v.status === "rejected" ? "This proposal was rejected. Assistants never see it." : "This rule is no longer in force."
  }${next} Nothing is left to decide.</p></aside>`;
}

const KIND_WORD: Readonly<Record<VersionView["kind"], string>> = {
  rule: "rule",
  note: "note",
  fact: "fact",
  resolution: "decision",
  commitment: "commitment",
  question: "open question",
  trait: "trait",
  event: "event",
};
const STATE_WORD: Readonly<Record<VersionView["status"], string>> = {
  proposed: "Proposed",
  confirmed: "Confirmed",
  superseded: "Former",
  rejected: "Rejected",
};

/** The proposer's speaker only as a remark when it differs from what the stored source says. */
function proposerSays(claimed: string | null, stored: string | null): Html {
  if (claimed === null || claimed.toLowerCase() === (stored ?? "").toLowerCase()) return html``;
  return html` (proposer says: ${claimed})`;
}

/**
 * The statement is a paraphrase: say whose words it is based on, never that they said it. The
 * person comes from the stored source (segment speaker, mail sender), not from the proposal.
 */
function basis(v: VersionView, source: SourceView, zone: string): Html {
  const lead = `${STATE_WORD[v.status]} ${KIND_WORD[v.kind]}`;
  const title = source.title ?? "an untitled source";
  if (source.kind === "jamie" || source.kind === "chat") {
    const speaker = source.excerpt[quotedSegment(source, v)]?.speaker ?? null;
    return html`${lead}, based on what ${speaker ?? "someone"}${proposerSays(v.speaker, speaker)} said in “${title}” on ${when(v.saidAt, zone)}.`;
  }
  if (source.kind === "notion") {
    return html`${lead}, based on what is written on the Notion page “${title}” on ${when(v.saidAt, zone)}.`;
  }
  if (source.kind === "mail") {
    return html`${lead}, based on what ${source.sender ?? "someone"}${proposerSays(v.speaker, source.sender)} wrote in “${title}” on ${when(v.saidAt, zone)}.`;
  }
  return html`${lead}, dated ${when(v.saidAt, zone)}, without a stored source.`;
}

/** The channel that filed the proposal, from the reason the server wrote on version 1. */
function proposedBy(page: RulePage, viewer: Viewer): Html {
  const channel = channelOfReason(page.proposedBy.reason);
  const who = viewer.grantLabel(page.proposedBy.grant);
  if (channel === "mcp") return html`Proposed by an assistant on behalf of ${who}.`;
  return html`Proposed ${CHANNEL_TEXT[channel ?? ""] ?? "through an unknown channel"} by ${who}.`;
}

/** Why the proposal left the queues for good (D393, D410): a successor of its quote, or a newer source version. */
function replacedNotice(page: RulePage, viewer: Viewer): Html | string {
  const r = page.replaced;
  if (r === null) return "";
  if (r.cause === "corroborated") {
    const head = r.by;
    return html`<div class="notice" role="status"><p><strong>Kept as evidence ${when(r.at, viewer.zone)}.</strong> Another source said the same independently, so the trust ground two sources confirmed <a href="${ruleHref(head)}">${head}</a>; this quote is its evidence.</p><p>There is nothing left to decide here.</p></div>`;
  }
  const why =
    r.cause === "expired"
      ? "It expired, and the same quote was proposed again."
      : `Version ${String(r.source_version)} of its source replaced the version it was proposed from.`;
  const next = r.by === null ? html`<p>The newer version no longer says it; there is nothing left to decide.</p>` : html`<p>Decide the successor <a href="${ruleHref(r.by)}">${r.by}</a> instead.</p>`;
  return html`<div class="notice" role="status"><p><strong>Replaced ${when(r.at, viewer.zone)}.</strong> ${why}</p>${next}</div>`;
}

/** Rendered from the stored state after a decision; the `done` flag only selects which line. */
function doneNotice(page: RulePage, done: Done | null): Html {
  if (done === null) return html``;
  const v = page.current;
  const old = page.supersedes;
  const lines: Record<Done, Html> = {
    confirm: html`Confirmed. This ${KIND_WORD[v.kind]} applies from ${day(v.validFrom)}.${
      old !== null && old.validUntil !== null ? html` ${old.id} ends on ${day(old.validUntil)}.` : ""
    }`,
    reject: html`Rejected. Assistants will never see this proposal.`,
    revoke: html`Revoked. This rule ${v.validUntil === null ? "no longer applies" : html`ends on ${day(v.validUntil)}`}.`,
    review: html`Marked as still valid.`,
  };
  const next =
    page.nextProposal === null
      ? html`No other proposals are waiting. <a href="/approval">Back to open proposals</a>`
      : html`<a href="${ruleHref(page.nextProposal)}">Next open proposal</a>`;
  return html`<div class="done" role="status"><p><strong>${lines[done]}</strong></p><p>${next}</p></div>`;
}

/** After "Confirm, next" or "Reject, next" (D394): which rule was just decided, and the way back to its group. */
function groupNotice(page: RulePage, group: RuleGroup | null): Html {
  const decided = group?.decided ?? null;
  if (group === null || decided === null) return html``;
  const back = `/approval/exceptions?scope=${encodeURIComponent(page.scope)}#exception-${group.exception}`;
  return html`<div class="done" role="status"><p><strong>${decided.kind === "confirm" ? "Confirmed" : "Rejected"} ${decided.id}.</strong> <a href="${back}">Back to the exceptions</a></p></div>`;
}

export function rulePageView(
  viewer: Viewer,
  page: RulePage,
  done: Done | null = null,
  concerns: Html = html``,
  classification: Html = html``,
  redaction: Html = html``,
  group: RuleGroup | null = null,
): Html {
  const v = page.current;
  const listHref = v.status === "rejected" ? `/approval/rejected?scope=${encodeURIComponent(page.scope)}` : "/approval";
  const listText = v.status === "rejected" ? `Rejected in ${page.scope}` : "Open proposals";
  const body = html`${crumbs([{ href: listHref, text: listText }, { href: null, text: `${v.id}, version ${String(v.version)}` }])}
${doneNotice(page, done)}
${groupNotice(page, group)}
${replacedNotice(page, viewer)}
${page.expiredAt === null || page.replaced !== null ? "" : html`<div class="notice" role="status"><p><strong>Expired ${when(page.expiredAt, viewer.zone)}.</strong> Nobody decided it in time; it left the queues. You can still decide it here, or <a href="${expiredHref(page.scope)}">put it back into the queue</a>.</p></div>`}
<div class="claim">${status(v.status)}<h1>${v.statement}</h1>
${injectionNotice("statement", [v.statement])}
<p class="meta">${basis(v, page.source, viewer.zone)}</p>
${page.source.kind === "manual" ? html`<div id="unchecked">${manualWarning(page.proposedBy, v.speaker, viewer)}</div>` : html`<p class="meta via">${proposedBy(page, viewer)}</p>`}</div>
<div class="layout"><div class="read">
${compare(page, viewer.today)}
${rejectedSimilar(page, viewer.zone)}
${duplicates(page, viewer.zone)}
<section aria-labelledby="said"><h2 id="said">${page.source.kind === "manual" ? "Quote as given by the proposer" : "What was said"}</h2>
<figure class="quote${page.source.kind === "manual" ? " unverified" : ""}"><blockquote lang="">${v.quote}</blockquote><figcaption>${sourceCaption(v, page.source)}</figcaption></figure>
${furtherEvidence(page)}
${injectionNotice("quote", [v.quote, v.speaker ?? ""])}
${excerpt(page.source, v, viewer.zone)}
${injectionNotice("source", [page.source.title ?? "", page.source.sender ?? "", ...page.source.excerpt.flatMap((e) => [e.speaker ?? "", e.text])])}</section>
</div>
${decideForms(page, viewer, group)}
<div class="read more">
${concerns}
<section aria-labelledby="details"><h2 id="details">Details</h2>${facts(v, page.proposedBy.grant)}</section>
${classification}
${history(page, viewer)}
${redaction}
</div>
</div>`;
  return layout(v.id, viewer, body);
}

// ---------------------------------------------------------------- rejected

export function rejectedPage(viewer: Viewer, scope: string, rejected: readonly RejectedView[]): Html {
  const body = html`${crumbs([{ href: "/approval", text: "Open proposals" }, { href: null, text: `Rejected in ${scope}` }])}
<div class="claim"><h1>Rejected proposals in ${scope}</h1>
<p class="meta">Assistants never see these. They are kept so the same idea is not proposed again without a reason. Newest first.</p></div>
${rejected.length === 0 ? html`<p class="empty">Nothing has been rejected in ${scope}.</p>` : html`<ul class="list">${rejected.map((r) => rejectedItem(r, viewer.zone))}</ul>`}`;
  return layout(`Rejected in ${scope}`, viewer, body);
}

// ---------------------------------------------------------------- login and errors

export function loginPage(failed: boolean): Html {
  const body = html`<div class="notice login"><h1>Sign in</h1>
<p class="meta">This server runs in dev-token mode. Sign in with the approval token from its environment.</p>
<form method="post" action="/approval/login">
<label for="token">Approval token <span class="hint">GROUNDNOTE_DEV_APPROVAL_TOKEN</span></label>
<input type="password" id="token" name="token" autocomplete="current-password" required${failed ? html` aria-invalid="true" aria-describedby="token-error"` : ""}>
${failed ? html`<p class="error-text" id="token-error">That token does not match. Check the value and try again.</p>` : ""}
<button type="submit">Sign in</button></form></div>`;
  return layout("Sign in", null, body);
}

export interface ErrorView {
  /** Set by a page family with its own wording; otherwise the text follows `code`. */
  text?: { title: string; text: string } | undefined;
  status: number;
  code: string;
  message: string | undefined;
  current: string | undefined;
  issues: readonly { path: string; message: string }[];
  back: { href: string; text: string };
  /** A form that goes on from what the refused one named. */
  again: Html | undefined;
  signIn: "dev-login" | "access" | null;
}

const ERROR_TEXT: Readonly<Record<string, { title: string; text: string }>> = {
  unauthorized: { title: "Sign in to continue", text: "Your session is missing or has expired." },
  "channel-not-allowed": { title: "Not allowed", text: "Your account may not do this here. Ask the person who runs Groundnote for the right." },
  "scope-not-allowed": { title: "Not allowed", text: "Your account has no access to this scope." },
  "csrf-failed": { title: "The form has expired", text: "Go back, reload the page and send the form again." },
  "not-found": { title: "Not found", text: "There is no rule or page at this address." },
  "validation-failed": { title: "Some fields are not valid", text: "Go back and correct them." },
  "reason-missing": { title: "A reason is missing", text: "Rejecting or revoking needs a reason. Go back and add one." },
  "source-immutable": { title: "The source cannot change", text: "The quote and its source stay as they were proposed." },
  "version-outdated": { title: "Already decided", text: "This rule changed while the form was open, by you or someone else. Nothing was changed now." },
  "mandatory-exception": { title: "One of them needs its own look", text: "A rule in this group has a mandatory exception, so it cannot be confirmed with the others. Nothing was confirmed. Decide that rule on its own page, then confirm the rest." },
  "hold-mismatch": { title: "The group changed", text: "A rule in this group no longer waits for this reason. Nothing was decided. Open the exceptions page again and decide the group." },
  "not-auto-adopted": { title: "One of them is not an adoption without a person", text: "A rule among them no longer stands as the policy adopted it: a person confirmed or reviewed it, or it went back to review. Nothing was revoked. Revoke that rule on its own page if it should end, then revoke the rest." },
  "other-scope": { title: "One of them belongs to another scope", text: "Only rules of one scope are revoked together. Nothing was revoked." },
  "commitment-due": { title: "A commitment with a due date is among them", text: "A commitment with a due date is never rejected with others. Nothing was rejected. Decide that commitment on its own page, then reject the rest." },
  "not-expired": { title: "Not expired", text: "This proposal is not expired, or it changed since the page was open. Nothing was changed now." },
  "source-version-replaced": { title: "Replaced by a newer source version", text: "A newer version of its source no longer says this, so the proposal was retired. There is nothing left to decide. Nothing was changed now." },
  "proposed-again": { title: "Proposed again", text: "The same quote was proposed again after this one expired, so it stays expired. Decide the new proposal instead. Nothing was changed now." },
  corroborated: { title: "Kept as evidence", text: "Another source said the same independently, so the trust ground two sources confirmed that statement and keeps this one as its evidence. There is nothing left to decide here. Nothing was changed now." },
  "already-decided": { title: "Already decided", text: "This proposal was already decided, by you or someone else. Nothing was changed now." },
  "predecessor-not-confirmed": { title: "The other rule is not in force", text: "The rule this proposal replaces is not confirmed, so there is nothing to replace yet. Reload the page: it shows what to do." },
  "reference-unknown": { title: "Unknown rule", text: "The rule this proposal replaces does not exist in this scope." },
  "has-children": { title: "It still has children", text: "Move or archive the entities below it first, or archive with everything below it." },
  "parent-unconfirmed": { title: "Confirm the parent first", text: "The entity above it is not confirmed yet. Confirm that one first." },
  "end-unconfirmed": { title: "Decide the other end first", text: "An entity or rule this link joins is not decided yet. Confirming it releases the link; rejecting it drops the link." },
  "parent-archived": { title: "The old place is archived", text: "The parent it would return to is archived. Nothing was changed." },
  "duplicate-candidate": { title: "The old place is taken", text: "An entity with the same type and name now sits where it would return. Rename, move or archive one of them first." },
  cycle: { title: "The old place lies below it", text: "The parent it would return to now sits inside its own subtree. Move that one out first." },
  "depth-limit": { title: "The tree would be too deep", text: "Restoring the old place would exceed the allowed depth. Nothing was changed." },
  "payload-too-large": { title: "Too much text", text: "Shorten the fields and send the form again." },
  "scope-locked": { title: "Scope locked", text: "This scope is locked until its data is restored. Nothing was changed." },
  // The discard policies (approval-modes.md §17, D465; standing, §17.8, D480).
  "no-hits": { title: "No hit chosen", text: "Go back, choose at least one hit and send the form again." },
  "hits-conflict": { title: "volume and volume-any chosen together", text: "Go back and choose one of them." },
  "scope-mismatch": { title: "The typed scope does not match", text: "Go back and type the scope exactly as shown." },
  "already-active": { title: "A standing policy is already active", text: "Revoke it on the discard policies page first. Nothing was changed." },
  "already-revoked": { title: "Already revoked", text: "This policy was revoked before. Nothing was changed." },
  "not-a-decider": { title: "Not allowed", text: "Your account does not decide in this scope. Ask the person who runs Groundnote for the right." },
  "not-a-person": { title: "Not allowed", text: "Only a person's own account attests or revokes. Sign in with yours." },
  internal: { title: "Something went wrong", text: "Nothing was changed. Try again, and report the reference below if it keeps happening." },
};

export function errorPage(error: ErrorView): Html {
  const known = error.text ?? ERROR_TEXT[error.code] ?? { title: "Request failed", text: "Nothing was changed." };
  const current = error.current?.match(/^rule\/(.+)@\d+$/)?.[1];
  const structure = error.current?.match(/^(?:entity|link)\/(([a-z][a-z0-9-]{1,39})-[el]\d{4,})/);
  const signIn =
    error.signIn === "dev-login"
      ? html`<p><a href="/approval/login">Sign in</a></p>`
      : error.signIn === "access"
        ? html`<p>Reload the page to sign in through your organisation's access page.</p>`
        : "";
  const body = html`<div class="notice"><h1>${known.title}</h1><p>${known.text}</p>
${error.issues.length === 0 ? "" : html`<ul>${error.issues.map((i) => html`<li>${i.path === "" ? "" : html`<strong>${i.path}</strong>: `}${i.message}</li>`)}</ul>`}
${error.message === undefined ? "" : html`<p class="code">${error.message}</p>`}
${signIn}
${current === undefined ? "" : html`<p><a href="${ruleHref(current)}">${error.code === "mandatory-exception" || error.code === "commitment-due" || error.code === "not-auto-adopted" ? "Open that rule" : error.code === "proposed-again" ? "Open the new proposal" : error.code === "corroborated" ? "Open the confirmed statement" : "View the current state"}</a></p>`}
${structure?.[1] === undefined || structure[2] === undefined ? "" : html`<p><a href="/approval/structure?scope=${encodeURIComponent(structure[2])}#${encodeURIComponent(structure[1])}">View the current state</a></p>`}
${error.again ?? ""}<p><a href="${error.back.href}">${error.back.text}</a></p>
<p class="code">Error ${error.status}: ${error.code}</p></div>`;
  return layout(known.title, null, body);
}
