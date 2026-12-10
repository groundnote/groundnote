/*
 * The one stylesheet of the approval pages (`GET /approval/style.css`, CSP `style-src 'self'`).
 * Reading runs down the left column, deciding happens in the right one; the quote is set in a
 * serif because it is evidence in someone's own words, everything else is the system face.
 */
export const STYLESHEET = `
:root {
  color-scheme: light dark;
  --paper: #f4f6f4;
  --surface: #ffffff;
  --ink: #18201e;
  --muted: #4d5a56;
  --line: #cdd5d1;
  --accent: #0b6352;
  --on-accent: #ffffff;
  --danger: #9b2c22;
  --caution: #7a4f00;
  --focus: #1a56c4;
  --radius: 4px;
  font: 100%/1.5 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
}
@media (prefers-color-scheme: dark) {
  :root {
    --paper: #101514;
    --surface: #182120;
    --ink: #e3e9e6;
    --muted: #a3b0ab;
    --line: #34423e;
    --accent: #63c6ae;
    --on-accent: #0b1f1a;
    --danger: #f28c80;
    --caution: #e2b75a;
    --focus: #8fb4ff;
  }
}
* { box-sizing: border-box; }
body { margin: 0; background: var(--paper); color: var(--ink); }
a { color: var(--accent); text-underline-offset: 0.15em; }
a:hover { text-decoration-thickness: 2px; }
:focus-visible { outline: 3px solid var(--focus); outline-offset: 2px; }
h1, h2, h3 { line-height: 1.2; margin: 0; }
h1 { font-size: 1.625rem; letter-spacing: -0.015em; font-weight: 650; }
h2 { font-size: 1.0625rem; font-weight: 650; }
h3 { font-size: 1rem; font-weight: 600; }
p { margin: 0; }

.bar { border-bottom: 1px solid var(--line); background: var(--surface); }
.bar-inner, main { max-width: 72rem; margin: 0 auto; padding: 0 1.25rem; }
.bar-inner { display: flex; gap: 1rem; align-items: center; justify-content: space-between; min-height: 3.25rem; }
.brand { font-weight: 650; color: var(--ink); text-decoration: none; white-space: nowrap; }
.who { display: flex; gap: 0.75rem; align-items: center; color: var(--muted); font-size: 0.9375rem; }
.who form { margin: 0; }
.who span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }
.who { min-width: 0; }
.who button { white-space: nowrap; }
main { padding-top: 1.5rem; padding-bottom: 4rem; }

.crumbs { font-size: 0.9375rem; color: var(--muted); margin-bottom: 1rem; }
.crumbs ol { list-style: none; margin: 0; padding: 0; display: flex; flex-wrap: wrap; gap: 0.5rem; }
.crumbs li + li::before { content: "/"; margin-right: 0.5rem; color: var(--line); }

.status { display: inline-block; font-size: 0.875rem; font-weight: 600; padding: 0.05rem 0.5rem;
  border: 1px solid currentColor; border-radius: 999px; }
.status-proposed { color: var(--caution); }
.status-confirmed { color: var(--accent); }
.status-superseded, .status-rejected { color: var(--muted); }

.claim { max-width: 44rem; }
.claim h1 { margin: 0.5rem 0 0.75rem; }
.claim .via { margin-top: 0.25rem; }
.excerpt p.quoted { border-left: 3px solid var(--caution); padding-left: 0.5rem; }
.meta { color: var(--muted); font-size: 0.9375rem; }

.layout { display: grid; grid-template-columns: minmax(0, 1fr); gap: 2rem; margin-top: 1.75rem; }
.layout > * { min-width: 0; }
@media (min-width: 60rem) {
  .layout { grid-template-columns: minmax(0, 1fr) 22rem; align-items: start; }
  .read { grid-column: 1; }
  .decide { grid-column: 2; grid-row: 1 / span 2; position: sticky; top: 1rem;
    max-height: calc(100dvh - 2rem); overflow-y: auto; }
}
.read > section + section { margin-top: 2rem; }
.read section > h2 { margin-bottom: 0.75rem; }

.quote { margin: 0; padding: 0.25rem 0 0.25rem 1.25rem; border-left: 3px solid var(--accent); }
.quote.unverified { border-left-color: var(--caution); }
.quote blockquote { margin: 0; font-family: ui-serif, "Iowan Old Style", Charter, Georgia, serif;
  font-size: 1.375rem; line-height: 1.45; max-width: 38rem; }
.quote figcaption { margin-top: 0.625rem; color: var(--muted); font-size: 0.9375rem; }

details { margin-top: 1rem; }
summary { cursor: pointer; color: var(--accent); font-weight: 600; }
.excerpt { margin: 0.75rem 0 0; padding: 0.75rem 1rem; background: var(--surface); border: 1px solid var(--line);
  border-radius: var(--radius); max-height: 22rem; overflow: auto; font-size: 0.9375rem; }
.excerpt p + p { margin-top: 0.375rem; }
.excerpt .at { color: var(--muted); font-variant-numeric: tabular-nums; margin-right: 0.5rem; }
.excerpt .mail { white-space: pre-wrap; overflow-wrap: anywhere; }

.facts { display: grid; grid-template-columns: max-content minmax(0, 1fr); gap: 0.375rem 1rem; margin: 0; font-size: 0.9375rem; }
.facts dt { color: var(--muted); }
.facts dd { margin: 0; overflow-wrap: anywhere; }

.compare { display: grid; gap: 1rem; }
@media (min-width: 44rem) { .compare { grid-template-columns: 1fr 1fr; } }
.compare article { background: var(--surface); border: 1px solid var(--line); border-radius: var(--radius); padding: 1rem; }
.compare h3 { color: var(--muted); font-size: 0.875rem; font-weight: 600; margin-bottom: 0.5rem; }

.alert { border: 2px solid var(--caution); border-radius: 8px; padding: 1rem 1.25rem; }
.claim .unchecked, .list .unchecked { margin-top: 0.5rem; padding: 0.625rem 0.875rem; font-size: 0.9375rem; }
.alert > h2 { color: var(--caution); margin-bottom: 0.5rem; }
.alert .effect, .decided-compare .effect { margin-bottom: 1rem; }
.decided-compare > h2 { margin-bottom: 0.75rem; }
.alert .list { margin-top: 0.75rem; }
.alert .list > li:last-child { border-bottom: 0; padding-bottom: 0; }
.pill-caution { display: inline-block; font-size: 0.875rem; font-weight: 600; padding: 0 0.5rem;
  border: 1px solid var(--caution); color: var(--caution); border-radius: 999px; }
.signals { margin-top: 1rem; padding: 0.75rem 1rem; border-left: 3px solid var(--caution); background: var(--paper); }
.signals p { font-weight: 600; color: var(--caution); }
.signals ul { margin: 0.375rem 0 0; padding-left: 1.125rem; }
.injection { margin-top: 0.75rem; padding: 0.625rem 0.875rem; border-left: 3px solid var(--caution); background: var(--paper); font-size: 0.9375rem; }
.injection > p:first-child { font-weight: 600; color: var(--caution); }
.injection ul { margin: 0.375rem 0; padding-left: 1.125rem; }
.injection q { overflow-wrap: anywhere; }
.takes-effect { margin-top: 0.875rem; font-size: 0.9375rem; }
.done { border: 2px solid var(--accent); border-radius: 8px; padding: 0.875rem 1.25rem; margin-bottom: 1.25rem; }
.done p + p { margin-top: 0.375rem; }
mark { background: color-mix(in srgb, var(--caution) 22%, transparent); color: inherit; padding: 0 0.125rem; border-radius: 2px; }
.intro { margin-bottom: 2rem; }
.compare .said { margin-top: 0.5rem; color: var(--muted); font-family: ui-serif, "Iowan Old Style", Charter, Georgia, serif; }
.list { list-style: none; margin: 0; padding: 0; border-top: 1px solid var(--line); }
.list > li { padding: 0.875rem 0; border-bottom: 1px solid var(--line); }
.list .meta { margin-top: 0.25rem; }
.list .said { margin-top: 0.375rem; font-family: ui-serif, "Iowan Old Style", Charter, Georgia, serif; }
.warn > h2 { color: var(--caution); }

.decide { background: var(--surface); border: 1px solid var(--line); border-radius: 8px; padding: 1.25rem; }
.decide > h2 { margin-bottom: 0.25rem; }
.decide > p { color: var(--muted); font-size: 0.9375rem; }
.decide form { margin-top: 1.25rem; }
.decide form + form { padding-top: 1.25rem; border-top: 1px solid var(--line); }
label { display: block; font-weight: 600; font-size: 0.9375rem; margin: 0.75rem 0 0.25rem; }
.hint { display: block; font-weight: 400; color: var(--muted); font-size: 0.875rem; }
input[type="text"], input[type="date"], input[type="password"], textarea, select {
  width: 100%; font: inherit; color: var(--ink); background: var(--paper);
  border: 1px solid var(--muted); border-radius: var(--radius); padding: 0.5rem 0.625rem; }
textarea { min-height: 4.5rem; resize: vertical; }
button { font: inherit; font-weight: 600; border-radius: var(--radius); padding: 0.5rem 1rem; cursor: pointer;
  border: 1px solid var(--accent); background: var(--accent); color: var(--on-accent); margin-top: 0.875rem; }
button:active { transform: translateY(1px); }
button.danger { border-color: var(--danger); background: transparent; color: var(--danger); }
button.quiet { background: transparent; color: var(--accent); margin-top: 0; padding: 0.25rem 0.625rem; }
.decide details { margin-top: 0.75rem; }

table { width: 100%; min-width: 34rem; border-collapse: collapse; font-size: 0.9375rem; }
caption { text-align: left; padding-bottom: 0.25rem; }
.scroll + .scroll, .scroll + p { margin-top: 1.25rem; }
th, td { text-align: left; vertical-align: top; padding: 0.5rem 0.75rem 0.5rem 0; border-bottom: 1px solid var(--line); }
th { color: var(--muted); font-weight: 600; }
td.num { font-variant-numeric: tabular-nums; }
.scroll { overflow-x: auto; }

.scope + .scope { margin-top: 2.5rem; }
.scope-head { display: flex; flex-wrap: wrap; gap: 0.5rem 1rem; align-items: baseline; justify-content: space-between; margin-bottom: 0.75rem; }
.scope-links { display: flex; flex-wrap: wrap; gap: 0.5rem 1.25rem; }
@media (max-width: 30rem) { .scope-links { flex-direction: column; } }
main > section + section, main > .claim + section { margin-top: 2rem; }
form.bulk { margin-top: 0.75rem; }
form.revoke-all { max-width: 36rem; }
form.revoke-all button { margin-top: 0.875rem; }
form.revoke-all .danger { background: var(--danger); color: var(--on-accent); }
h2 + .meta + .list { margin-top: 0.5rem; }
.left-out { margin-top: 1.25rem; margin-bottom: 1.25rem; }
.revoke form { max-width: 36rem; }
.empty { color: var(--muted); padding: 0.875rem 0; border-top: 1px solid var(--line); }
/* The discard policies' facts share one label column, so their values line up from item to item. */
.policies > li > .facts { margin-top: 0.5rem; grid-template-columns: 6.5rem minmax(0, 1fr); }
.acts { display: flex; flex-wrap: wrap; gap: 0.5rem 1rem; align-items: center; margin-top: 0.5rem; }
.acts form { margin: 0; }
.standing { margin-top: 2rem; }
.standing > h2 { font-size: 1.25rem; margin-bottom: 0.75rem; }
.standing > * + h2 { margin-top: 2rem; }
.standing > h2 .meta { font-weight: 400; margin-left: 0.25rem; }
.standing .scroll { margin-top: 1.25rem; }
/* The day table holds a date and one count per hit, so it keeps its own width instead of the history tables' minimum. */
table.days { width: auto; min-width: 0; }
.days caption { font-weight: 600; padding-bottom: 0.375rem; }
.days th.num, .days td.num { text-align: right; padding-left: 2rem; padding-right: 0; }
.behind { list-style: none; margin: 0.5rem 0 0; padding: 0 0 0 0.75rem; border-left: 2px solid var(--line); }
.behind > li + li { margin-top: 0.25rem; }
.pages { margin-top: 0.75rem; }
/* The standing policy's attestation: as wide as the other forms, its hits framed like the page's other surfaces. */
main > .claim + form.standing-attest { margin-top: 2rem; }
form.standing-attest { max-width: 36rem; }
.standing-attest fieldset { margin: 0; padding: 0.5rem 0.875rem 0.75rem; border: 1px solid var(--line); border-radius: var(--radius); }
.standing-attest legend { font-weight: 600; font-size: 0.9375rem; padding: 0 0.25rem; }
.standing-attest .count { font-variant-numeric: tabular-nums; }
.pages a { margin-left: 0.75rem; }

.notice { max-width: 36rem; }
.notice h1 { margin-bottom: 0.75rem; }
.notice p + p { margin-top: 0.75rem; }
.notice form + p { margin-top: 0.75rem; }
.notice .code { color: var(--muted); font-size: 0.875rem; }
.login { max-width: 24rem; }
.error-text { color: var(--danger); font-weight: 600; margin-top: 0.75rem; }

.structure { margin-top: 1.5rem; }
.structure h3 { font-size: 1rem; }
.change { display: grid; grid-template-columns: minmax(0, 1fr); gap: 1.25rem 2rem; padding: 1.5rem 0;
  border-top: 1px solid var(--line); scroll-margin-top: 1rem; }
.change:target { border-top: 3px solid var(--accent); }
.change > * { min-width: 0; }
.change h2 { margin: 0.5rem 0 0.25rem; font-size: 1.25rem; overflow-wrap: anywhere; }
.change h3 { margin: 0.5rem 0 0.25rem; font-size: 1rem; font-weight: 650; overflow-wrap: anywhere; }
.change h2 .meta, .change h3 .meta { font-size: 0.9375rem; font-weight: 400; }
.change code { font-family: ui-monospace, Menlo, Consolas, monospace; font-size: 1em; }
.check-name { margin-top: 0.75rem; font-size: 0.9375rem; }
.check-name p + p { margin-top: 0.5rem; }
.check-name + p { margin-top: 0.75rem; }
.refs > li { overflow-x: auto; overflow-wrap: normal; white-space: nowrap; }
.change .facts { margin-top: 0.75rem; }
@media (min-width: 60rem) {
  .change { grid-template-columns: minmax(0, 1fr) 20rem; align-items: start; }
  .change .decide { grid-row: auto; position: static; max-height: none; }
}
.events { margin: 1rem 0 0; padding-left: 1.25rem; }
.events > li + li { margin-top: 0.875rem; }
.events .meta { margin-top: 0.125rem; overflow-wrap: anywhere; }
.path { overflow-wrap: anywhere; }
.path .sep { color: var(--muted); }
label.check { display: flex; gap: 0.5rem; align-items: baseline; font-weight: 400; }
label.check:has(> input) { width: fit-content; min-height: 1.5rem; }
@media (pointer: coarse) { label.check:has(> input) { min-height: 2.75rem; align-items: center; } }
input[type="checkbox"], input[type="radio"] { accent-color: var(--accent); }

@media (prefers-reduced-motion: reduce) { button:active { transform: none; } }
@media (prefers-contrast: more) { :root { --line: var(--muted); } }
`;
