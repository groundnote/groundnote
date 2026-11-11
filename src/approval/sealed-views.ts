import { html } from "hono/html";
import type { ListedSubject, SealedListing } from "./sealed-listing.js";
import { injectionNotice, when, type Html, type Viewer } from "./views.js";

/*
 * "Names of sealed subjects" on `/approval/structure` (architecture.md §16.4, §16.13 3c). Names and labels may come from
 * assistants: every interpolation is escaped by `hono/html`. No sealed value is read or shown, only kind and ref.
 */

const codePoint = (char: string): string => `U+${(char.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, "0")}`;

/**
 * The code points where two names differ, after their common start and end. Letters that look alike (a Cyrillic "а"
 * for a Latin "a") read the same on the page, so the difference is shown as code points (condition of the 3a review).
 */
export function differingCodePoints(now: string, other: string): { now: string[]; other: string[] } {
  const a = Array.from(now);
  const b = Array.from(other);
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let end = 0;
  while (end < a.length - start && end < b.length - start && a[a.length - 1 - end] === b[b.length - 1 - end]) end++;
  return { now: a.slice(start, a.length - end).map(codePoint), other: b.slice(start, b.length - end).map(codePoint) };
}

const points = (list: readonly string[]): Html => (list.length === 0 ? html`nothing` : html`<code>${list.join(" ")}</code>`);

function difference(what: string, other: string, name: string): Html | string {
  if (other === name) return "";
  const diff = differingCodePoints(name, other);
  return html`<p class="alert">The name now differs from ${what} “<span lang="">${other}</span>”: it has ${points(diff.now)} where ${what} has ${points(diff.other)}.</p>`;
}

function differences(s: ListedSubject): Html {
  const aliasesDiffer = s.confirmed !== null && JSON.stringify(s.confirmed.aliases) !== JSON.stringify(s.aliases);
  return html`${s.confirmed === null ? "" : difference("the confirmed name", s.confirmed.name, s.name)}
${s.labels.map((label) => difference("the name it was sealed under", label, s.name))}
${aliasesDiffer ? html`<p class="alert">The aliases differ from the confirmed ones (<span lang="">${s.confirmed?.aliases.join(", ") ?? ""}</span>).</p>` : ""}`;
}

function subjectForms(s: ListedSubject, viewer: Viewer): Html {
  const target = `entity/${s.id}@${String(s.version)}`;
  const fields = (verdict: string): Html =>
    html`<input type="hidden" name="target" value="${target}"><input type="hidden" name="verdict" value="${verdict}"><input type="hidden" name="csrf" value="${viewer.csrf}">`;
  return html`<div class="decide">
<form method="post" action="/v1/reviews">${fields("confirm")}
<label for="sc-${s.id}">Note for the history <span class="hint">Optional</span></label><input type="text" id="sc-${s.id}" name="reason" maxlength="1000">
<button type="submit">Confirm this name</button></form>
${s.revertable ? html`<form method="post" action="/v1/reviews">${fields("revert")}
<label for="sr-${s.id}">Why undo it? <span class="hint">Required</span></label><textarea id="sr-${s.id}" name="reason" maxlength="1000" required></textarea>
<button class="danger" type="submit">Revert to the state before</button></form>` : ""}
</div>`;
}

function subjectItem(s: ListedSubject, viewer: Viewer): Html {
  const given = s.givenBy === undefined ? html`unknown` : html`${viewer.grantLabel(s.givenBy.changedBy)}, ${when(s.givenBy.changedAt, viewer.zone)}`;
  return html`<article class="change" id="sealed-${s.id}" aria-labelledby="hs-${s.id}">
<div class="read"><span class="status status-proposed">Name not confirmed</span>
<h2 id="hs-${s.id}"><span lang="">${s.name}</span> <span class="meta">${s.type}</span></h2>
${s.unusualCharacters ? html`<p class="meta"><span class="pill-caution">Unusual characters: may imitate another name</span></p>` : ""}
<dl class="facts"><dt>Name now</dt><dd lang="">${s.name}</dd>
${s.aliases.length === 0 ? "" : html`<dt>Also called</dt><dd lang="">${s.aliases.join(", ")}</dd>`}
<dt>Confirmed name</dt><dd>${s.confirmed === null ? "none yet" : html`<span lang="">${s.confirmed.name}</span>`}</dd>
<dt>Name given by</dt><dd>${given}</dd>
<dt>Sealed entries</dt><dd><ul class="list">${s.entries.map((e) => html`<li>${e.kind} <code>${e.ref}</code></li>`)}</ul></dd></dl>
${differences(s)}
${injectionNotice("text an assistant may have written", [s.name, ...s.aliases, ...s.labels])}</div>
${subjectForms(s, viewer)}
</article>`;
}

/** The section of the structure page; empty when nothing is listed. A failed read says so: every item waits. */
export function sealedSection(viewer: Viewer, listing: SealedListing): Html {
  const head = html`<h2 id="sealed-h">Names of sealed subjects</h2>`;
  if (!listing.readable) {
    return html`<section aria-labelledby="sealed-h">${head}<p class="alert" role="alert">The subjects of sealed entries could not be read. Until they can, no entity below is preselected; reload the page to try again.</p></section>`;
  }
  if (listing.subjects.length === 0) return html``;
  return html`<section aria-labelledby="sealed-h">${head}
<p class="meta">Sealed entries belong to these entities. Confirm each name on its own: until then, bulk confirmations and moves leave the entity out. No sealed value is shown here.</p>
<div class="changes">${listing.subjects.map((s) => subjectItem(s, viewer))}</div></section>`;
}
