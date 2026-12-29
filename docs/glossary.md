# Glossary — German contract terms to English identifiers

The project was specified in German under the working title "Wissensdienst" (`datenmodell.md`,
`api-vertrag.md`, `zielbild.md`). [architecture.md](architecture.md) is the authoritative English
contract; this table maps every German term to the identifier used in code, schema and API.
Pure renames are listed only here. Changes in substance are in
[abweichungen.md](abweichungen.md).

## Concepts

| German | English | Notes |
|---|---|---|
| abgelaufen (Vorschlag) | `expired` (`proposal_expiry`, `open_proposal`, `expired_proposal`) | A proposal nobody touched for `approval.proposal_ttl_days`: out of every queue, still `proposed`, restorable (D393) |
| Wissensdienst | Groundnote | service name `groundnote`, MCP server `groundnote` |
| Bereich | scope | name `^[a-z][a-z0-9-]{1,39}$` |
| bereichsübergreifend | `cross_scope` | |
| Bereichsprüfung | scope check (pipeline) | |
| Regel / Hinweis (`art`) | rule / note (`kind: rule \| note`) | |
| Kennung | `id` | `sales-0042` |
| Fassung | version | ref `rule/<id>@<n>` |
| Verweis | ref | `rule/<id>`, `source/<id>`, `attachment/<source-id>#<n>` |
| Quelle | source | |
| Faden | thread | |
| Anhang | attachment | |
| Ausschnitt | excerpt | |
| Bezug | relation | |
| Zitat / Zitatprüfung | quote / quote check | |
| Dublette | duplicate | |
| Dublette gegen den Bestand | `duplicates_against_store` (`same_source`, `other_source`) | reported number of the nightly run, D437 |
| gleiche Aussage | `statementKey`, `match: "statement"` | D437 |
| Abruf | search | |
| Stufe a / b / c | stage a / b / c | b = semantic, c = reranker |
| Prüfer | reranker | |
| Bündel / Kopf / Gruppe / Eintrag / Zeile | bundle / head / group / entry / line | |
| Rückmeldung | feedback | |
| Rückfrage „noch gültig?" | recheck `"still valid?"` | |
| Vorschlag | proposal | |
| Entscheidung | decision | |
| Freigabe | approval | UI under `/approval/*` |
| Zugang | grant | |
| Kanal | channel | |
| Betrieb | ops | |
| Zubringer | feeder | |
| Quellfassung | source version | append-only; version 1 stays in `source` |
| Eingang | inbox | |
| Ausgang | output | |
| Sicherung | backup | |
| Totmannschalter | dead man's switch (`deadman_url`) | |
| Wiederherstellungsprobe | restore probe | |
| Prüfsatz | test set | |
| Instanz | instance | |
| Anbieter | provider | |
| Deckel | budget | |

## Status, decisions, kinds, rights, channels

| German | English |
|---|---|
| `vorschlag` · `bestaetigt` · `ueberholt` · `verworfen` | `proposed` · `confirmed` · `superseded` · `rejected` |
| `bestaetigen` · `verwerfen` · `aufheben` · `geprueft` | `confirm` · `reject` · `revoke` · `review` |
| `unbestaetigt` | `unconfirmed` |
| Quellart `jamie` · `mail` · `manuell` | `jamie` · `mail` · `manual` (ids `jamie:…`, `mail:<…>`, `manual:<grant-id>`) |
| Bezugsart `kunde` · `produkt` · `lieferant` | `customer` · `product` · `supplier` |
| Eintragsart `regel` · `hinweis` · `meeting` · `mail` · `anhang` | `rule` · `note` · `meeting` · `mail` · `attachment` |
| Gruppenart `quelle` · `faden` · `anhang` · `vorgaenger` · `nachfolger` · `gleicher-bezug` | `source` · `thread` · `attachment` · `predecessor` · `successor` · `same-relation` |
| Stufenzustand `lief` · `aus` · `ausgefallen` · `deckel` · `nicht-erlaubt` · `übersprungen` | `ran` · `off` · `failed` · `budget` · `not-allowed` · `skipped` |
| Urteil `passend` · `unpassend` · `fehlte` | `relevant` · `irrelevant` · `missing` |
| Zugangsart `person` · `dienst` · `agent` | `person` · `service` · `agent` (`agent` is new, D433: read-only, on `mcp` only, with `expires_at`; auth `access-agent` or `agent-bearer`) |
| Rechte `lesen` · `vorschlagen` · `entscheiden` | `read` · `propose` · `decide` |
| Kanal MCP · Freigabe · Dienst-API · Webhooks | `mcp` · `approval` · `api` · `webhook` |
| Abruf-Kanal `mcp` · `api` · `proaktiv` · `aufgabe` | `mcp` · `api` · `proactive` · `task` (plus `approval`) |
| Text-Herkunft `ocr` · `beschreibung` · `keiner` | `ocr` · `description` · `none` |
| Sicherungsart `litestream` · `kopie` | `litestream` · `copy` |
| Anbieter `lokal` · `voyage` · `openai` · `jina` · `typesafe` | `local` · `voyage` · `openai` · `jina` · `typesafe` |

## Fields

| German | English | German | English |
|---|---|---|---|
| `aussage` | `statement` | `zitat` | `quote` |
| `zeitstempel_s` | `timestamp_s` | `zeitstempel` (Kopf) | `timestamp` |
| `sprecher` | `speaker` | `datum` | `said_at` (head/entry: `date`) |
| `bezuege` | `relations` | `stichworte` | `keywords` |
| `gueltig_ab` | `valid_from` | `ungueltig_ab` | `valid_until` |
| `ersetzt` | `supersedes` | `ersetzt_durch` | `superseded_by` |
| `grund` | `reason` | `geaendert_von` / `geaendert_am` | `changed_by` / `changed_at` |
| `angelegt_von` / `angelegt_am` | `created_by` / `created_at` | `quelle_kennung` | `source_id` |
| `zuletzt_geprueft` | `last_reviewed_at` | `alter_tage` | `age_days` |
| `rueckfrage` | `recheck` | `rang` (`a`, `b`, `rrf`, `pruefer`) | `rank` (`a`, `b`, `rrf`, `reranker`) |
| `gefunden_ueber` | `found_via` | `titel` | `title` |
| `auszug` | `excerpt` | `anzahl` / `eintraege` / `weitere` | `count` / `entries` / `more` |
| `zeitpunkt` (Quelle) | `occurred_at` | `von` | `sender` |
| `faden` | `thread` | `volltext_sha256` | `fulltext_sha256` |
| `geholt_am` | `fetched_at` | `zubringer` (Spalte) | `feeder` |
| `nr` | `n` | `dateiname` | `filename` |
| `medientyp` | `media_type` | `groesse` | `size` |
| `extern` | `external` | `text_herkunft` | `text_origin` |
| `wer` / `zeit` (Entscheidung) | `decided_by` / `decided_at` | `neue_fassung` | `new_version` |
| `fassung` (Entscheidungsrumpf) | `version` | `aenderung` | `change` |
| `entscheidung` (Rumpf) | `decision` | `zitatpruefung.geprueft` | `quote_check.checked` |
| `moegliche_dubletten` | `possible_duplicates` | `freigabe` (URL) | `approval_url` |
| `abruf_id` | `search_id` | `bereiche` / `bereich` | `scopes` / `scope` |
| `begriffe` / `varianten` / `abfrage` | `terms` / `variants` / `query` | `stufen` / `dauer_ms` | `stages` / `duration_ms` |
| `buendel` / `kopf` / `gruppen` / `zeile` | `bundles` / `head` / `groups` / `line` | `bezug` (Abruf) | `relation` |
| `stichtag` | `as_of` | `mit_vorschlaegen` | `include_proposals` |
| `eingang` (Abruf) | `inbox` | `eingabe_sha256` | `input_sha256` |
| `fehler` / `aktuell` | `error` / `current` | `angenommen` | `accepted` |
| `identitaet` | `identity` | `aktiv` | `active` |
| `anhaenge` | `attachments` | `erfassen` / `proaktiv` | `capture` / `proactive` |

## Tables and files

| German | English |
|---|---|
| `bereiche/<bereich>.sqlite` · `betrieb.sqlite` | `data/scopes/<scope>.sqlite` (rule vectors in its table `vec_rule`, no separate vector file) · `data/ops.sqlite` |
| `meta` (`bereich`, `schema_version`, `angelegt_am`) | `meta` (`scope`, `schema_version`, `created_at`) |
| `regel` · `fassung` · Sicht `aktuell` · `entscheidung` | `rule` · `rule_version` · view `current_version` · `decision` |
| `quelle` · `quelle_anhang` | `source` · `source_attachment` (new: `source_segment`) |
| `eingang` · `regel_fts` · `extraktion` | `inbox` · `rule_fts` · `extraction` |
| `abruf` · `rueckmeldung` · `hinweis_gemeldet` | `search_log` · `feedback` · `notice_reported` |
| `pruefsatz_fall` · `pruefsatz_lauf` | `test_case` · `test_run` |
| `zugang` · `zubringer` · `ausgang_protokoll` · `ki_usage` · `sicherung` | `grant` · `feeder` · `outbound_log` · `ai_usage` · `backup_state` |
| `export/<bereich>/` (`INDEX.md`, `<kennung>.md`, `verlauf.jsonl`, `manifest.json`) | `export/<scope>/` (`INDEX.md`, `<id>.md`, `history.jsonl`, `manifest.json`) |
| `entscheide()` | `decide()` in `src/decision/decide.ts` |
| `src/entscheidung/**` | `src/decision/**` |

## Configuration (`wissensdienst.json` → `groundnote.json`)

| German | English |
|---|---|
| `instanz` · `zone` · `bereiche[].name` · `bereiche[].anbieter_erlaubt` | `instance` · `zone` · `scopes[].name` · `scopes[].providers_allowed` |
| `zugang` (`aussteller`, `jwks`, `aud_mcp`, `aud_freigabe`) | `access` (`team_domain`, `aud_mcp`, `aud_approval`, `aud_api`) |
| `zubringer` · `ausgaenge` (`clickup-kommentar`, `claude-aufgabe`, `ausloeser_url`) | `feeders` · `outputs` (`clickup-comment`, `claude-task`, `trigger_url`) |
| `suche.semantisch` · `suche.pruefer` · `an` · `anbieter` · `modell` · `frist_ms` · `kandidaten` | `search.semantic` · `search.reranker` · `enabled` · `provider` · `model` · `timeout_ms` · `candidates` |
| `modelle` (`extraktion`, `begriffe`) · `deckel_monat_usd` | `models` (`extraction`, `terms`) · `budgets_month_usd` |
| `sicherung` (`art`, `ziel`, `praefix`, `verzeichnis`, `totmann_url`) | `backup` (`kind`, `target`, `prefix`, `directory`, `deadman_url`) |
| `export_uhrzeit` · `rueckfrage_ab_tagen` | `export_time` · `recheck_after_days` |

## Routes

| German | English |
|---|---|
| `POST /v1/ereignisse/quelle` | `POST /v1/sources` |
| `POST /v1/ereignisse/jamie/:zubringer` · `…/graph/:zubringer` (`…/lebenszyklus`) | `POST /v1/events/jamie/:feeder` · `…/graph/:feeder` (`…/lifecycle`) |
| `POST /v1/vorschlaege` · `GET /v1/vorschlaege?bereich=` | `POST /v1/proposals` · `GET /v1/proposals?scope=` |
| `POST /v1/regeln/:kennung/entscheidung` | `POST /v1/rules/:id/decision` |
| `GET /v1/regeln?bereich=&status=&bezug=` · `GET /v1/regeln/:kennung` | `GET /v1/rules?scope=&status=&relation=` · `GET /v1/rules/:id` |
| `GET /v1/herkunft/:kennung` | `GET /v1/provenance/:id` |
| `POST /v1/abruf` · `POST /v1/abruf/:abruf_id/rueckmeldung` | `POST /v1/search` · `POST /v1/search/:search_id/feedback` |
| `GET /v1/export/:bereich` · `GET /v1/status` · `GET /health` | `GET /v1/export/:scope` · `GET /v1/status` · `GET /health` |
| `/freigabe` · `/freigabe/:kennung` · `/freigabe/verworfen?bereich=` | `/approval` · `/approval/rules/:id` · `/approval/rejected?scope=` |
| `POST /v1/betrieb/bereiche` · `…/zugaenge` · `…/zugaenge/:id/sperren` · `…/vektorindex/:bereich/neu` | `POST /ops/scopes` · `/ops/grants` · `/ops/grants/:id/disable` · `/ops/vector-index/:scope/rebuild` (ops listener) |

## MCP tools and CLI

| German | English |
|---|---|
| `bereiche` · `regeln_suchen` · `regel_lesen` · `herkunft` · `regel_vorschlagen` · `vorschlaege_offen` | `scopes` · `search_rules` · `read_rule` · `provenance` · `propose_rule` · `open_proposals` |
| `wissensdienst …` | `groundnote …` |
| `bereich anlegen <name>` | `groundnote scope create <name>` |
| Zugang anlegen / sperren | `groundnote grants add …` / `groundnote grants disable <id>` |
| (Dienst starten) | `groundnote serve` |
| `wiederherstellen --aus-export` | `groundnote restore --from-export` (later phase) |

## Error codes

| German | English | German | English |
|---|---|---|---|
| `zitat-nicht-gefunden` | `quote-not-found` | `quelle-unbekannt` | `source-unknown` |
| `verweis-unbekannt` | `reference-unknown` | `fassung-veraltet` | `version-outdated` |
| `schon-entschieden` | `already-decided` | `vorgaenger-nicht-bestaetigt` | `predecessor-not-confirmed` |
| `quelle-unveraenderlich` | `source-immutable` | `grund-fehlt` | `reason-missing` |
| `mehrere-bereiche-ohne-freigabe` | `multiple-scopes-without-flag` | `bereich-nicht-erlaubt` | `scope-not-allowed` |
| `kanal-nicht-erlaubt` | `channel-not-allowed` | `bereich-gesperrt` | `scope-locked` |
| `deckel-erreicht` | `budget-reached` | Trigger `append-only` | `append-only` |

## Knowledge graph ([graph.md](graph.md))

The German contract already names most graph identifiers in English (`datenmodell.md`, section
"Wissensgraph"; `api-vertrag.md`, section H). Listed here are the German terms and the few
identifiers that change; substance changes are D59–D66 in [abweichungen.md](abweichungen.md).

| German / contract | English | Notes |
|---|---|---|
| Wissensgraph | knowledge graph | per scope file |
| Entität · Kopf · Version | entity · `entity` head · `entity_version` | id `<scope>-e<nnnn>`, ref `entity/<id>@<n>` |
| `area` (Bereich der Entität) | `scope` | column `entity.scope` = `meta.scope` |
| Eltern-Entität · Kinder · Vorfahren · Nachfahren · Teilbaum | parent (`parent_id`) · children · ancestors · descendants · subtree | |
| Ebene · Tiefe | level · `depth` | `graph.max_depth` counts levels incl. the top level |
| Pfad (breadcrumb) | `path` | root first; in bundles `head.entities[].path` |
| Anlegen · Umhängen · Bestätigen · Rücknehmen · Archivieren | create · move · confirm · revert · archive | `entity_version.change` |
| Status `active` · `unconfirmed` · `archived` | same | |
| Abteilungsleitung · Abteilung · Team | head of division · department · team | types `department` (both) and a configured `team` |
| Link · Herkunft · Konfidenz · Beleg | link · `origin` · `confidence` · `evidence` | origin `deterministic` · `proposed` · `human` |
| Berechnete Links | computed links | `replies_to`, `attachment_of`, `sourced_from`, `supersedes`; never stored |
| Urteil (`review`: `by`, `at`) | `review` (columns `decided_by`, `decided_by_identity`, `decided_at`; API `by`, `at`) | verdict `confirm` · `reject` · `revert` |
| Strukturänderungen · `/freigabe/struktur?bereich=` | Structure changes · `/approval/structure?scope=` | approval channel |
| Mindestkonfidenz | `graph.proposed_min_confidence` | `null`: only confirmed proposals count |
| `entitaeten` · `pfad` · `herkunft` · `vorgeschlagen` (Bündel) | `entities` · `path` · `origin` · `proposed` | |
| Gruppenart `entitaet` · `widerspricht` · Eintragsart `entity` | `entity` · `contradicts` · `entity` | |
| `nächste Schritte` · Abhilfe | `next` · `remedy` | in every graph answer / error |
| `duplicate_candidate` · `cycle` · `area_mismatch` · `depth_limit` | `duplicate-candidate` · `cycle` · `scope-mismatch` · `depth-limit` | in `error`, like all codes (D60) |
| `not_found` · `forbidden` | `not-found` · `scope-not-allowed` / `channel-not-allowed` | existing codes |
| Prompts `create_level` · `file_incoming_mail` · `assign_document` · `restructure` · `where_does_this_belong` | same | MCP `prompts/list` |

## Redaction and encryption ([redaction.md](redaction.md), status: built)

| German | English | Notes |
|---|---|---|
| Schwärzen · Schwärzung | redact · redaction | content removed, row stays |
| Grabstein (`grabstein`) | tombstone (`redaction` row, id `<scope>-t<nnnn>`) | sealed by `redaction_seal` |
| `grabstein_log` (`betrieb.sqlite`) | `redaction_log` (`ops.sqlite`) | journal without content, replayed after restore |
| `ziel` | `target` | `rule/<id>` · `source/<id>` · `entity/<id>` · `link/<id>` |
| Kategorie `loeschanspruch` · `vertraulich` · `fehlerfassung` · `sonstiges` | `category` `erasure-request` · `confidential` · `capture-error` · `other` | enum, no free text |
| Marker `[geschwärzt]` | `REDACTED_TEXT` = `[redacted, see tombstone]` | plus `NULL`, `'[]'`, `''` per column (D111) |
| `{ref, geschwaerzt: {am, kategorie}}` | `{ref, redacted: {at, category}}` | every read path outside approval |
| `409 geschwaerzt` | `409 redacted` | writes to a redacted target |
| `/freigabe/schwaerzen/vorschau?ziel=` · `vorschau_id` | `/approval/redact?target=`, `GET /v1/redactions/preview` · `preview` token | signed, 15 min (D114) |
| `POST /v1/schwaerzungen` · `schluessel_rotieren` | `POST /v1/redactions` · `rotate_key` | |
| `vorschau-veraltet` · `kategorie-unbekannt` | `preview-outdated` · `category-unknown` | also `preview-expired`, `preview-invalid`, `confirmation-mismatch`, `already-redacted` |
| `alte_sicherungen` · `aeltester_stand` · `verfaellt_am` | `old_backups` · `oldest_state` · `readable_until` | |
| Krypto-Shredding | crypto-shredding | discard a scope key |
| Bereichsschlüssel · Kennung · `schluessel` (Tabelle) | scope key · `key_id` · `scope_key` | identities only in `GROUNDNOTE_KEY_DIR` |
| rotieren · vernichten | rotate · discard | `groundnote key rotate` · `groundnote key discard` |
| Tresor | vault | second copy of every identity |
| Ruhezustand · `verschluesselung.ruhe` | at rest · `at_rest.kind` | Phase 1: `volume` only (D116) |
| `schluessel_rotation_tage` | `keys.rotation_days` | |
| `doctor.max_alter_stunden` | `doctor.max_backup_age_hours` | also `doctor.max_probe_age_hours` |
| Sicherungsstand | backup state | |

## Approval modes ([approval-modes.md](approval-modes.md), status: proposed)

| German | English | Notes |
|---|---|---|
| Freigabe-Modus · Modus `autonom` · `klassifiziert` · `standard` | approval mode · `autonomous` (A) · `classified` (B) · `manual` (C) | the task names C "manuell" |
| Leitplanke · Pflicht-Ausnahme · Klasse · sensible Klasse | guardrail · mandatory exception · class · sensitive class | |
| Pflicht-Ausnahmen `zahlung` · `geheimnis` · `widerspruch` · `extern-sensibel` · `injektion` · Teilbaum über `teilbaum_max_knoten` | `payment` · `secret` · `contradiction` · `external-sensitive` · `injection` · `large-subtree` | new: `unchecked-quote`, `uncertain` (D76, D79, D86) |
| Regelwerk (Version der Muster) | ruleset (`r1`, `RULESET`, `RULESET_SHA256`) | |
| `klassifiziere()` · `uebernimm()` · `nimmZurueck()` | `classify()` · `adopt()` · `retract()` | plus `intake()`, `resolve()` |
| `src/entscheidung/automatik/**` · `src/entscheidung/person/**` | `src/decision/policy/**` · `src/decision/decide.ts` | |
| Strukturübernahme · Sammelbestätigung · Umzugs-Anfrage | structure adoption · bulk confirm · move request (`move_request`) | [structure-adoption.md](structure-adoption.md) |
| Pflicht-Ausnahmen Dublette · großer Teilbaum · Bereichsfrage | `duplicate` · `large-subtree` · `scope-question` | D146 |
| Tabelle `klassifizierung` (`kennung`, `fassung`, `regelwerk`, `klassen`, `pflicht`, `detektor`, `modell`, `modus`, `ergebnis`, `zeit`) | `classification` (`rule_id`, `version`, `ruleset`, `classes`, `exceptions`, `detector`, `model`, `mode`, `outcome`, `classified_at`) | new: `patterns`, `sender`, `sender_basis`, `reasons`, `basis` |
| `ergebnis` `automatisch` · `freigabe` | `outcome` `auto` · `review` | |
| `entscheidung.herkunft` `person` · `automatisch` | `decision.origin` `grant` · `auto` | D84 |
| `wer` = `automatik@<regelwerk>` | `decided_by` = `policy@<ruleset>` | |
| Entscheidung `zuruecknehmen` · Rücknahme | decision `retract` · retraction | |
| `uebernahme` (Antwort) `automatisch` · `freigabe` · `uebernahme.art` (Bündel) | `adoption` `auto` · `review` · `adoption.kind` `auto` · `person` | |
| `gueltig` · `kennzeichnung` · `gruende` | `valid` · `marking` · `reasons` | |
| „automatisch übernommen am …, Quelle …" | "auto-adopted on <YYYY-MM-DD>, source <source id>" | |
| Gründe `zahlung` · `widerspruch` · `extern-sensibel` · `pruefung` · `tagesgrenze` · `modus` | `payment` · `contradiction` · `external-sensitive` · `review` · `daily-limit` · `mode` | D88 |
| Tagesgrenze · Kurzüberblick · Ausnahme-Seite · Schwärzungsvorschau | daily limit · digest · exceptions page · redaction preview (not built, D78) | |
| Absender intern · extern · `interne_absender` | sender `internal` · `external` · `internal_senders` | |
| Konfiguration `freigabe` (`modus`, `bereiche`, `klassen` `automatisch`·`freigabe`, `max_automatisch_je_tag`, `betrag_schwelle_eur`, `teilbaum_max_knoten`, `interne_absender`, `klassifizierer_modell`, `kurzueberblick` {`uhrzeit`, `ausgang`}) | `approval` (`mode`, `scopes`, `classes` `auto`·`review`, `max_auto_per_day`, `amount_threshold_eur`, `subtree_max_nodes`, `internal_senders`, `model_classifier`, `digest` {`time`, `output`}) | new: `authserv_ids` (D73) |
| `POST /v1/regeln/:kennung/zuruecknehmen` | `POST /v1/rules/:id/retract` | |
| `GET /freigabe/ausnahmen?bereich=` · `GET /freigabe/automatisch?bereich=&seit=` | `GET /approval/exceptions?scope=` · `GET /approval/auto?scope=&since=` | |
| MCP `regel_zuruecknehmen` (`kennung`, `grund`) | MCP `rule_retract` (`ref` with `@n`, `reason`) | CLI `groundnote rule retract` |
| `409 nicht-automatisch` · `422 geheimnis-erkannt` | `409 not-auto-adopted` · `422 secret-detected` | |

## Sealed entries ([architecture.md](architecture.md) §16, status: specified, not built)

Terms of [proposals/sealed-vault.md](proposals/sealed-vault.md), added ahead of PR 2 of its §17. Identifier
rule (decision O13, decided (a) on 2026-11-10): every identifier of the feature begins with `sealed`; the bare words `seal`,
`unsealed` and `redaction_seal` stay the tombstone's. Nothing of the feature is called vault: "vault" is
the key directory's second copy (above) and the feeders' token vault (`src/feeders/token-vault.ts`),
both readable by the service.

| German | English | Notes |
|---|---|---|
| versiegelter Eintrag | sealed entry (`sealed_entry`, id `<scope>-s<nnnn>`) | ref `groundnote:sealed/<scope>/<sid>[@<n>]`, internal `sealed/<scope>/<sid>@<n>`; one age file per version (`sealed_version`, `sealed_blob`); the whole is the sealed store (`src/sealed/`) |
| Art (versiegelt) · öffentliche Kennung | sealed kind (`sealed.kinds`, `SealedKind`) · public identifier | a sealed kind is a non-public identifier or document of a subject (person or organisation), a company's non-public tax number included (the operator's list: tax ID, social insurance number, ID card, driving licence, …); a public identifier (VAT ID, commercial register number and the like) is never a sealed kind and stays a profile field; from PR 6 the configuration check refuses known public identifiers as a kind (D427) |
| Schlüsselhalter | key holder (`key_holder`, id `h-<8>`) | kinds `always-on`, `interactive`, `recovery`; decrypts on its own machine and never sends a key; signs its statements with the `signing_key` of its entry in the signed chain, never with the channel's `auth_key` |
| Halter einrichten · Besitznachweis · Halter widerrufen | holder enrollment (`keyholder enroll start` · `answer` · `finish`, `sealed_enroll_challenge`) · proof of possession · holder revocation (`keyholder disable`, `revoked_at`) | the holder signs the challenge with its `auth_key` (namespace `groundnote-sealed-enroll`) and returns the nonce it decrypted from a blob to its recipient, once, within fifteen minutes; recovery holders are never registered (D425) |
| Antwort auf die Challenge (Halter-Rechner) | challenge answer (`keyholder enroll answer`) | on the holder's machine without the service: takes the decrypted blob on stdin, shows holder, instance and fingerprints and writes the nonce file only when the plaintext is exactly the nonce whose SHA-256 the signed challenge names (`sealed-enroll-blob-mismatch`), so the blob is no decryption oracle (D425) |
| Halterzustand · frischer Zustand | holder state (`state_dir`, `state.json` with `state_id`, `created_at`, `fresh`, `layout`) · fresh state (`fresh: true`) | the always-on holder's durable files, one `run` per directory under the lock `lock`; a directory with none of the core files starts fresh with a new `state_id`, one with a core file missing or unreadable is corrupt and never starts fresh; while fresh the holder releases and re-seals nothing, and only `keyholder resume` lifts it (architecture.md §16.14 4d-2) |
| Halter-Stopp | holder stop (`stop.d/`, `keyholder stop` · `resume`) | one file per stop outside the lock, set on the holder's machine without the host; read fresh at every gate, an unreadable one counts as set, one seen stays set in that process; `resume` removes exactly the files it read, only while the service is stopped (architecture.md §16.14 4d-2, P15) |
| Pin-Speicher (Bedienerrechner) | pin store (`src/sealed/pin-store.ts`, `groundnote sealed chain pin`) | per instance, scope and tier a JSON-lines file `{tier, epoch, sha256, set}` under `~/.config/groundnote/sealed-pins`, 0700/0600; the operator's pin is the anchor against a host that replaces the strict chain (architecture.md §16.5, D424) |
| Datums-Pin des Lesers | reader's date pin (`dates.jsonl`, `groundnote sealed dates`) | per version (sid, `n`) the hash of the signer's `SealedDates` (or null) and the two days a reader saw at its first look, in the pin store's directory of instance and scope; a later change is the alarm `sealed-dates-mismatch` (architecture.md §16.14 4e-4; D434) |
| Papierabgleich | paper comparison | at strict epoch 1 the person types the first 16 characters after `SHA256:` of the recovery signer's fingerprint and the first 20 hex characters of the recovery recipient's fingerprint from paper (D424) |
| Bestätigung (Unterzeichner · Regel) | confirmation (`SealedConfirm`; `confirmed.by` `signer` · `policy`) | a signer's confirmation of a version's blob hash, subject and label; only it allows a release outside `display`, and only while an operation's signed label equals the label of the version's confirmation with the greatest `at`; its label alone is host data (architecture.md §16.6); a policy confirmation (agreement rule at intake) makes a version `active` for sealing, masking and DMS clean-up, never for a release |
| Attestierung | attestation (`SealedAttest`, row in `sealed_blob_check`) | a holder's signed statement that it checked a blob (`structural`, `full`); proof of verification, the clean-up of a copy waits for a `full` one, a DMS original also for the holder's hash comparison; never a reason to release |
| Subjekt-Zeile | subject row (`sealed_version_subject`) | appended per version; the last row is the current subject and label, row 1 the subject sealed into the envelope; a label is the entity's confirmed name or, for an entity without one, its current name, which then is not confirmed and raises `sealed-subject`; whether the current label is confirmed is derived at every check; a later row only on a person's resolution or single confirmation of another name; no row follows a merge |
| bestätigter Name | confirmed name (of an entity) | name and aliases of the entity's newest version with a `review` `confirm` of `via = 'single'` (`POST /v1/reviews`), only that version's; an adopted, pending, `revert` or `archive` version does not count, and bulk confirm (`via = 'bulk'`) or a move request (`via = 'move'`) never sets one; the only name a subject row takes and V or the store's resolution matches at sealing, two or more confirmed matches leave a value `unresolved` (architecture.md §16.4) |
| Widerrufsquittung | revocation receipt (`SealedRevokeReceipt`, namespace `groundnote-sealed-revoke-receipt`) | a holder's statement, signed with its `signing_key`, that it received one revocation over the direct path: `instance`, `scope`, `holder`, `revoke_sha256` (SHA-256 of the revocation's signed bytes), `state_id` (the holder's current state, so a receipt of an earlier state clears nothing); sent by `always-on` and `interactive` holders, never by a `recovery` recipient; a receipt clears the signer tool's warning only for exactly that revocation and holder, and the warning names the holder stop; there is no revocation head and no freshness rule (D427) |
| Freigabeergebnis | release outcome (`SealedReleaseOutcome`, namespace `groundnote-sealed-outcome`) | the deciding holder's signed answer to one release request: `holder`, `release_id`, `op`, the ref with its version, `blob_sha256`, `released` or `denied`, a `reason` from the closed list of `release-denied` exactly for a denial, `sink`, `decided_at`; never a value, a `caller` value travels beside it; `expired` is the host's and unsigned (architecture.md §16.5, §16.14 4a) |
| Zustellmeldung | delivery report (`SealedDelivery`, namespace `groundnote-sealed-delivery`) | the holder's signed report that a released value reached its sink: `holder`, `release_id`, `op`, `sink`, `delivered_at` (§16.5) |
| Neuverschlüsselungslauf | re-seal run: start, map, end (`SealedResealStart`, `SealedResealMap`, `SealedResealEnd`, namespaces `groundnote-sealed-reseal-start`, `-map`, `-end`) | the holder's signed statements of one re-seal after a newly pinned epoch: the start names `run`, `tier`, `epoch` and the pinned set by `set_sha256`; one map per blob from `old_sha256` to `new_sha256` for `sid` and `n` (Q13); the end the `count` (§16.5, 16.14 4j) |
| Halterzustand | holder state (`SealedHolderState`, namespace `groundnote-sealed-holder-state`) | the holder's signed answer to the signer tool's probe: `holder`, its current `state_id` and the tool's `nonce`, so an old answer cannot be replayed (§16.5, 16.14 4h) |
| Widerrufsliste | revocation list (`SealedRevocationList`, namespace `groundnote-sealed-revocation-list`) | a signer's signed list of the strictly ascending `revoke_sha256` of every revocation of the scope its tool holds, for one `holder` and its `state_id`, once per fresh holder state; no revocation head and no freshness rule (D427, §16.14 4d-2) |
| Umbasierung · verworfene Epoche | rebase (`supersedes`: `base`, `base_sha256`, `voided`) · voided epoch (`voided_by`) | an epoch that builds on an earlier epoch `base` of its chain and voids every epoch after it, listed by set hash; checked exactly as the next epoch after `base`; a voided epoch stays stored but is never pinned, confirmed or sealed to; a rebase over a pin is a fork (`sealed-chain-fork`) (D423) |
| Beleg (für den Host) | pin evidence | where the host may seal: an epoch that counts and is a bootstrap (strict epoch 1 or a strict rebase on base 0) with a confirmation by one of its own interactive holders, or whose strict basis (`base`, for standard `strict_epoch`) and confirmer epoch (`base`, for standard on base 0 `strict_epoch`) have pin evidence and which has a stored `SealedPinConfirm` or a recovery signer (D423) |
| übernommen (von einem Halter) | taken | what a rebase may not void (`sealed-void-pinned`): an epoch that counts with a blob or pin evidence, or with a confirmation by a holder that is, with the same signing key, an interactive holder of the nearest epoch along the confirmer epochs that is itself taken or a bootstrap; a recovery signer counts only through pin evidence (D423) |
| Integritätsmanifest | integrity manifest (`SealedManifest`, namespace `groundnote-sealed-manifest`, ops tables `sealed_manifest`, `sealed_manifest_signature`) | instance-wide with a rising `seq`; the expected values of the host (`IntegrityValues`) and per scope and tier the epoch with its hash, signed per scope by a signer of that scope's strict chain (Q14); `groundnote sealed manifest` (§16.16, proposed) |
| Integritätsbericht · Integritätsmelder | integrity report (`IntegrityReport`, `report.json`, `GET /keyholder/v1/integrity`) · integrity reporter (`deploy/integrity-reporter/`) | the reporter runs as root on the host from a systemd timer and writes the current values into a directory mounted read-only into the container; the service serves them unsigned, so they are the service's word, `docker exec` included (§16.16) |
| Integritätstor | integrity gate (`integrityGate()`, `src/holder/integrity.ts`) | the always-on holder's check of report, manifest and its own pins before each release of 4i (reason `pre-check`) and hourly; a deviation (for the epochs only a fork), an unclear answer, a missing report or 2 hours without a successful check add a holder stop, a pin skew closes it without a stop at first; only at `ok` is a manifest accepted (§16.16) |
| Siegelkopf | sealing head (`sealingHead()`) | per chain the newest epoch with pin evidence (Beleg); strict epoch 1 and a strict rebase on base 0 only with a confirmation by one of their own interactive holders, every other epoch only while its strict basis and its confirmer epoch have pin evidence (D423) |
| Versiegeln | seal (`prepareSeal`, `commitSeal`, `POST /v1/sealed`) | a value goes into the padded envelope and is encrypted only to the recipients of the sealing head (`encryptionRecipients`); the commit reads head and seq again and refuses when either moved (`sealed-head-moved`, `sealed-entry-moved`) |
| Größenklasse | size bucket (`size_bucket`) | the padded length of the envelope in bytes: a multiple of 256 for a value, of 64 KiB for a document |
| Versiegeltes Subjekt | sealed subject (`sealed-subject`) | an entity that is the current subject of a sealed version; renaming it or a `same_as` link with it waits for a person and is never adopted; only the host raises it, outward it reads `review` |
| Empfängerprüfung (doctor) | `sealed-recipients` | doctor's check of the `sealed` block against the signed chains: tier, `min_tier` against `kind_floors`, the strict chain, a check again from epoch 1 and `/usr/bin/ssh-keygen`; warns for a chain without a sealing head (`sealing_head`); guards against operating errors, not against a root host (D426) |
| Unterzeichner | signer (`SealedSigner`, role `online` · `recovery`) | a person's SSH signing key (Secretive, Touch ID), never the login key, role `online`; plus an offline recovery signer, role `recovery`; listed only in the strict chain, at least one of each; only a recovery signer's epoch changes the signers |
| Empfängerkette · Epoche · Stufe | recipient chain (`sealed_recipient_set`) · epoch · tier `standard` · `strict` | the strict chain is the trust root (`signers`, `kind_floors`); a standard epoch names in `strict_epoch` the strict epoch whose signers it is checked against |
| Pin-Bestätigung | pin confirmation (`SealedPinConfirm`, namespace `groundnote-sealed-pin`, row in `sealed_pin_confirm`, D421) | the interactive holder's signed statement that a person compared old and new fingerprints and signers in its window; other holders and the CLI pin a later epoch only with it, except an epoch of the recovery signer |
| Strukturprüfung · Stanza | structural blob check (`checkBlobStructure`, `verify_kind: structural`) · stanza | compares a blob's age header with the signed set of its chain and epoch, without a key: one `X25519` or `p256tag` stanza per recipient, each `p256tag` tag of a distinct recipient; a swapped X25519 recipient and a forged tag pass (D422), so a tag only addresses a holder; only a full verify proves the checker's own stanza |
| Vorgang | operation (`sealed_operation`, `op-<12>`) | signed statement: purpose, refs, requesters, sinks, `max_releases`, `not_after` |
| Entsiegelung | release (`sealed_release`, `sealed_release_outcome`) | only inside an operation; sinks `endpoint:<id>`, `display`, `caller`, `restore` |
| Metadaten (versiegelt) · Liste über Zusammenführungen | sealed metadata (`SealedMeta`; `GET /v1/sealed`, `resolve`, `sealed_list`, `sealed_resolve`) · `merged_from` | what `read` sees of a version: kind, form, subject, status, origin, confirmation, tier, verification, the two days as stated by the host, a document's media type and size bucket; never value, label or blob hash. A list for an entity also shows the entries of entities merged into it, their subject unchanged, and names those entities' ids in `merged_from` (architecture.md §16.15 5b, proposed) |
| Siegel (des Grabsteins) | tombstone seal (`redaction_seal`) | **not** a sealed entry; closes a redaction tombstone (redaction.md §1). Deleting a sealed entry writes such a tombstone; prose says "tombstone seal" versus "sealed entry" |

## Trust levels ([architecture.md](architecture.md) §17, status: V1 built, rest proposed, D445)

| German | English | Notes |
|---|---|---|
| Vertrauensstufe · bestätigt · unbestätigt · Konflikt | trust level (`trust.level`) · `confirmed` · `unconfirmed` · `conflict` | read from status, decision, ask and conflicts, never stored (§17.2) |
| Bestätigungsgrund · Bestätigung durch eine Person · Bestätigung beim Gebrauch · Betreiber selbst · zwei Quellen · Modus | trust basis (`trust.basis`) · `person` · `operator_on_use` · `operator_self` · `two_sources` · `policy` | `null` while the statement is `proposed` |
| Auto-Bestätigungsgrund | trust ground (`approval.scopes.<s>.trust`: `operator-self`, `two-sources`; `classification.trust`) | opt-in per scope, also in mode `manual` (§17.3–§17.5) |
| Betreiber-Postfach | operator mailbox (`approval.operator_mailboxes`) | exact addresses whose sent folder a feeder reads, each declared `senders: "person-only"` |
| Sichtung | sighting (`source_sighting`, folder `sent` · `received`) | where a feeder found a mail; a feeder fact, not a header |
| eigener Text (einer Mail) | own text (`src/trust/own-text.ts`) | the mail text before the first reply or forward marker |
| Unabhängigkeitsprüfung · unabhängig · abhängig | independence check (`corroboration_check`) · `independent` · `dependent` | basis ids `indep-*` (§17.4) |
| Vertrauens-Nachlauf | trust follow-up (`src/decision/policy/trust-refresh.ts`) | re-resolves open proposals after a sighting or an independent corroboration |
| Bestätigungsanfrage · Anfrage zurückstellen | ask (`trust_ask`, MCP `rule_ask_operator`) · dismiss (`POST /approval/asks/:id/dismiss`) | files a request, confirms nothing; outcomes `confirmed`, `rejected`, `dismissed`, `adopted` |
| Nutzung · Nutzungszähler | use (pair of grant and zone day) · use count (`uses`, `uses_7d`) | counted from `search_log`, stored nowhere (§17.7) |
| Wochenliste | weekly list (`WeeklyList`; MCP `trust_weekly`, `GET /ops/trust/weekly`, `groundnote trust weekly`) | at most ten most used unconfirmed statements |
| Vertrauens-Nachlauf | trust follow-up (`rerunTrust`, `POST /ops/trust/:scope/rerun`, `groundnote trust rerun`) | adopts open proposals a trust ground carries now (architecture.md §17.5) |
| Stichprobe | weekly sample (`auto_sample`, `drawSample`, `trust_weekly.sample`) | up to `auto_sample.size` adoptions without a person, drawn by code each zone week for a person to judge (approval-modes.md §2 row 4b, D458) |
| Bremse | sample brake (`brakeOf`, `SAMPLE_BRAKE`, `groundnote approval brake release`) | engages when more than 20 % of at least 5 judged sample items of 28 days are wrong and then holds every adoption by mode or class until a person releases it (D458) |
| Stichproben-Richter | sample judge (`pendingItems`, `deliverJudgement`, `auto_sample_judgement`) | a model call without tools that classifies a sampled adoption against its stored source as right, wrong, advert or worthless; it only measures (D479); an external runner makes the call, the server renders the prompt and checks the answer (D490) |
| Neueinstufung | approval rerun (`rerunApproval`, `POST /ops/approval/:scope/rerun`, `groundnote approval rerun`) | classifies open, never-decided proposals again under the scope's current settings and adopts them where the outcome is `auto` (approval-modes.md §2, D455) |
| Nachprüfung der Zitatstütze | approval rejudge (`rejudgeQuotes`, `quote_rejudge`, `POST /ops/approval/:scope/rejudge`, `groundnote approval rejudge`) | asks the quote-support judge again for the extraction's open proposals held for `quote-support`, once per rule and source version; a `supported` for the current versions lifts the kept exception, adopts nothing and carries no trust ground (approval-modes.md §2, D470) |
| Verwerf-Regel | discard policy (`discard_policy`, `attestDiscardPolicy`, `applyDiscardPolicies`, `groundnote approval discard-policy`) | a declarative filter the person attests once (with the dry-run count they saw); the instance then rejects matching held proposals whose current first exception is `volume`, never adopts (approval-modes.md §17, D465) |
| Bestätigung einer Verwerf-Regel | attestation of a discard policy (`discard_policy_attestation`) | the person's `person:N`, the policy hash, the dry-run count, the hash of the matched set and the highest `rule.seq` at that moment; the set itself is `discard_policy_member`, the only proposals the policy rejects |
| Hinweis-Grenze: „Eine Aussage ist Hinweis, nie allein Grundlage für Geld, Frist oder Außenwirkung, außer eine Person hat sie bestätigt.“ | `TRUST_LIMIT` | English text verbatim in §17.6; keyed on `trust.basis` `person` or `operator_on_use` (#404) |
| Anteil falscher unbestätigter Treffer | `unconfirmed_wrong` | wrong = a person's later reject or revoke (§17.8) |
| Antwort auf eine Nachfrage in einer eigenen Oberfläche | answer to an ask (`answerAsk()` in `src/decision/answer-ask.ts`, `access.delegate`) | a person's yes or no to an open ask, passed on by a front end that signs who answers (architecture.md §17.6a, D500) |
| Bestätigen beim Gebrauch (durch den Betreiber) | attest (`attest()` in `src/decision/attest.ts`; MCP `rule_attest`, CLI `groundnote rule attest`) | person grants only; MCP needs the person's own answer by elicitation, the CLI a terminal (§17.6) |
