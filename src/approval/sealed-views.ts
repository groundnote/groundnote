import { html } from "hono/html";
import { skeleton } from "../text/skeleton.js";
import type { ListedSubject, SealedListing } from "./sealed-listing.js";
import { injectionNotice, when, type Html, type Viewer } from "./views.js";

/*
 * "Names of sealed subjects" on `/approval/structure` (architecture.md §16.4, §16.13 3c). Names, aliases and labels may
 * come from assistants: every interpolation is escaped by `hono/html` and isolated in `<bdi>`, so a right-to-left
 * character cannot turn the text around it. No sealed value is read or shown, only kind and ref.
 */

const codePoint = (char: string): string => `U+${(char.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, "0")}`;

/** Scripts a person knows by name; a letter of any other script is "other". */
const SCRIPTS: readonly (readonly [string, RegExp])[] = [
  ["Latin", /\p{Script=Latin}/u],
  ["Cyrillic", /\p{Script=Cyrillic}/u],
  ["Greek", /\p{Script=Greek}/u],
  ["Armenian", /\p{Script=Armenian}/u],
  ["Georgian", /\p{Script=Georgian}/u],
  ["Cherokee", /\p{Script=Cherokee}/u],
  ["Hebrew", /\p{Script=Hebrew}/u],
  ["Arabic", /\p{Script=Arabic}/u],
  ["Han", /\p{Script=Han}/u],
  ["Hiragana", /\p{Script=Hiragana}/u],
  ["Katakana", /\p{Script=Katakana}/u],
  ["Hangul", /\p{Script=Hangul}/u],
  ["digit or sign", /\p{Script=Common}/u],
];

export function scriptOf(char: string): string {
  return SCRIPTS.find(([, pattern]) => pattern.test(char))?.[0] ?? "other";
}

/** One place where two names differ: `at` counts letters (code points) of the name now from 0. */
export interface NameChange {
  at: number;
  now: string[];
  other: string[];
}

/**
 * Where two names differ, after their common start and end. Of a stretch of equal length each differing letter is a
 * change of its own, so a Cyrillic "А" for a Latin "A" is named with its position (condition of the 3a review).
 */
export function nameChanges(now: string, other: string): NameChange[] {
  const a = Array.from(now);
  const b = Array.from(other);
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let end = 0;
  while (end < a.length - start && end < b.length - start && a[a.length - 1 - end] === b[b.length - 1 - end]) end++;
  const midA = a.slice(start, a.length - end);
  const midB = b.slice(start, b.length - end);
  if (midA.length !== midB.length) return [{ at: start, now: midA, other: midB }];
  return midA.flatMap((char, i) => {
    const was = midB[i];
    return was === undefined || was === char ? [] : [{ at: start + i, now: [char], other: [was] }];
  });
}

const glyph = (char: string): Html => html`${scriptOf(char)} <bdi>${char}</bdi> (<code>${codePoint(char)}</code>)`;

const glyphs = (chars: readonly string[]): Html => (chars.length === 0 ? html`nothing` : html`${chars.map((c, i) => html`${i === 0 ? "" : ", "}${glyph(c)}`)}`);

function changeText(change: NameChange, what: Html | string): Html {
  if (change.now.length === 0) {
    const where = change.at === 0 ? "at the start" : `after letter ${String(change.at)}`;
    return html`${where} the name now has nothing, ${what} has ${glyphs(change.other)}`;
  }
  const where = change.now.length === 1 ? `letter ${String(change.at + 1)} is` : `letters ${String(change.at + 1)}–${String(change.at + change.now.length)} are`;
  return html`${where} ${glyphs(change.now)}, ${what} has ${glyphs(change.other)}`;
}

/** One warning: a person reads which letter differs, in which script, and the code points, never only "differs". */
function warning(subject: Html | string, now: string, other: string, what: Html | string): Html[] {
  if (now === other) return [];
  const lead = skeleton(now) === skeleton(other) ? "Looks the same but is a different name" : "A different name";
  const changes = nameChanges(now, other);
  return [html`<p>${subject}${lead}: ${changes.map((c, i) => html`${i === 0 ? "" : "; "}${changeText(c, what)}`)}. Confirm only if that is intended.</p>`];
}

const quoted = (text: string): Html => html`“<bdi>${text}</bdi>”`;

/**
 * Which new alias replaced which confirmed one: first those that look the same (equal `skeleton()`), the homoglyph
 * case, then the rest in order when as many came as went. Whatever stays unpaired is named as new or gone.
 */
export function pairAliases(added: readonly string[], removed: readonly string[]): [string, string][] {
  const pairs: [string, string][] = [];
  const left = [...removed];
  const rest: string[] = [];
  for (const alias of added) {
    const at = left.findIndex((was) => skeleton(was) === skeleton(alias));
    const twin = at === -1 ? undefined : left.splice(at, 1)[0];
    if (twin === undefined) rest.push(alias);
    else pairs.push([alias, twin]);
  }
  if (rest.length !== left.length) return pairs;
  return [...pairs, ...rest.flatMap((alias, i): [string, string][] => (left[i] === undefined ? [] : [[alias, left[i]]]))];
}

/** The aliases added and removed since the confirmed name, and which new alias replaced which confirmed one. */
function aliasChanges(s: ListedSubject): { added: string[]; removed: string[]; pairs: [string, string][] } {
  const confirmed = s.confirmed?.aliases ?? [];
  const added = s.confirmed === null ? [] : s.aliases.filter((alias) => !confirmed.includes(alias));
  const removed = confirmed.filter((alias) => !s.aliases.includes(alias));
  return { added, removed, pairs: pairAliases(added, removed) };
}

function aliasWarnings(s: ListedSubject): Html[] {
  if (s.confirmed === null) return [];
  const { added, removed, pairs } = aliasChanges(s);
  if (added.length === 0 && removed.length === 0) {
    return JSON.stringify(s.confirmed.aliases) === JSON.stringify(s.aliases) ? [] : [html`<p>The aliases are in another order than when the name was confirmed.</p>`];
  }
  const paired = new Set(pairs.flatMap(([now, was]) => [now, was]));
  return [
    ...pairs.flatMap(([now, was]) => warning(html`Alias ${quoted(now)}: `, now, was, html`the confirmed alias ${quoted(was)}`)),
    ...added.filter((alias) => !paired.has(alias)).map((alias) => html`<p>The alias ${quoted(alias)} is new since the name was confirmed.</p>`),
    ...removed.filter((alias) => !paired.has(alias)).map((alias) => html`<p>The confirmed alias ${quoted(alias)} is gone.</p>`),
  ];
}

/** Every difference in one block; a label equal to the confirmed name is covered by the confirmed name's warning. */
function checkThisName(s: ListedSubject): Html | string {
  const confirmed = s.confirmed?.name;
  const warnings = [
    ...(confirmed === undefined ? [] : warning("", s.name, confirmed, "the confirmed name")),
    ...s.labels.filter((label) => label !== confirmed).flatMap((label) => warning("", s.name, label, html`the name it was sealed under ${quoted(label)}`)),
    ...aliasWarnings(s),
  ];
  return warnings.length === 0 ? "" : html`<div class="alert check-name" role="note"><p><strong>Check this name</strong></p>${warnings}</div>`;
}

/** A name or alias with the letters marked where it differs from `other`. */
function marked(text: string, other: string | undefined): Html {
  if (other === undefined || other === text) return html`<bdi>${text}</bdi>`;
  const hit = new Set(nameChanges(text, other).flatMap((c) => c.now.map((_, i) => c.at + i)));
  const runs: { marked: boolean; text: string }[] = [];
  Array.from(text).forEach((char, i) => {
    const last = runs.at(-1);
    if (last?.marked === hit.has(i)) last.text += char;
    else runs.push({ marked: hit.has(i), text: char });
  });
  return html`<bdi>${runs.map((run) => (run.marked ? html`<mark>${run.text}</mark>` : run.text))}</bdi>`;
}

/** The name now, marked against the confirmed name, else against the first differing label. */
function markedName(s: ListedSubject): Html {
  return marked(s.name, s.confirmed?.name ?? s.labels.find((label) => label !== s.name));
}

/** The aliases now, each marked against the confirmed alias it replaced (as the warnings pair them). */
function markedAliases(s: ListedSubject): Html {
  const was = new Map(aliasChanges(s).pairs);
  return html`${s.aliases.map((alias, i) => html`${i === 0 ? "" : ", "}${marked(alias, was.get(alias))}`)}`;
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
<button class="danger" type="submit">${s.revertArchives ? "Revert: archive the new entity" : "Revert to the state before"}</button></form>` : ""}
</div>`;
}

function subjectItem(s: ListedSubject, viewer: Viewer): Html {
  const given = s.givenBy === undefined ? html`unknown` : html`${viewer.grantLabel(s.givenBy.changedBy)}, ${when(s.givenBy.changedAt, viewer.zone)}`;
  return html`<article class="change" id="sealed-${s.id}" aria-labelledby="hs-${s.id}">
<div class="read"><span class="status status-proposed">${s.confirmed === null ? "Name not confirmed" : "Name changed since confirmed"}</span>
<h3 id="hs-${s.id}"><bdi lang="">${s.name}</bdi> <span class="meta">${s.type}</span></h3>
${checkThisName(s)}
${s.unusualCharacters ? html`<p class="meta"><span class="pill-caution">Unusual characters: may imitate another name</span></p>` : ""}
<dl class="facts"><dt>Name now</dt><dd lang="">${markedName(s)}</dd>
${s.aliases.length === 0 ? "" : html`<dt>Also called</dt><dd lang="">${markedAliases(s)}</dd>`}
<dt>Confirmed name</dt><dd>${s.confirmed === null ? "none yet" : html`<bdi lang="">${s.confirmed.name}</bdi>`}</dd>
<dt>Name given by</dt><dd>${given}</dd>
<dt>Sealed entries</dt><dd><ul class="list refs">${s.entries.map((e) => html`<li>${e.kind} <code>${e.ref}</code></li>`)}</ul></dd></dl>
${injectionNotice("text an assistant may have written", [s.name, ...s.aliases, ...s.labels])}</div>
${subjectForms(s, viewer)}
</article>`;
}

/** The section of the structure page; empty when nothing is listed. A failed read says so: every item waits. */
export function sealedSection(viewer: Viewer, listing: SealedListing): Html {
  const head = html`<h2 id="sealed-h">Names of sealed subjects</h2>`;
  if (!listing.readable) {
    return html`<section aria-labelledby="sealed-h">${head}<p class="alert" role="alert">The subjects of sealed entries could not be read. Until they can, no entity below is preselected; reload the page to try again. If this stays, tell the operator.</p></section>`;
  }
  if (listing.subjects.length === 0) return html``;
  return html`<section aria-labelledby="sealed-h">${head}
<p class="meta">Sealed entries belong to these entities. Confirm each name on its own: until then, bulk confirmations and moves leave the entity out. No sealed value is shown here.</p>
<div class="changes">${listing.subjects.map((s) => subjectItem(s, viewer))}</div></section>`;
}
