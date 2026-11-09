import { html } from "hono/html";
import type { RedactionCategory } from "../db/ops-store.js";
import { scopeOfRuleId } from "../domain/ids.js";
import type { Tombstone } from "../domain/redacted.js";
import type { ContentField, ContentLine, RedactionView } from "../redaction/redact.js";
import type { FollowUpBackup, OldBackups, RedactionPreview } from "../redaction/schemas.js";
import { crumbs, day, layout, when, type Html, type Viewer } from "./views.js";

/** The approval pages are English, these are not. */
const german = (body: Html): Html => html`<div lang="de">${body}</div>`;

/* Every German string of docs/redaction.md 5.3. Identifiers and routes stay `redaction`; the page says „Endgültig löschen“. */

const TITLE = "Endgültig löschen";

export const REDACTION_ERROR_TEXT: Readonly<Record<string, { title: string; text: string }>> = {
  "not-found": { title: TITLE, text: "Diesen Gegenstand gibt es in diesem Bereich nicht." },
  "already-redacted": { title: TITLE, text: "Dieser Gegenstand ist bereits endgültig gelöscht." },
  "preview-expired": { title: TITLE, text: "Die Vorschau gilt 15 Minuten und ist abgelaufen. Bitte neu öffnen." },
  "preview-outdated": { title: TITLE, text: "Der Gegenstand hat sich seit der Vorschau geändert. Bitte neu öffnen." },
  "preview-invalid": { title: TITLE, text: "Diese Vorschau gehört nicht zu Ihrer Anmeldung. Bitte neu öffnen." },
  "confirmation-mismatch": { title: TITLE, text: "Der eingegebene Verweis stimmt nicht mit dem Gegenstand überein." },
  "category-unknown": { title: TITLE, text: "Bitte einen der vier Gründe wählen." },
  "backup-running": { title: TITLE, text: "Gerade läuft eine Sicherung. Bitte in einigen Minuten erneut versuchen." },
};

const CATEGORY_LABEL: Readonly<Record<RedactionCategory, string>> = {
  "erasure-request": "Löschanspruch",
  confidential: "Vertraulich",
  "capture-error": "Fehlerfassung, auch falscher Bereich",
  other: "Sonstiges",
};

const CATEGORIES = Object.keys(CATEGORY_LABEL) as RedactionCategory[];

const FIELD_LABEL: Readonly<Record<ContentField, string>> = {
  statement: "Aussage",
  quote: "Zitat",
  speaker: "Sprecher",
  keyword: "Stichwort",
  relation: "Bezug",
  title: "Titel",
  sender: "Absender",
  link: "Link",
  excerpt: "Text",
  segment: "Abschnitt",
  heading: "Überschriften",
  attachment: "Anhang",
  name: "Name",
  alias: "Auch genannt",
  from: "Von",
  to: "Nach",
  type: "Art",
  reason: "Begründung",
  evidence: "Beleg",
};

const COUNT_LABEL: Readonly<Record<string, string>> = {
  source: "Quelle",
  source_segment: "Abschnitte",
  source_attachment: "Anhänge",
  source_auth: "Absenderprüfung",
  rule_version: "Regelversionen",
  decision: "Entscheidungen",
  entity_version: "Entitätsversionen",
  link: "Links",
  review: "Prüfungen",
  move_request: "Umzugsanfragen",
  source_version: "Quellversionen",
  source_version_segment: "Abschnitte früherer Versionen",
  source_version_attachment: "Anhänge früherer Versionen",
  source_participant: "Teilnehmende",
  index_rows: "Indexzeilen",
  log_rows: "Protokollzeilen",
  exports: "Archive",
};

const PURGE_TEXT: Readonly<Record<RedactionView["purge"], string>> = {
  purged: "Inhalt und Indizes sind entfernt, die Datei ist bereinigt.",
  pending: "Inhalt und Indizes sind entfernt, die Bereinigung der Datei läuft noch.",
  litestream: "Inhalt und Indizes sind entfernt. Die Litestream-Replik muss der Betreiber neu anlegen.",
};

const FOLLOW_UP_TEXT: Readonly<Record<FollowUpBackup, string>> = {
  started: "Eine neue Sicherung ohne diesen Inhalt wird gerade erstellt. Das Ergebnis steht unten und in `groundnote doctor`.",
  litestream: "Die Litestream-Replik muss der Betreiber neu anlegen.",
};

export function redactHref(scope: string, target?: string): string {
  const base = `/approval/redact?scope=${encodeURIComponent(scope)}`;
  return target === undefined ? base : `${base}&target=${encodeURIComponent(target)}`;
}

/** Only for a grant with `redact` on the scope (docs/redaction.md 5.2). */
export function redactLink(viewer: Viewer, scope: string, target: string): Html {
  return viewer.canRedact(scope) ? html`<p class="meta"><a href="${redactHref(scope, target)}">${TITLE}</a> <code>${target}</code></p>` : html``;
}

/** The way in for a misrouted source, which has no rule that could link to it. */
export function redactEntryLink(viewer: Viewer, scope: string): Html {
  return viewer.canRedact(scope) ? html`<p class="meta"><a href="${redactHref(scope)}">${TITLE}</a></p>` : html``;
}

export function redactionEntryPage(viewer: Viewer, scope: string): Html {
  const body = html`${crumbs([{ href: "/approval", text: "Open proposals" }, { href: null, text: TITLE }])}
<div class="claim intro"><h1>${TITLE}</h1><p class="meta">Ein endgültig gelöschter Inhalt lässt sich nicht wiederherstellen. Die Zeile bleibt mit einem Grabstein stehen.</p></div>
<form method="get" action="/approval/redact"><input type="hidden" name="scope" value="${scope}">
<label for="target">Verweis auf den Gegenstand <span class="hint">Regel, Quelle, Entität oder Link, zum Beispiel <code>rule/&lt;id&gt;</code>, <code>source/mail:&lt;…&gt;</code>, <code>entity/&lt;id&gt;</code>, <code>link/&lt;id&gt;</code></span></label>
<input type="text" id="target" name="target" required>
<button type="submit">Vorschau anzeigen</button></form>`;
  return layout(TITLE, viewer, german(body));
}

function exposure(backups: OldBackups): Html {
  return html`<p class="alert" role="note">Alte Sicherungen enthalten den Inhalt weiter: ältester Stand ${day(backups.oldest_state)}, lesbar bis ${day(backups.readable_until)}. Früher geht es nur, wenn der Betreiber den Schlüssel rotiert und den alten vernichtet.</p>`;
}

function counts(values: Readonly<Record<string, number>>): Html {
  const shown = Object.entries(values).filter(([, n]) => n > 0);
  return html`<dl class="facts">${shown.map(([key, n]) => html`<dt>${COUNT_LABEL[key] ?? key}</dt><dd>${String(n)}</dd>`)}</dl>`;
}

function dependentList(preview: RedactionPreview): Html {
  if (preview.dependents.length === 0 && preview.dependents_truncated === 0) return html``;
  const rule = preview.dependents.some((d) => d.kind === "rule");
  const merged = preview.dependents.some((d) => d.kind === "entity");
  return html`<section aria-labelledby="more"><h2 id="more">Weitere betroffene Gegenstände</h2>
${preview.dependents.map(
  (d) => html`<label class="check"><input type="checkbox" name="targets" value="${d.ref}"${d.preselected ? html` checked` : ""}${d.required ? html` required` : ""}> <code>${d.ref}</code>${d.required ? html` <span class="meta">(enthält das Zitat, wird immer mitgelöscht)</span>` : ""}</label>`,
)}
${merged ? html`<p class="meta">Diese Entitäten wurden mit dem Gegenstand zusammengeführt. Wählen Sie sie ab, bleibt ihr Name lesbar.</p>` : ""}
${rule ? html`<p class="meta">Diese Regel stützt sich auf die Quelle. Ihre Aussage bleibt, wenn Sie sie nicht auswählen; das Zitat wird in jedem Fall entfernt.</p>` : ""}
${preview.dependents_truncated > 0 ? html`<p class="meta">${String(preview.dependents_truncated)} weitere sind nicht aufgeführt. Bitte zuerst diese endgültig löschen.</p>` : ""}
</section>`;
}

export function redactionPreviewPage(viewer: Viewer, preview: RedactionPreview, content: readonly ContentLine[]): Html {
  const body = html`${crumbs([{ href: redactHref(preview.scope), text: TITLE }, { href: null, text: preview.target }])}
<div class="claim intro"><h1>Endgültig löschen: Vorschau</h1><p class="meta"><code>${preview.target}</code></p></div>
<section aria-labelledby="goes"><h2 id="goes">Das wird entfernt</h2>
<dl class="facts">${content.map((line) => html`<dt>${FIELD_LABEL[line.field]}</dt><dd lang="">${line.text}</dd>`)}</dl>
${counts(preview.affected)}</section>
<section aria-labelledby="stays"><h2 id="stays">Das bleibt</h2><p>Kennung, Art, Zeitpunkt und der Grabstein bleiben stehen.</p></section>
${exposure(preview.old_backups)}
<form method="post" action="/v1/redactions">
<input type="hidden" name="csrf" value="${viewer.csrf}"><input type="hidden" name="preview" value="${preview.preview}"><input type="hidden" name="targets" value="${preview.target}">
${dependentList(preview)}
<fieldset><legend>Grund</legend>
${CATEGORIES.map((category) => html`<label class="check"><input type="radio" name="category" value="${category}" required> ${CATEGORY_LABEL[category]}</label>`)}
<p class="meta">Kein Freitext: Ein Grund könnte den gelöschten Inhalt wiederholen.</p></fieldset>
<label class="check"><input type="checkbox" name="rotate_key" value="true"> Rotation des Bereichsschlüssels anfordern (nach einem Löschanspruch empfohlen)</label>
<label for="confirm">Zur Bestätigung den Verweis noch einmal eingeben</label><input type="text" id="confirm" name="confirm" required>
<button class="danger" type="submit">${TITLE}</button> <a href="${redactHref(preview.scope)}">Abbrechen</a></form>`;
  return layout(TITLE, viewer, german(body));
}

export function redactionResultPage(viewer: Viewer, scope: string, view: RedactionView, followUp: FollowUpBackup | null, litestream: boolean): Html {
  const tombstones = view.tombstones.map(
    (t) => html`<dt><code>${t.id}</code></dt><dd><code>${t.target}</code>, ${CATEGORY_LABEL[t.category]}, ${t.decidedByIdentity}, ${when(t.redactedAt, viewer.zone)}</dd>`,
  );
  const state = litestream
    ? FOLLOW_UP_TEXT.litestream
    : view.backupAt === null
      ? "Noch keine neue Sicherung seit dieser Löschung. Bitte den Betreiber informieren, wenn das so bleibt."
      : html`Neue Sicherung erstellt: ${when(view.backupAt, viewer.zone)}.`;
  const body = html`${crumbs([{ href: redactHref(scope), text: TITLE }, { href: null, text: view.tombstones[0]?.id ?? scope }])}
<div class="claim intro"><h1>Endgültig gelöscht</h1><p>${PURGE_TEXT[view.purge]}</p></div>
<dl class="facts">${tombstones}</dl>
${counts(view.rows)}
${exposure(view.oldBackups)}
${view.rotation === "requested" ? html`<p>Schlüsselrotation ist beim Betreiber angefordert.</p>` : ""}
${followUp === null || followUp === "litestream" ? "" : html`<p>${FOLLOW_UP_TEXT[followUp]}</p>`}
<p id="backup-state">${state}</p>`;
  return layout("Endgültig gelöscht", viewer, german(body));
}

/** The rule page of a redacted rule (docs/redaction.md 5.6): only here a person sees who removed it. */
export function redactedRulePage(viewer: Viewer, id: string, tombstone: Tombstone): Html {
  const scope = scopeOfRuleId(id);
  const body = html`${crumbs([{ href: "/approval", text: "Open proposals" }, { href: null, text: id }])}
<div class="claim intro"><h1>Endgültig gelöscht</h1><p class="meta"><code>${id}</code></p></div>
<dl class="facts"><dt>Grabstein</dt><dd>${scope !== null && viewer.canRedact(scope) ? html`<a href="/approval/redactions/${encodeURIComponent(tombstone.id)}">${tombstone.id}</a>` : tombstone.id}</dd>
<dt>Grund</dt><dd>${CATEGORY_LABEL[tombstone.category]}</dd>
<dt>Von</dt><dd>${tombstone.decidedByIdentity}</dd>
<dt>Am</dt><dd>${when(tombstone.redactedAt, viewer.zone)}</dd></dl>`;
  return layout(id, viewer, german(body));
}
