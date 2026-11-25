import { html } from "hono/html";
import type { MandatoryException, Mode } from "../config/approval.js";
import type { SignalId } from "../security/injection-signals.js";
import type {
  AutoAdoption,
  AutoData,
  AutoState,
  ClassificationView,
  ExceptionGroup,
  ExceptionProposal,
  ExceptionsData,
  SourceEventView,
  LargeMove,
  RetractView,
  RuleBrief,
  ScopeCounts,
  SecretFindingView,
} from "./policy-queries.js";
import { BULK_DECISION_PATH, BULK_MAX_RULES, BULK_REASON_MAX, BULK_REVOKE_PATH, isBulkHold, rejectableException } from "../decision/bulk.js";
import { sourceRef } from "../domain/ids.js";
import { redactLink } from "./redaction-views.js";
import type { OpenMoveRequest } from "../structure/pending.js";
import type { StructureAdoptionView } from "./policy-queries.js";
import { structureHref } from "./structure-views.js";
import { crumbs, day, hidden, layout, ruleHref, SIGNAL_LABEL, when, type Html, type Viewer } from "./views.js";

/*
 * The approval-mode pages (docs/approval-modes.md §10). Statements and quotes come from mails and
 * meetings and are escaped like everywhere else; a secret finding has no text to show at all.
 */

export const MODE_LABEL: Readonly<Record<Mode, string>> = {
  autonomous: "A, autonomous",
  classified: "B, classified",
  manual: "C, manual",
};

const EXCEPTION_LABEL: Readonly<Record<MandatoryException, string>> = {
  payment: "Payment details",
  secret: "Credentials",
  contradiction: "Contradicts a rule",
  "external-sensitive": "External sender, sensitive content",
  injection: "Reads like instructions to an assistant",
  "unchecked-quote": "Quote not checked against a source",
  uncertain: "The classification is uncertain",
  access: "Names credentials or access",
  "large-subtree": "Moves a large subtree",
  volume: "Unusually many entries from one source",
  "quality-gate": "The nightly quality run is red for this kind",
  "quote-support": "The quote may not carry the statement",
  "one-off": "Reads like an arrangement for once, not a lasting rule",
};

const STATE_LABEL: Readonly<Record<AutoState, string>> = {
  auto: "Auto-adopted, not reviewed by a person",
  retracted: "Retracted",
  revoked: "Revoked by a person",
  superseded: "Superseded by a later rule",
  "person-reviewed": "Reviewed by a person",
  "moved-to-review": "Moved back to review: its source changed",
};

function exceptionsHref(scope: string): string {
  return `/approval/exceptions?scope=${encodeURIComponent(scope)}`;
}

function autoHref(scope: string): string {
  return `/approval/auto?scope=${encodeURIComponent(scope)}`;
}

const listed = (items: readonly string[]): string => (items.length === 0 ? "none" : items.join(", "));

/** `<signal-id>@<field>` as the detector stored it, in words. */
function signal(entry: string): Html {
  const at = entry.indexOf("@");
  const id = at < 0 ? entry : entry.slice(0, at);
  const field = at < 0 ? "" : entry.slice(at + 1);
  const label = Object.hasOwn(SIGNAL_LABEL, id) ? SIGNAL_LABEL[id as SignalId] : id;
  return html`<li>${label} <code>${id}</code> in <code>${field}</code></li>`;
}

// ---------------------------------------------------------------- overview and rule page

/** The line `GET /approval` shows under each scope. */
export function scopePolicy(scope: string, counts: ScopeCounts): Html {
  return html`<p class="meta policy">Approval mode ${MODE_LABEL[counts.mode]}. <a href="${exceptionsHref(scope)}">Exceptions: ${counts.exceptions}</a> · <a href="${autoHref(scope)}">Auto-adopted today: ${counts.autoToday}, structure ${counts.structureToday}</a></p>`;
}

/** Every column of the rule's classification, on `GET /approval/rules/:id`. */
export function classificationSection(c: ClassificationView | null, zone: string): Html {
  if (c === null) {
    return html`<section aria-labelledby="classification"><h2 id="classification">Classification</h2><p class="meta">Unclassified: filed before approval modes existed.</p></section>`;
  }
  return html`<section aria-labelledby="classification"><h2 id="classification">Classification</h2>
<dl class="facts">
<dt>Outcome</dt><dd>${c.outcome === "auto" ? "Adopted by the policy" : "Waits for a person"}</dd>
<dt>Reasons</dt><dd>${listed(c.reasons)}</dd>
<dt>Basis</dt><dd><code>${c.basis}</code></dd>
<dt>Mode</dt><dd>${MODE_LABEL[c.mode]}</dd>
<dt>Ruleset</dt><dd><code>${c.ruleset}</code></dd>
<dt>Exceptions</dt><dd>${listed(c.exceptions)}</dd>
<dt>Classes</dt><dd>${listed(c.classes)}</dd>
<dt>Patterns</dt><dd>${listed(c.patterns)}</dd>
<dt>Injection detector</dt><dd>${listed(c.detector)}</dd>
<dt>Sender</dt><dd>${c.sender} (<code>${c.senderBasis}</code>)</dd>
<dt>Model</dt><dd>none</dd>
<dt>Version</dt><dd>${c.version}</dd>
<dt>Classified</dt><dd>${when(c.classifiedAt, zone)}</dd>
</dl></section>`;
}

// ---------------------------------------------------------------- exceptions page

function side(label: string, rule: Pick<RuleBrief, "id" | "statement" | "quote">): Html {
  return html`<article><h3>${label} <a href="${ruleHref(rule.id)}">${rule.id}</a></h3><p>${rule.statement}</p><p class="said" lang="">“${rule.quote}”</p></article>`;
}

function contradiction(p: ExceptionProposal): Html {
  const c = p.contradicts;
  if (c === null) return html``;
  const matched: [string, RuleBrief][] = [
    ...(c.supersedes === null ? [] : [["Would replace", c.supersedes] as [string, RuleBrief]]),
    ...c.overlap.map((r): [string, RuleBrief] => ["Overlaps", r]),
    ...c.duplicate.map((r): [string, RuleBrief] => ["Duplicates", r]),
  ];
  if (matched.length === 0) return html`<p class="meta">The rules it met at classification no longer match.</p>`;
  return html`${matched.map(([label, rule]) => html`<div class="compare">${side("Proposal", p)}${side(label, rule)}</div>`)}`;
}

/** The rule page opened from a group carries it, so "Confirm, next" and "Reject, next" stay in the group (D394). */
function groupRuleHref(id: string, exception: MandatoryException | null): string {
  const group = exception === null ? null : `exception:${exception}`;
  return group === null || rejectableException(group) === null ? ruleHref(id) : `${ruleHref(id)}?group=${encodeURIComponent(group)}`;
}

function exceptionItem(p: ExceptionProposal, exception: MandatoryException | null, zone: string): Html {
  const c = p.classification;
  if (c === null) return html``;
  const injection = c.exceptions.includes("injection") && c.detector.length > 0 ? html`<ul>${c.detector.map(signal)}</ul>` : "";
  return html`<li data-exceptions="${c.exceptions.join(" ")}"><a href="${groupRuleHref(p.id, exception)}">${p.statement}</a>
<p>${c.exceptions.map((e) => html`<span class="pill-caution">${EXCEPTION_LABEL[e]}</span> `)}</p>
${injection}
${c.exceptions.includes("contradiction") ? contradiction(p) : ""}
<dl class="facts">
<dt>Classes</dt><dd>${listed(c.classes)}</dd>
<dt>Patterns</dt><dd>${listed(c.patterns)}</dd>
<dt>Sender</dt><dd>${c.sender} (<code>${c.senderBasis}</code>)</dd>
<dt>Source</dt><dd>${p.sourceId}</dd>
<dt>Filed</dt><dd>${when(p.createdAt, zone)}</dd>
</dl></li>`;
}

function secretItem(scope: string, s: SecretFindingView, viewer: Viewer): Html {
  return html`<li data-finding="${s.id}"><p>${s.sourceId === null ? "No stored source" : html`Source ${s.sourceId}`}, ${when(s.foundAt, viewer.zone)}, filed by ${viewer.grantLabel(s.grantId)} via ${s.channel}.</p>
<p class="meta">Patterns (${s.ruleset}): ${listed(s.patterns)}. Nothing of the proposal was stored.</p>${s.sourceId === null ? "" : redactLink(viewer, scope, sourceRef(s.sourceId))}</li>`;
}

function pathText(names: readonly string[] | null): string {
  return names === null || names.length === 0 ? "top level" : names.join(" › ");
}

function largeMoveItem(scope: string, m: LargeMove, viewer: Viewer): Html {
  return html`<li data-entity="${m.id}"><a href="${structureHref(scope, m.id)}">${m.name}</a> <span class="pill-caution">${EXCEPTION_LABEL["large-subtree"]}: ${m.subtreeSize} entities</span>
<p class="meta">${m.type}, moved ${when(m.changedAt, viewer.zone)}: ${pathText(m.pathBefore)} → ${pathText(m.pathAfter)}</p></li>`;
}

function moveRequestItem(scope: string, r: OpenMoveRequest, viewer: Viewer): Html {
  return html`<li data-request="${r.id}"><a href="${structureHref(scope, r.id)}">${r.name}</a> <span class="pill-caution">Move request: ${r.subtreeSize} entities</span>
<p class="meta">Requested ${when(r.requestedAt, viewer.zone)}, not moved yet: ${pathText(r.pathBefore)} → ${pathText(r.pathAfter)}</p></li>`;
}

/** What a proposal held by `open-conflict` disagrees with, side by side (#404, row 2b). */
function opposition(p: ExceptionProposal): Html {
  const o = p.opposed;
  if (o === null) return html``;
  const more = o.more ? html`<p class="meta">More statements disagree than were read.</p>` : html``;
  if (o.rules.length === 0 && !o.more) return html`<p class="meta">The statements it disagreed with no longer do.</p>`;
  return html`${o.rules.map((rule) => html`<div class="compare">${side("Proposal", p)}${side("Disagrees", rule)}</div>`)}${more}`;
}

function otherItem(p: ExceptionProposal): Html {
  const why = p.classification === null ? "unclassified" : listed(p.classification.reasons);
  const basis = p.classification === null || p.classification.reasons.includes(p.classification.basis) ? "" : html` (<code>${p.classification.basis}</code>)`;
  return html`<li><a href="${ruleHref(p.id)}">${p.statement}</a><p class="meta">Waits because: ${why}${basis}</p>${opposition(p)}</li>`;
}

function limitBanner(data: ExceptionsData, viewer: Viewer): Html {
  const limit = data.dailyLimit;
  if (limit === null) return html``;
  const at = limit.reachedAt === null ? html`` : html` at ${when(limit.reachedAt, viewer.zone)} (${viewer.zone})`;
  return html`<p class="alert banner" role="status">The daily limit of ${limit.max} automatic adoptions was reached today${at}. Until tomorrow every new proposal waits for a person.</p>`;
}

/** docs/feeders.md §16.2. Jamie tells deleted from no longer shared in no answer (§2.1, Q2), so the notice names both. */
function sourceEventItem(event: SourceEventView, zone: string): Html {
  const source = html`<code>${event.sourceId}</code>`;
  const at = when(event.at, zone);
  switch (event.kind) {
    case "deleted-upstream": {
      const resting = event.rules === 1 ? "1 rule rests on it" : `${String(event.rules)} rules rest on it`;
      return html`<li data-source-event="${event.kind}">${source} is deleted or no longer accessible at the provider.<p class="meta">${at}. ${resting}. Nothing was removed; use redaction to remove.</p></li>`;
    }
    case "restored-upstream":
      return html`<li data-source-event="${event.kind}">${source} is available at the provider again.<p class="meta">${at}.</p></li>`;
    case "foreign-copy":
      return html`<li data-source-event="${event.kind}">${source} was stored by another writer as well; that copy has no effect on knowledge.<p class="meta">${at}, by <code>${event.actor}</code>.</p></li>`;
    case "link-unresolved":
      return html`<li data-source-event="${event.kind}">The speaker of <a href="${ruleHref(event.ruleId)}">${event.ruleId}</a> changed and no person could be linked.<p class="meta">${at}.</p></li>`;
  }
}

function section(id: string, title: string, items: readonly Html[], empty: string, after: Html = html``, before: Html = html``): Html {
  return html`<section aria-labelledby="${id}"><h2 id="${id}">${title}</h2>${before}${
    items.length === 0 ? html`<p class="empty">${empty}</p>` : html`<ul class="list">${items}</ul>`
  }${after}</section>`;
}

/**
 * Today's adoptions without a person on the exceptions page (practice test 2, Q5): a person who worked
 * through the exceptions sees here what the policy took on its own and can revoke it in place.
 */
function todayItem(a: AutoAdoption, viewer: Viewer): Html {
  return html`<li data-state="${a.state}"><a href="${ruleHref(a.id)}">${a.statement}</a>
<p class="said" lang="">“${a.quote}”</p>
<p class="meta">Adopted ${when(a.decidedAt, viewer.zone)}, basis <code>${a.basis}</code>.</p>
${revokeForm(a, viewer)}</li>`;
}

function holdLabel(hold: string): string {
  if (hold === "mode-manual") return "mode C, manual";
  if (hold === "daily-limit") return "the daily limit";
  return `the class ${hold.slice("class-review:".length)}, set to review`;
}

function confirmText(shown: number, held: number): string {
  if (shown < held) return `Confirm ${String(shown)}`;
  return shown === 1 ? "Confirm this one" : shown === 2 ? "Confirm both" : `Confirm these ${String(shown)}`;
}

/**
 * One form per hold a person may confirm as a whole (practice test 2, Q9): every open proposal held only
 * for that reason, never one with a mandatory exception. The route confirms all of them or none.
 */
function bulkForms(scope: string, others: readonly ExceptionProposal[], viewer: Viewer): Html {
  const groups = new Map<string, ExceptionProposal[]>();
  for (const p of others) {
    const basis = p.classification?.basis;
    if (basis === undefined || p.classification?.outcome !== "review" || !isBulkHold(basis)) continue;
    groups.set(basis, [...(groups.get(basis) ?? []), p]);
  }
  return html`${[...groups].map(([hold, held], index) => {
    const shown = held.slice(0, BULK_MAX_RULES);
    const id = `bulk-${String(index)}`;
    const first = shown.length < held.length ? ` This confirms the first ${String(shown.length)}.` : "";
    return html`<form class="bulk" method="post" action="${BULK_DECISION_PATH}"><input type="hidden" name="scope" value="${scope}"><input type="hidden" name="hold" value="${hold}"><input type="hidden" name="csrf" value="${viewer.csrf}">
${shown.map((p) => html`<input type="hidden" name="rule" value="${p.id}@${String(p.version)}">`)}
<p class="meta" id="${id}">${String(held.length)} held for ${holdLabel(hold)}.${first} ${shown.length === 1 ? "Confirming accepts it as it stands." : "Confirming accepts each of them as it stands."}</p>
<button type="submit" aria-describedby="${id}">${confirmText(shown.length, held.length)}</button></form>`;
  })}`;
}

const hasDueDate = (p: ExceptionProposal): boolean => p.kind === "commitment" && p.due !== null && p.due !== "none";

function rejectText(shown: number, eligible: number, kept: number): string {
  if (kept > 0) return `Reject ${String(shown)}, ${kept === 1 ? "1 commitment with a due date stays" : `${String(kept)} commitments with a due date stay`}`;
  if (shown < eligible) return `Reject ${String(shown)}`;
  return shown === 1 ? "Reject this one" : `Reject all ${String(shown)}`;
}

/**
 * The reject form of one group (P3, D392): every proposal held by this first exception, except
 * commitments with a due date, which stay for their own decision. Rejecting never adopts (invariant 12).
 */
function rejectForm(scope: string, exception: MandatoryException, held: readonly ExceptionProposal[], viewer: Viewer): Html {
  const kept = held.filter(hasDueDate).length;
  const eligible = held.filter((p) => !hasDueDate(p) && p.classification?.outcome === "review");
  if (eligible.length === 0) return kept === 0 ? html`` : html`<p class="meta">Commitments with a due date are decided one by one.</p>`;
  const shown = eligible.slice(0, BULK_MAX_RULES);
  const id = `reason-${exception}`;
  const first = shown.length < eligible.length ? ` This rejects the first ${String(shown.length)}.` : "";
  const warning = exception === "payment" ? html`<p class="alert">Payment details can be a real new bank account. Look at each before rejecting them together.</p>` : "";
  return html`<form class="bulk" method="post" action="${BULK_DECISION_PATH}"><input type="hidden" name="decision" value="reject"><input type="hidden" name="scope" value="${scope}"><input type="hidden" name="hold" value="exception:${exception}"><input type="hidden" name="csrf" value="${viewer.csrf}">
${shown.map((p) => html`<input type="hidden" name="rule" value="${p.id}@${String(p.version)}">`)}
${warning}<label for="${id}">Why reject them? <span class="hint">Required. Shown next to similar proposals later.</span></label><textarea id="${id}" name="reason" maxlength="${String(BULK_REASON_MAX)}" required></textarea>
<p class="meta" id="${id}-what">Rejecting adopts nothing; each gets its own rejection with this reason.${first}</p>
<button type="submit" aria-describedby="${id}-what">${rejectText(shown.length, eligible.length, kept)}</button></form>`;
}

function exceptionGroup(scope: string, group: ExceptionGroup, viewer: Viewer): Html {
  const id = group.exception === null ? "exception-other" : `exception-${group.exception}`;
  const title = group.exception === null ? "Held after a source change" : EXCEPTION_LABEL[group.exception];
  return html`<div class="group" id="${id}"><h3 id="${id}-title">${title} <span class="meta">${String(group.proposals.length)}</span></h3>
<ul class="list">${group.proposals.map((p) => exceptionItem(p, group.exception, viewer.zone))}</ul>${group.exception === null ? "" : rejectForm(scope, group.exception, group.proposals, viewer)}</div>`;
}

function mandatorySection(scope: string, groups: readonly ExceptionGroup[], viewer: Viewer): Html {
  return html`<section aria-labelledby="mandatory"><h2 id="mandatory">Mandatory exceptions</h2>${
    groups.length === 0 ? html`<p class="empty">No open proposal has a mandatory exception.</p>` : groups.map((g) => exceptionGroup(scope, g, viewer))
  }</section>`;
}

export function exceptionsPage(viewer: Viewer, scope: string, data: ExceptionsData, today: readonly AutoAdoption[]): Html {
  const body = html`${crumbs([{ href: "/approval", text: "Open proposals" }, { href: null, text: `Exceptions in ${scope}` }])}
${limitBanner(data, viewer)}
<div class="claim"><h1>Exceptions in ${scope}</h1>
<p class="meta">Approval mode ${MODE_LABEL[data.mode]}. These need a person in every mode. <a href="${autoHref(scope)}">Auto-adopted rules</a></p></div>
${mandatorySection(scope, data.mandatory, viewer)}
${section("secrets", "Secret findings", data.secrets.map((s) => secretItem(scope, s, viewer)), "No proposal carried credentials.")}
${section("large-subtree", `Moves of more than ${String(data.subtreeMaxNodes)} entities`, [...data.moveRequests.map((r) => moveRequestItem(scope, r, viewer)), ...data.largeMoves.map((m) => largeMoveItem(scope, m, viewer))], "No pending move of a large subtree.")}
${section("source-events", "Source events", data.sourceEvents.map((e) => sourceEventItem(e, viewer.zone)), "Nothing happened to a source at its provider.")}
${section("others", "Other open proposals", data.others.map(otherItem), "No other open proposals.", bulkForms(scope, data.others, viewer))}
${section("auto-today", "Adopted without a person today", today.map((a) => todayItem(a, viewer)), "Nothing was adopted without a person today.")}`;
  return layout(`Exceptions in ${scope}`, viewer, body);
}

// ---------------------------------------------------------------- auto-adopted list

/** An adoption the policy made that still stands as it made it: the one a person can revoke. */
export function standsAuto(a: AutoAdoption): boolean {
  return a.state === "auto" && a.current.status === "confirmed";
}

function revokeForm(a: AutoAdoption, viewer: Viewer): Html {
  if (!standsAuto(a)) return html``;
  const id = `${a.id}-revoke`;
  return html`<details class="revoke"><summary>Revoke this rule</summary><form method="post" action="/v1/rules/${encodeURIComponent(a.id)}/decision">${hidden("revoke", a.current, viewer)}
<label for="${id}-until">No longer valid from</label><input type="date" id="${id}-until" name="valid_until" value="${viewer.today}" min="${a.current.validFrom}" required>
<label for="${id}-reason">Why revoke it? <span class="hint">Required</span></label><textarea id="${id}-reason" name="reason" maxlength="1000" required></textarea>
<button class="danger" type="submit">Revoke rule</button></form></details>`;
}

/** The rules a person can check for the bulk revoke (D478): the adoptions that stand, each rule once at its newest adoption. */
function revocable(adoptions: readonly AutoAdoption[]): AutoAdoption[] {
  const seen = new Set<string>();
  return adoptions.filter((a) => {
    if (!standsAuto(a) || seen.has(a.id)) return false;
    seen.add(a.id);
    return true;
  });
}

/** What the bulk revoke names of a rule: its current version, as the single revoke form does. */
const pickRef = (a: AutoAdoption): string => `${a.id}@${String(a.current.version)}`;

/** The checkbox of one rule; it belongs to the form below the list, since each item already holds its own revoke form. */
function pickBox(a: AutoAdoption, picked: ReadonlySet<string>): Html {
  const ref = pickRef(a);
  // The name of the box is its text and the statement above it, so that each box has a name of its own.
  return html`<label class="check"><input type="checkbox" name="rule" value="${ref}" form="pick-revoke" aria-labelledby="${a.id}-pick ${a.id}-statement"${picked.has(ref) ? html` checked` : ""}> <span id="${a.id}-pick">Select to revoke with others</span></label>`;
}

/** The rules selected for the bulk revoke (D478), kept with the typed reason while a person goes between the steps. */
export interface BulkSelection {
  scope: string;
  since: string;
  picked: readonly string[];
  reason: string;
}

function selectionFields(of: Pick<BulkSelection, "scope" | "since">, viewer: Viewer): Html {
  return html`<input type="hidden" name="scope" value="${of.scope}"><input type="hidden" name="since" value="${of.since}"><input type="hidden" name="csrf" value="${viewer.csrf}">`;
}

/** The first step: a page cannot count checkboxes without a script, so the next page names the count on its button. */
function pickForm(of: Omit<BulkSelection, "picked">, viewer: Viewer): Html {
  return html`<form id="pick-revoke" class="bulk" method="post" action="/approval/auto">${selectionFields(of, viewer)}${of.reason === "" ? "" : html`<input type="hidden" name="reason" value="${of.reason}">`}
<p class="meta" id="pick-revoke-what">The next step shows the selected rules and asks for the reason; nothing is revoked yet.</p>
<button type="submit" aria-describedby="pick-revoke-what">Continue with the selected rules</button></form>`;
}

function revokeText(n: number): string {
  return n === 1 ? "Revoke 1 rule" : `Revoke ${String(n)} rules`;
}

/** The selected rules that are not among the chosen ones, by name where the list knows them. */
function leftOutNote(refs: readonly string[], data: AutoData): Html {
  if (refs.length === 0) return html``;
  const one = refs.length === 1;
  const names = refs.map((ref) => {
    const id = ref.slice(0, ref.lastIndexOf("@"));
    const known = data.adoptions.find((a) => a.id === id);
    return known === undefined ? html`<li><code>${id}</code></li>` : html`<li><a href="${ruleHref(id)}">${known.statement}</a></li>`;
  });
  return html`<div class="alert left-out" role="note"><p>${one ? "1 selected rule is left out: it changed since, no longer stands as adopted or is not in this list. It stays as it is." : `${String(refs.length)} selected rules are left out: they changed since, no longer stand as adopted or are not in this list. They stay as they are.`}</p>
<ul class="list">${names}</ul></div>`;
}

/**
 * The second step of the bulk revoke (D478), a page without the list, so what it shows is exactly what its button
 * sends: the selected rules that still stand as adopted. The route revokes each through the same decision as its
 * own revoke form, or none. "Change the selection" goes back with the selection and the typed reason.
 */
export function bulkRevokePage(viewer: Viewer, data: AutoData, selection: BulkSelection): Html {
  const { scope, since } = selection;
  const picked = new Set(selection.picked);
  const chosen = revocable(data.adoptions).filter((a) => picked.has(pickRef(a)));
  const ids = new Set(chosen.map((a) => a.id));
  const left = selection.picked.filter((ref) => !ids.has(ref.slice(0, ref.lastIndexOf("@"))));
  const n = chosen.length;
  const title = n === 0 ? `No rule to revoke in ${scope}` : `${revokeText(n)} in ${scope}`;
  const back = html`<button class="quiet" type="submit" name="step" value="select" formaction="/approval/auto" formnovalidate>Change the selection</button>`;
  const kept = n === 0 ? selection.picked : chosen.map(pickRef);
  const rules = kept.map((ref) => html`<input type="hidden" name="rule" value="${ref}">`);
  const form =
    n === 0
      ? html`<form class="bulk revoke-all" method="post" action="/approval/auto">${selectionFields(selection, viewer)}${rules}<input type="hidden" name="reason" value="${selection.reason}">${back}</form>`
      : html`<ul class="list">${chosen.map((a) => html`<li><a href="${ruleHref(a.id)}">${a.statement}</a></li>`)}</ul>
<form class="bulk revoke-all" method="post" action="${BULK_REVOKE_PATH}">${selectionFields(selection, viewer)}${rules}
<label for="bulk-revoke-reason">Why revoke ${n === 1 ? "it" : "them"}? <span class="hint">Required</span></label><textarea id="bulk-revoke-reason" name="reason" maxlength="${String(BULK_REASON_MAX)}" required>${selection.reason}</textarea>
<p class="meta" id="bulk-revoke-what">${
          n === 1
            ? "It ends today, or on the day it starts if that is later. If it changed meanwhile, it is not revoked."
            : "Each gets its own revocation with this reason and ends today, or on the day it starts if that is later. If one of them changed meanwhile, none is revoked."
        }</p>
<button class="danger" type="submit" aria-describedby="bulk-revoke-what">${revokeText(n)}</button>
<p>${back}</p></form>`;
  const body = html`${crumbs([{ href: "/approval", text: "Open proposals" }, { href: `${autoHref(scope)}&since=${since}`, text: `Auto-adopted in ${scope}` }, { href: null, text: n === 0 ? "No rule to revoke" : revokeText(n) }])}
<div class="claim"><h1>${title}</h1></div>
${leftOutNote(left, data)}${form}`;
  return layout(title, viewer, body);
}

/** On a refused bulk revoke: back to its second step, with the selection and the typed reason. */
export function selectionAgain(viewer: Viewer, selection: BulkSelection): Html {
  return html`<form method="post" action="/approval/auto">${selectionFields(selection, viewer)}${selection.picked.map((ref) => html`<input type="hidden" name="rule" value="${ref}">`)}<input type="hidden" name="reason" value="${selection.reason}">
<button type="submit">Show the selected rules again</button></form>`;
}

function pickHint(): Html {
  return html`<p class="meta">Select rules to revoke several with one reason, at most ${String(BULK_MAX_RULES)} at once; the button is below the list.</p>`;
}

/** Why the first step is shown again: nothing selected, or more than one call takes. */
function pickNotice(n: number): Html {
  const over = n - BULK_MAX_RULES;
  const text = n === 0 ? "No rule was selected. Select at least one below, then continue." : `${String(n)} rules were selected, at most ${String(BULK_MAX_RULES)} can be revoked at once. Deselect ${over === 1 ? "1 rule" : `${String(over)} rules`} below, then continue.`;
  return html`<p class="alert left-out" role="alert">${text} <a href="#adopted">To the list</a></p>`;
}

function adoptionItem(a: AutoAdoption, viewer: Viewer, pick: Html | null): Html {
  const statement = html`<a href="${ruleHref(a.id)}">${a.statement}</a>`;
  return html`<li data-state="${a.state}">${pick === null ? statement : html`<span id="${a.id}-statement">${statement}</span>`}
<p class="said" lang="">“${a.quote}”</p>
<p class="meta"><span class="status">${STATE_LABEL[a.state]}</span>. Adopted as version ${a.version} on ${when(a.decidedAt, viewer.zone)}, source ${a.sourceId}, mode ${MODE_LABEL[a.mode]}, basis <code>${a.basis}</code>, ruleset <code>${a.ruleset}</code>.${
    a.sampled ? html` <strong class="sampled">Drawn for the weekly sample</strong>, judge it on the requests page.` : html``
  }</p>
${pick ?? ""}${revokeForm(a, viewer)}</li>`;
}

function retractItem(r: RetractView, viewer: Viewer): Html {
  const by = r.identity ?? viewer.grantLabel(r.decidedBy);
  return html`<li><a href="${ruleHref(r.id)}">${r.statement}</a><p class="meta">Retracted version ${r.version} by ${by} on ${when(r.decidedAt, viewer.zone)}. Reason: ${r.reason}</p></li>`;
}

const STRUCTURE_STATE: Readonly<Record<StructureAdoptionView["state"], string>> = {
  auto: "Adopted, no person looked",
  "person-confirmed": "Confirmed by a person",
  reverted: "Reverted",
  rejected: "Rejected",
  archived: "Archived",
};

function structureRetract(a: StructureAdoptionView, viewer: Viewer): Html {
  const id = `s-${a.target.replace(/[^a-z0-9-]/gi, "-")}`;
  const field = (name: string, value: string): Html => html`<input type="hidden" name="${name}" value="${value}">`;
  if (a.retract !== null) {
    return html`<form method="post" action="/v1/reviews">${field("target", a.retract.target)}${field("verdict", a.retract.verdict)}${field("csrf", viewer.csrf)}
<label for="${id}">Why take it back? <span class="hint">Required</span></label><textarea id="${id}" name="reason" maxlength="1000" required></textarea>
<button class="danger" type="submit">${a.kind === "link" ? "Reject link" : (a.later ?? 0) > 0 ? `Take back this and ${String(a.later)} later` : "Take back"}</button></form>`;
  }
  if (a.archive === null) return html``;
  return html`<form method="post" action="/v1/entities/${encodeURIComponent(a.archive.id)}/archive">${field("version", String(a.archive.version))}${field("csrf", viewer.csrf)}
<label for="${id}">Why archive it? <span class="hint">Required</span></label><textarea id="${id}" name="reason" maxlength="1000" required></textarea>
<button class="danger" type="submit">Archive entity</button></form>`;
}

function structureAdoptionItem(a: StructureAdoptionView, viewer: Viewer): Html {
  return html`<li data-state="${a.state}"><span lang="">${a.text}</span>
<p class="meta"><span class="status">${STRUCTURE_STATE[a.state]}</span>. Adopted ${when(a.decidedAt, viewer.zone)}, mode ${MODE_LABEL[a.mode]}, basis <code>${a.basis}</code>.</p>
${structureRetract(a, viewer)}</li>`;
}

/** D478: the selection to go on from, whether its step was refused, and the stored bulk revoke the address names. */
export interface AutoRevoke {
  selection: BulkSelection | null;
  refused: boolean;
  revoked: { count: number; at: string } | null;
}

export function autoPage(viewer: Viewer, scope: string, data: AutoData, structure: readonly StructureAdoptionView[] = [], revoke: AutoRevoke = { selection: null, refused: false, revoked: null }): Html {
  const open = revocable(data.adoptions);
  const picked = new Set(revoke.selection?.picked ?? []);
  const boxes = new Map(open.map((a) => [a, pickBox(a, picked)]));
  const done = revoke.revoked === null ? "" : html`<div class="done" role="status"><p><strong>You revoked ${revoke.revoked.count === 1 ? "1 rule" : `${String(revoke.revoked.count)} rules`} on ${when(revoke.revoked.at, viewer.zone)}.</strong> ${revoke.revoked.count === 1 ? "It has" : "Each has"} its own revocation with your reason.</p></div>`;
  const body = html`${crumbs([{ href: "/approval", text: "Open proposals" }, { href: null, text: `Auto-adopted in ${scope}` }])}
${done}<div class="claim"><h1>Auto-adopted in ${scope}</h1>
<p class="meta">Rules the policy adopted without a person since ${day(data.since)}, newest first. <a href="${exceptionsHref(scope)}">Exceptions</a></p>
<form method="get" action="/approval/auto"><input type="hidden" name="scope" value="${scope}"><label for="since">Since</label><input type="date" id="since" name="since" value="${data.since}" required><button class="quiet" type="submit">Show</button></form></div>
${revoke.refused ? pickNotice(picked.size) : ""}
${section("adopted", "Adopted", data.adoptions.map((a) => adoptionItem(a, viewer, boxes.get(a) ?? null)), "Nothing was adopted automatically in this period.", open.length === 0 ? html`` : pickForm({ scope, since: data.since, reason: revoke.selection?.reason ?? "" }, viewer), open.length === 0 ? html`` : pickHint())}
${section("retracts", "Retracted in this period", data.retracts.map((r) => retractItem(r, viewer)), "Nothing was retracted in this period.")}
${section("structure", "Adopted structure", structure.map((a) => structureAdoptionItem(a, viewer)), "No structure was adopted automatically in this period.")}`;
  return layout(`Auto-adopted in ${scope}`, viewer, body);
}
