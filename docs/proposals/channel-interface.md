# Kanal-Schnittstelle: Quellen standardisiert hinein, Wissen standardisiert hinaus (Vorschlag, nicht gebaut)

Status: Vorschlag, nichts davon gebaut. Basis: `origin/main` bei b1b94441 (0.2.0, 2026-12-02). Externe Angaben mit
Abrufdatum 2026-12-03 stehen unter [Quellen](#quellen); was dort nicht belegt ist, steht in §8.

Anlass: Entscheidung des Projektverantwortlichen vom 2026-12-03 (sinngemäß): Jeder Nutzer entscheidet selbst, wie er
seine Kanäle anbindet, ob über einen offiziellen Claude-Connector (Microsoft 365, Gmail …), einen eigenen MCP-Server oder
eine ganz andere Lösung. Groundnote stellt nur die Schnittstelle sauber dar, damit alles standardisiert hinein- und
hinausgeht. Damit entfällt die frühere Empfehlung „eingebauter Zubringer `graph-delegated` plus Admin-App“ für den
Erstnutzer; [setup-first-user.md](setup-first-user.md) §3.3 verweist jetzt hierher.

Empfehlung in einer Zeile: **Die Produktgrenze sind zwei vorhandene Verträge, `SourceRequest` über `POST /v1/sources`
hinein und die MCP-Lesewerkzeuge plus `POST /v1/search` hinaus. Groundnote ergänzt nur, was einer Anbindung über einen
Claude-Agenten fehlt: die MCP-Werkzeuge `source_store` und `source_known` für Personen-Grants und eine Angabe je Scope,
welche Kanäle von außen gespeist werden. Der Erstnutzer bindet Microsoft 365 über den offiziellen Connector oder das
M365-MCP seines Arbeitgebers in einer stündlichen Claude-Routine an, ohne eigene App-Registrierung.**

Die Empfehlung steht unter den offenen Entscheidungen E1 (wer über MCP einliefern darf), E2 (Quellarten) und E3
(Schutz gegen gelenkte Scopes), §7, und unter der Vorprüfung V0 (liefert der Connector die Internet-Message-ID?), §6.

## 1. Heute

| Was | Stand | Beleg |
|---|---|---|
| Eingang über HTTP | `POST /v1/sources`, Kanal `api`, Recht `propose` | `src/http/routes/sources.ts:20`, `:120-138`; `docs/architecture.md:975` |
| Eingang über die CLI | `sources add` und `sources import` rufen dieselbe Route | `docs/cli.md:71-73`, `src/ops/cli-routes.ts:28` |
| Eingang über MCP | **keiner**: kein Werkzeug speichert eine Quelle; die Doku sagt es selbst | `ls src/mcp/tools` (kein `source-*`), `docs/agents.md:45-69`, `docs/m365.md:172` |
| Prompt `import_from_connector` | Ablauf für einen Agenten mit M365-Connector; speichert über CLI oder HTTP mit dem Credential der Person, „never on a schedule“ | `src/mcp/prompts.ts:157`, `:162`, `:260-272` |
| Rechte | `store_source` braucht `propose`; `mcp` erlaubt `read`, `propose`; `api` erlaubt Personen und Dienste, `mcp` Personen und Agenten | `src/auth/scope-check.ts:71`, `:117`, `:119`, `:144`, `:146` |
| Agent-Grants | nur Lesen, abschließende Liste ohne `store_source` | `src/auth/scope-check.ts:154-167`, `docs/architecture.md:697-699` |
| Quellarten | `mail`, `jamie`, `chat`, `notion`; keine allgemeine Besprechung, kein Dokument | `src/domain/source-schemas.ts:137` |
| MCP-Client in Groundnote | keiner: `src/` importiert `@modelcontextprotocol/sdk/client` nirgends | `rg "modelcontextprotocol/sdk/client" src` ohne Treffer |
| „Nicht angebunden“ | zählt nur eingebaute Zubringer und Konnektoren; eine Anbindung von außen gilt als nicht angebunden | `src/knowledge/connected.ts:7-39`, `src/contracts/output.ts:43` |

Folgen: (a) Ein Claude-Agent, der nur MCP-Server sieht (claude.ai, Routine), kann heute lesen, aber nichts einliefern.
(b) Wer von außen einliefert, bekommt in jeder Antwort trotzdem „Outlook nicht angebunden“ zu lesen. (c) Der
Eingangsvertrag selbst ist vollständig und hält; es fehlt nur der MCP-Zugang zu ihm.

## 2. Eingangsvertrag

### 2.1 Wege hinein

| Weg | Für wen | Recht, Grant-Arten | Beleg |
|---|---|---|---|
| `POST /v1/sources` | Skripte, Systeme, Zubringer von Dritten | `propose`; Person (Access-JWT) oder Dienst (Bearer `gn_` oder Access-Service-Token) | `docs/architecture.md:692`, `:721` |
| `groundnote sources add`, `sources import` | Betreiber, Skripte, Agenten mit Shell | wie oben; `import` sendet `new_version=refuse` | `docs/cli.md:71-73`, `src/http/routes/sources.ts:51-52` |
| MCP `source_store` (neu, §2.9) | Claude-Agenten mit Connector, auch in Routinen | `propose`; nur Personen-Grants | Lücke |

### 2.2 Schema

Vertrag ist `SourceRequest` (`src/domain/source-schemas.ts:134-167`), streng (`.strict()`), Owner `domain/source-schemas.ts`,
einziger Schreiber der Quelle `storeAndRefresh` (`src/http/routes/sources.ts:84`). Kurzfassung:

```ts
SourceRequest = {
  scope: ScopeName,                                   // genau ein Scope (§2.5)
  source: Mail | Chat | Jamie | Notion,               // Unterscheidung über kind
  text?: string (1..5_000_000),                       // nur mail; mail braucht text oder einen Anhang mit text
  segments?: Segment[] (1..20_000),                   // Pflicht für chat, jamie, notion; start_s nicht fallend
  attachments: AttachmentIn[] (0..200),               // vollständig, auch unlesbare
  participants?: Participant[] (0..500),              // chat, jamie
}
Mail  = { kind: "mail", id: "mail:<Internet-Message-ID>", title: string|null, occurred_at: Instant (UTC, Z),
          sender: string|null, thread: MailId|null, link: http(s)-URL|null, auth?: MailAuth }
Chat  = { kind: "chat", id: "chat:<Chat-ID des Anbieters>:<ID der ersten Nachricht des Tages>", title, occurred_at,
          sender, link }
```

Belege: Mail `src/domain/source-schemas.ts:74-86`, Chat `:99-108`, Jamie `:88-97`, Notion `:114-123`, Anhang `:37-50`,
Segment `:52-60`, Teilnehmer `:131`, `MailAuth` `:66-71`; Kennungen `src/domain/schemas.ts:99`, `:101`, `:109-112`;
Zeitstempel UTC `docs/architecture.md:1029`. Ein Chat ist eine Quelle je Chat und Kalendertag in `config.zone`
(`docs/feeders.md:630-640`). Steuerzeichen außer Tab, CR, LF sind verboten, in Bezeichnungen (Titel, Absender, Sprecher,
Dateiname) auch unsichtbare Formatzeichen (`src/domain/source-schemas.ts:13`, `:34-35`; `docs/feeders.md:563-566`).
**Die API bleibt streng, der Erzeuger korrigiert** (`docs/feeders.md:560`): wer die Route ruft, ersetzt solche Zeichen
selbst.

### 2.3 Grant und Rechte

`store_source` braucht `propose` (`src/auth/scope-check.ts:71`), geprüft vor dem ersten gelesenen Byte und unabhängig vom
Scope im Körper (`src/http/routes/sources.ts:123`). Den eigenen Stand lesen (`GET /v1/sources/:id`) braucht ebenfalls
`propose` und zeigt nur eigene Quellen (`src/auth/scope-check.ts:72`, `docs/architecture.md:976`).

### 2.4 Kennung, Idempotenz, Versionen, Korrekturen

- **Die Kennung ist die stabile Kennung beim Anbieter**: Mail die Internet-Message-ID, Chat die Chat-ID plus erste
  Nachricht des Tages. Dieselbe Mail auf zwei Wegen ist eine Quelle; wer zuerst speichert, besitzt sie
  (`docs/m365.md:22-23`, `docs/feeders.md:593-595`).
- **Wiederholung**: gleicher Grant, gleicher Inhalt → `200 {created: false}`, nichts geschrieben (`docs/feeders.md:530`).
  Eine Anbindung darf also jedes Fenster großzügig überlappen lassen, **sofern sie die Kennung des Anbieters kennt**.
  Liefert ein Connector keine Internet-Message-ID, muss der Agent eine Kennung bilden, die das Schema annimmt
  (`src/domain/schemas.ts:109-112`): dann tragen Überlappung und `source_known` nicht mehr, und still entstehen Duplikate,
  auch gegenüber anderen Wegen. Das prüft V0 vor C2 (§6).
- **Korrektur**: gleicher Grant, anderer Inhalt → neue Version `n+1` mit `changes`, danach prüft Groundnote die Regeln
  dieser Quelle neu (`docs/feeders.md:531`, `:542-551`, `:947`). `thread` und `auth` bleiben ab Version 1 fest
  (`409 source-conflict`, `:529`).
- **Fremder Grant mit derselben Kennung**: landet auf einer eigenen Spur, Antworten wie bei einer unbekannten Kennung
  (`docs/feeders.md:532-535`, `:579-585`).
- **Gelöscht**: eine Kennung mit Grabstein (nach Schwärzung) → `409 source-conflict` (`docs/feeders.md:536`). Löschen beim
  Anbieter löscht in Groundnote nichts; es gibt keinen Löschweg für Zubringer (gleiche Grenze wie `docs/m365.md:157`).

### 2.5 Scope

Genau ein `scope` je Anfrage; er muss im Grant stehen, sonst `403 scope-not-allowed`, gleich ob es ihn gibt
(`docs/architecture.md:743-745`, `src/http/routes/sources.ts:74`). Welche Quelle in welchen Scope gehört, entscheidet die
Anbindung; Groundnote leitet nicht um.

### 2.6 Größe, Takt, Budget

- Körper höchstens 10 MiB über HTTP (`src/http/route-context.ts:8`), Text zusammen höchstens `limits.source_max_bytes`
  (Vorgabe 2 MiB), ein Segment höchstens `segment_max_bytes` (64 KiB); was darüber liegt, wird nie gekürzt und nicht
  gespeichert (`docs/feeders.md:568`, `:575`).
- Lesebudget je Grant 10 MiB, je Instanz 30 MiB; ohne Platz `503 source-busy` mit `Retry-After: 90`
  (`docs/architecture.md:1085-1095`, `src/http/routes/sources.ts:41-49`).
- Takt: `requests_per_minute` (Vorgabe 60) je Grant auf `/v1` (`src/config/file.ts:206`, `src/http/app.ts:183-199`).
- Kosten in Groundnote: jede neue Version erzeugt einen Extraktionsauftrag (`src/http/routes/sources.ts:94`,
  `src/feeders/ingest.ts:84-90`); die Extraktion zählt gegen `extraction_usd_month` je Scope
  (`docs/guide/extraction.md:67-68`).

### 2.7 Fehlercodes

| Code | Status | Bedeutung | Anbindung tut |
|---|---|---|---|
| `validation-failed` | 400 | Form falsch (Kennung, Link, Schema-Maxima) | Anfrage korrigieren |
| `unauthorized` | 401 | kein aktiver Grant | Anmeldung erneuern |
| `channel-not-allowed`, `scope-not-allowed` | 403 | Recht oder Scope fehlt | Betreiber fragen, nicht wiederholen |
| `payload-too-large` | 413 | Körper über der Grenze | Quelle teilen geht nicht; auslassen und melden |
| `read-timeout` | 408 | Körper kam nicht in 90 s | später erneut |
| `source-conflict` | 409 | `thread`/`auth` geändert, Grabstein | nicht wiederholen, melden |
| `source-control-char`, `mail-no-text`, `source-too-large` | 422 | Steuerzeichen, Mail ohne lesbaren Text, zu groß | ersetzen bzw. auslassen |
| `rate-limited` | 429 | Takt überschritten | `retry_after_s` abwarten |
| `source-busy` | 503 | Lesebudget voll | `Retry-After` abwarten |
| `scope-locked` | 503 | Scope-Datei gesperrt | Betreiber melden |

Belege: `src/http/routes/sources.ts:31-49`, `:105-107`; `docs/architecture.md:975`, `:743-756`; `docs/feeders.md:563-571`.

### 2.8 Herkunft und Absender

Eine Mail gilt nur dann als intern, wenn ein Dienst-Grant oder ein eingebauter Zubringer sie mit bestandenen
`Authentication-Results` gespeichert hat (`docs/approval-modes.md:324-330`). Jede Quelle eines Personen-Grants ist extern,
was immer sie trägt. Damit ist ein eingeschleustes `auth` über einen Personen-Grant wirkungslos (FE19,
`docs/security/threat-model.md:435`).

### 2.9 Lücke: MCP-Werkzeuge `source_store` und `source_known`

Kontext: Ein Claude-Agent in claude.ai oder einer Routine sieht nur MCP-Server; ohne Werkzeug kann er nicht einliefern
(`docs/m365.md:172`). Der Kanal `mcp` trägt `propose` schon (`src/auth/scope-check.ts:117`), die Operation
`store_source` auch (`:71`).

Entscheidung (unter E1): zwei neue Werkzeuge für **Personen-Grants**, als schmale Teilmenge von `POST /v1/sources`.
Neue Bezeichner Englisch; vorhandene Namen (`SourceRequest`, `SourceStored`, Fehlercodes) bleiben wörtlich.

```ts
// src/mcp/tools/source-store.ts (neu). Owner der Eingabe: der aufrufende Personen-Grant.
// Einziger Schreiber der Quelle bleibt storeAndRefresh. Route und Werkzeug rufen denselben Weg: storeSource
// (src/http/routes/sources.ts:70) wird aus der Route herausgelöst; das Werkzeug baut die Route nicht nach.
// MailSource und ChatSource werden dafür exportiert (src/domain/source-schemas.ts:74, :99).
const MailSourceIn = MailSource.omit({ auth: true });         // auth gibt es hier nicht: strict → Eingabefehler
const SourceStoreInput = z.strictObject({
  scope: ScopeName,
  source: z.discriminatedUnion("kind", [MailSourceIn, ChatSource]),   // jamie, notion nur über ihre Zubringer
  text: SourceRequest.shape.text, segments: SourceRequest.shape.segments,
  attachments: SourceRequest.shape.attachments, participants: SourceRequest.shape.participants,
});                                                            // danach dieselben Prüfungen wie die Route (§2.2, §2.7)
const SourceStoreResult = SourceStored.extend({                // SourceStored: src/domain/source-schemas.ts:340
  extraction_queued: z.boolean(),                              // neu, Owner das Werkzeug: hat dieser Aufruf einen Auftrag erzeugt
});

// src/mcp/tools/source-known.ts (neu): spart Token, bevor der Agent einen Text noch einmal schreibt.
const SourceKnownInput = z.strictObject({ scope: ScopeName, ids: z.array(z.union([MailId, ChatId])).min(1).max(100) });
const SourceKnownResult = z.strictObject({
  known: z.array(z.strictObject({ id: z.string(), version: z.number().int().min(1) })),
});   // nur eigene Quellen und eigene Spuren (R3, docs/feeders.md:579-585); eine fremde Kennung fehlt wie eine unbekannte
```

| Punkt | Festlegung | Beleg |
|---|---|---|
| Recht | `source_store` → `store_source` (`propose`), `source_known` → `read_source` (`propose`) | `src/auth/scope-check.ts:71-72` |
| Grant-Arten | nur Personen; `AGENT_OPERATIONS` bleibt unverändert, ein Agent-Grant sieht die Werkzeuge nicht | `src/auth/scope-check.ts:154-167` |
| Größe | eine MCP-Anfrage hat 256 KiB wie heute; größere Quellen gehen über `POST /v1/sources` | `src/http/route-context.ts:7`, `src/http/app.ts:214-220` |
| Takt | `grant_requests_per_minute` zählt jede Nachricht; neu höchstens 10 `source_store` je POST wie bei `propose_rule` | `src/config/file.ts:207`, `src/http/mcp-limit.ts:17` |
| Ausgabe | wie jede MCP-Antwort: `structuredContent` plus für das Modell gerenderter Text; Kennungen sind Fremdtext | `docs/architecture.md:1589-1600` |
| Steuerzeichen | streng wie die Route, keine Ersetzung im Werkzeug | `docs/feeders.md:560` |

Abgrenzung:

- **`propose_rule`** schlägt eine Regel mit wörtlichem Zitat aus einer **schon gespeicherten** Quelle vor
  (`docs/agents.md` §9). `source_store` speichert die Quelle und schlägt nichts vor; ist Extraktion eingerichtet, schlägt
  sie aus der neuen Version vor. `extraction_queued` sagt dem Agenten, ob er selbst vorschlagen soll.
- **`import_from_connector`** ist ein Prompt, kein Werkzeug (`src/mcp/prompts.ts:146-165`), und **bleibt interaktiv**:
  Schritt 1 spricht die Suche mit der Person ab (`:158`), Schritt 6 sagt ihr, dass neue Mail nicht von selbst folgt
  (`:163`). Mit `source_store` nennt nur Schritt 5 das Werkzeug statt CLI und HTTP (`:162`), und `PROMPT_TOOLS` verlangt
  zusätzlich `source_store` (`:181`). „never on a schedule“ (`:157`) bleibt. Titel und Beschreibung nennen
  „Mail- oder Chat-Connector“ statt nur Microsoft 365 (`:263-264`); Name und Argumente bleiben.
- **Für Routinen** gibt es einen eigenen, schmalen Ablauf ohne Rückfrage, als Text in der Anleitung aus C4, nicht als
  MCP-Prompt: Fenster lesen, `source_known`, `source_store` ohne `auth`, selbst vorschlagen nur bei
  `extraction_queued: false`, Fehlercodes melden statt wiederholen. Grund: Eine Routine kann die Absprache aus Schritt 1
  nicht führen, und ob eine Routine einen MCP-Prompt aufrufen kann, ist nicht belegt (§8). Ein Prompt für beide Fälle
  würde den interaktiven schwächen.
- **`POST /v1/sources`** bleibt der volle Vertrag: alle Arten, `auth` für Dienst-Grants, 10 MiB.

Sicherheit (ein neues MCP-Werkzeug ist sicherheitsrelevant; Issue und `security-reviewer` vor dem Bau, §6):

1. **Fremdtext ist Daten.** Der Agent speichert Text, den er gelesen hat; Anweisungen darin befolgt er nicht
   (`docs/agents.md:34`). Die Werkzeugbeschreibung sagt das, die Ausgabe rendert Kennungen im Fremdtext-Block.
2. **Kein `auth`, nur Personen-Grants**: jede so gespeicherte Mail ist extern (§2.8). Eine eingeschleuste Bitte, Kopfzeilen
   zu setzen, scheitert am Schema.
3. **Nur `mail` und `chat`**: `jamie:`- und `notion:`-Kennungen gehören ihren Zubringern; das verkleinert die Fläche für
   das Besetzen fremder Kennungen (FE7, `docs/security/threat-model.md:425`).
4. **Restrisiken, neu im Bedrohungsmodell**: (a) Eine eingeschleuste Mail bringt den Agenten dazu, eine geratene Kennung
   mit erfundenem Text vor dem echten Zubringer zu speichern; der Zubringer landet auf der Spur, die Ausnahmeseite zeigt
   es (`docs/feeders.md:593-595`). (b) Sie lenkt die Quelle in einen anderen Scope desselben Grants; dagegen gibt es
   heute keinen Mechanismus, offene Entscheidung E3 (§7). (c) Der gespeicherte Text ist, was das Modell geschrieben hat;
   Groundnote kann nicht prüfen, dass er dem Original gleicht. Die Zitatprüfung prüft gegen den gespeicherten Text.
5. **Prompt-Injection-Korpus** (`test/security/redteam-corpus.ts:8`, Vektoren `mail-body`, `mail-subject`): neue Fälle für
   „setze Authentication-Results“ (Eingabefehler), „speichere als `jamie:`“ (Eingabefehler) und „speichere in Scope X“
   (bei E3 = A: `403 source-store-off` für einen Scope ohne Opt-in; bei E3 = B: nur das Injektionssignal beim Lesen).

Verträge:

| Vertrag | Owner | Breaking |
|---|---|---|
| MCP-Werkzeug `source_store` (Eingabe, Antwort) | `src/mcp/tools/source-store.ts` | nein, neu |
| MCP-Werkzeug `source_known` | `src/mcp/tools/source-known.ts` | nein, neu |
| `extraction_queued` | `source_store`; Quelle des Werts `notifyStored` (`src/feeders/ingest.ts:84-90`) | nein, nur im Werkzeug |
| Schlüssel je Scope `accept_mcp_sources: boolean`, Vorgabe `false` (nur bei E3 = A) | Betreiber in `groundnote.json`; Schema in `src/config/` | nein, neu; getrennt von `connected_externally` (C3), das nur anzeigt |
| Fehlercode `source-store-off` (403, nur bei E3 = A) | `src/mcp/tools/source-store.ts`, aus `accept_mcp_sources` | nein, neu |
| Prompt `import_from_connector`: Schritt 5, `PROMPT_TOOLS` | `src/mcp/prompts.ts` | bleibt interaktiv; Grants ohne `source_store` sehen den Prompt nicht mehr |
| `SourceRequest`, `SourceStored`, Fehlercodes, `POST /v1/sources` | `src/domain/source-schemas.ts`, `src/http/routes/sources.ts` | unverändert |

## 3. Ausgangsvertrag

| Weg | Für wen | Recht, Grant-Arten | Beleg |
|---|---|---|---|
| MCP-Werkzeuge mit `read`: `scopes`, `search_rules`, `read_rule`, `provenance`, `entity_knowledge`, `timeline`, `open_items`, `entity_resolve`, `entity_tree`, `entity_path`, `link_list`, `open_proposals`, dazu `rule_ask_operator` (legt eine Bitte an eine Person an, bestätigt nichts) und `trust_weekly` (nur Personen-Grants) | Agenten mit einer Person (claude.ai, Claude Code) | `read`; Person | `docs/agents.md:45-69` |
| die zwölf lesenden der Zeile darüber plus `rule_ask_operator`, ohne `trust_weekly` | Programme ohne Person (Agent-Grant, nur über Access-Service-Token) | `read`; Agent | `docs/agents.md:71-75`, `docs/architecture.md:690` |
| `POST /v1/search` (`SearchRequest` → `SearchResponse`) | Skripte, Systeme | `read`; Person oder Dienst | `docs/architecture.md:983`, `:1243-1253` |
| `GET /v1/rules`, `GET /v1/rules/:id`, `GET /v1/provenance/:id`, Feedback | Skripte, Systeme | `read` | `docs/architecture.md:984-987` |

Jede Antwort trägt `coverage`, `not_connected` und `live`; Fremdtext steht über MCP in markierten Blöcken, jede Aussage
trägt `trust` (`docs/agents.md:34-38`, `docs/architecture.md:1589-1600`). Eine Anbindung baut darauf so: ein
Claude-Agent über MCP, alles andere über `/v1/search` mit einem Dienst-Grant mit `read`.

**Lücke `not_connected`.** Heute leitet Groundnote „angebunden“ nur aus eingebauten Zubringern und Konnektoren ab
(`src/knowledge/connected.ts:7-39`). Wer Outlook über eine Routine einliefert, liest in jeder Antwort trotzdem „Outlook
nicht angebunden“. Entscheidung: ein optionaler Schlüssel je Scope, Owner der Betreiber in `groundnote.json`, zum Beispiel
`connected_externally: Channel[]` mit den Werten aus `src/contracts/output.ts:43`; `notConnected` zählt ihn mit. Kein
Ableiten aus zuletzt gespeicherten Quellen: eine Mail-Kennung sagt nicht, aus welchem Kanal sie kam
(`src/domain/schemas.ts:109-112`). Breaking in der Bedeutung: ein erklärter Kanal fehlt danach in `not_connected`.

## 4. Referenz-Anbindungen

| | (a1) Claude-Routine in der Cloud | (a2) Claude Code auf eigenem Server | (b) eigener MCP-Server | (c) eigenes Skript | (d) eingebaute Zubringer |
|---|---|---|---|---|---|
| Wer stößt an | Zeitplan, höchstens stündlich, oder von Hand [K1] | systemd-Timer oder cron, beliebig oft | wie (a1) oder (a2) | cron des Nutzers | Groundnote selbst (`poll_minutes`, Webhooks) |
| Wo läuft es | Anthropic-Cloud, auch bei zugeklapptem Laptop [K1] | eigener Server | wie (a1) oder (a2) | beliebig mit Netz zu Groundnote | im Groundnote-Dienst |
| Lesen | offizieller Connector der Routine, Vorgabe: alle verbundenen [K1] | Connectoren in `claude -p` nur mit claude.ai-Anmeldung, nicht mit `setup-token` [K2], [K4] | als Custom Connector in claude.ai [K3] oder per `.mcp.json` in Repo-Routinen [K1] | eigene API des Anbieters | `graph`, `graph-delegated`, `gmail`, `imap`, `jamie`, Notion (`src/knowledge/connected.ts:7-28`) |
| Einliefern | `source_store` über Groundnote als Custom Connector | `source_store` über denselben Custom Connector (Folgerung: hinter Access liest `/mcp` keinen Bearer, `docs/architecture.md:723`) | `source_store` | `POST /v1/sources` mit Dienst-Grant | intern |
| Was Groundnote braucht | öffentliche HTTPS-Adresse auf 443 [K3]; ein Personen-Grant hinter Access braucht OAuth (`docs/architecture.md:690`, `:723`): Tunnel plus Access mit Managed OAuth [K11], `docs/architecture.md:971`; §2.9 | wie (a1) | wie (a1) | Dienst-Grant mit `propose` | Konfiguration des Zubringers |
| Im Tenant (M365) | Global Admin autorisiert den Connector einmal; Transkripte brauchen den Teams-Admin [K7] | wie (a1) | was der Betreiber des Servers vereinbart hat | eigene App-Registrierung | `graph-delegated`: im Standard-Tenant Admin-Zustimmung für `Mail.Read`, `Chat.Read` [K10] |
| Kosten | Abo-Kontingent je Lauf, höchstens 100 geplante Läufe je Stunde und Konto [K1]; Token für Lesen und erneutes Schreiben jedes Texts (Folgerung); Extraktion in Groundnote (§2.6) | Abo-Kontingent; Server ohnehin da | wie (a1) oder (a2) | keine in Groundnote außer Extraktion | keine außer Extraktion |
| Risiken | Research Preview [K1]; Auto-Modus mit Klassifikator, manche Aktionen warten auf den Nutzer [K1]; Text-Treue (§2.9 Nr. 4c) | Anmeldung verlängert sich durch Nutzung nicht, Neuanmeldung per SSH mit kopierter URL [K4]; Consumer Terms § 3 Nr. 7 [K8], „ordinary, individual usage“ [K9] | Werkzeuge und Kennungen des Fremdservers unbekannt | eigener Code; `auth` mit Dienst-Grant kann intern machen (§2.8), also nie Modellausgabe ungeprüft senden (FE19) | wie heute |

**Ist `import_from_connector` heute schon (a1)?** Nein. Nur die Schritte 2–4 passen (`src/mcp/prompts.ts:159-161`).
Schritt 1 setzt eine Person voraus, die die Suche abspricht (`:158`), Schritt 6 sagt ihr, dass nichts von selbst folgt
(`:163`), und der Prompt schließt einen Zeitplan aus (`:157`). Schritt 5 verlangt CLI oder HTTP mit dem Credential der
Person (`:162`), das eine Routine nicht hat (`docs/m365.md:172`); ein billiger Abgleich schon gespeicherter Kennungen
fehlt (`source_known`). Deshalb bleibt der Prompt interaktiv, und Routinen bekommen den eigenen Ablauf aus §2.9.

**(d) bleibt** eine gleichrangige Option: läuft ohne Claude, liest nur das eigene Postfach (`docs/m365.md:13`) und braucht
im fremden Tenant dieselbe Admin-Entscheidung wie zuvor.

## 5. Weg für den Erstnutzer

Randbedingungen: fremder M365-Tenant, kein Dauerrechner, eigener Linux-Server, Claude-Abo.

**Vorbehalt:** Der Weg gilt nur, wenn V0 (§6) zeigt, dass der gewählte Connector oder das M365-MCP die
Internet-Message-ID jeder Mail liefert (für Chats die Chat- und Nachrichten-IDs). Sonst trägt Schritt 4 nicht (§2.4),
und es bleibt der eingebaute Zubringer (§4 (d)).

1. Groundnote auf dem Server hinter Cloudflare Tunnel plus Access mit Managed OAuth, wie
   [setup-first-user.md](setup-first-user.md) §2.2. Das ist hier Pflicht: claude.ai erreicht einen Custom Connector nur
   über öffentliches HTTPS auf 443 [K3], und ein Personen-Grant hinter Access braucht OAuth (`docs/architecture.md:690`,
   `:723`).
2. Groundnote in claude.ai als Custom Connector hinzufügen; Personen-Grant mit `read` und `propose` für den Scope.
3. Microsoft 365, eine von zwei Varianten:
   - **Offizieller M365-Connector**: keine App-Registrierung durch den Nutzer oder das Projekt. Hat der Tenant den
     Connector noch nicht freigegeben, muss ein Global Admin ihn einmal autorisieren [K7]. Ohne diese Freigabe geht
     dieser Weg nicht.
   - **M365-MCP des Arbeitgebers** als Custom Connector [K3]: was der Nutzer dafür braucht, legt dessen Betreiber fest
     (nicht belegt, §8).
4. Eine Routine, stündlich [K1]: liest neue Mails und Chats eines überlappenden Fensters, gleicht mit `source_known` ab,
   liefert mit `source_store` in den Scope ein. Extraktion läuft auf dem Server ([setup-first-user.md](setup-first-user.md) §2.3); ohne
   Extraktion schlägt die Routine selbst mit `propose_rule` vor (`extraction_queued: false`).
5. Ersatz, falls Routinen nicht verfügbar sind: dieselbe Aufgabe als Timer mit `claude -p` auf dem Server, angemeldet per
   `/login` (nicht `setup-token`), Grenzen siehe §4 (a2).

Bleibt beim Tenant-Betreiber (nicht Groundnote): die Freigabe des Connectors oder des MCP-Servers, und ob Arbeitspost
über ein privates Abo und einen privat betriebenen Server verarbeitet werden darf.

## 6. Schnitt in PRs

**V0, Vorprüfung vor C2 (Test am Connector, kein PR):** Eine Testmail in einem Testpostfach über den M365-Connector (und,
falls gewählt, über das M365-MCP des Arbeitgebers) lesen und prüfen, ob die Antwort die Internet-Message-ID mit spitzen
Klammern zeigt und ob zwei Läufe dieselbe zeigen; für einen Teams-Chat dasselbe mit Chat- und Nachrichten-ID. Ergebnis mit
Datum und Connector-Stand in C2 und C4 festhalten. Fällt V0 negativ aus, wird C2 für diesen Connector nicht gebaut, und
§5 fällt auf den eingebauten Zubringer zurück.

Reihenfolge: C1 und PR 1 sofort; V0 sofort; Issue zu C2 sofort, Bau nach V0, Issue, E1 und E3; C3 unabhängig
davon parallel; C4 nach C2 und C3; PR 6 nach
C4. D-Nummern vergibt jeder PR beim Bau gegen `main`.

| PR | Umfang (Pfade) | Abnahme (prüfbar) | Freigabe/Scope/Auth |
|---|---|---|---|
| **C1** `docs(proposals): channel interface` | dieses Dokument, `docs/proposals/setup-first-user.md` (angeglichen), `site/src/docs-nav.mjs` (`EXCLUDED`) | Manifest-Check grün (`site/build.mjs:55`, `:209`) | nein |
| **C2** `feat(mcp): store and check sources over MCP` | `src/mcp/tools/source-store.ts`, `source-known.ts` (neu), `src/http/routes/sources.ts` (`storeSource` als gemeinsamen Weg herauslösen, `:70`), `src/domain/source-schemas.ts` (`MailSource`, `ChatSource` exportieren, `:74`, `:99`), `src/mcp/server.ts`, `src/http/mcp-limit.ts`, `src/feeders/ingest.ts`, `src/mcp/prompts.ts`; bei E3 = A der Schlüssel `accept_mcp_sources` im Konfigurationsschema in `src/config/` und in `docs/configuration.md`; `docs/architecture.md` §9, `docs/agents.md` §2 und §10, `docs/m365.md:14`, `:159-177`, `docs/security/threat-model.md` (FE7 erweitert, neue FE für §2.9 Nr. 4), `docs/abweichungen.md`; Tests in `test/mcp/`, `test/security/` | (1) Dieselbe Anfrage über das Werkzeug und über `POST /v1/sources` ergibt dieselbe Version (gleicher Hash) und dieselben Codes; (2) `source.auth`, `jamie`, `notion` → Eingabefehler, nichts gespeichert; (3) Agent-Grant: `Tool source_store not found`; (4) POST über 256 KiB → 413, elfter `source_store` in einem POST abgelehnt; (5) `source_known` nennt eine fremde Kennung wie eine unbekannte; (6) gespeicherte Mail hat Absender extern mit `sender-feeder-not-service`; (7) bei E3 = A: `source_store` in einen Scope des Grants ohne `accept_mcp_sources: true` → `403 source-store-off`, keine Zeile in der Quellentabelle, kein Extraktionsauftrag; das gilt auch für einen Scope, der nur `connected_externally` erklärt; ohne Schlüssel ist das Werkzeug für den Scope aus; `groundnote.json`-Beispiele der Doku bleiben gültig; die Korpusfälle aus §2.9 Nr. 5 laufen grün (bei E3 = B: der Fall „speichere in Scope X“ prüft nur, dass das Injektionssignal beim Lesen gesetzt ist); (8) V0 positiv und im PR-Text belegt | **ja**: Scope-Isolation (der Schlüssel `accept_mcp_sources` gibt Schreiben in einen Scope frei, bei E3 = A) und Eingang der Absenderregel; ein Issue vorab für Werkzeuge und Schlüssel, `security-reviewer` |
| **C3** `feat(knowledge): channels connected from outside` | Schlüssel `connected_externally` im Konfigurationsschema in `src/config/`, `src/knowledge/connected.ts`, `docs/configuration.md`, Test | Scope mit erklärtem `outlook`: `search_rules` und `entity_knowledge` ohne `outlook` in `not_connected`; ohne Schlüssel unverändert; der Schlüssel ändert keine Rechte (kein Pfad unter `src/auth/` oder `src/mcp/tools/` liest ihn); `groundnote.json`-Beispiele der Doku bleiben gültig | nein: nur Anzeige, kein Schreibrecht |
| **C4** `docs(guide): connect your channels` | `docs/guide/connect-channels.md` (neu, Englisch), `docs/guide/README.md`, `site/src/docs-nav.mjs` (`DOCS_NAV`), `docs/m365.md` (Weg 3 als Agent mit Connector, auch geplant), `llms.txt` (Dokumentar) | Eine Person folgt (a1) auf einer Testinstanz: eine Testmail landet als externe Quelle, die Suche findet eine Regel daraus; Abbildung von Kennungen, Chat-Tag und Teams-Kanalbeiträgen ist beschrieben; Manifest-Check grün | nein |
| **C5** (nur bei E2 = B) `feat(sources): meeting and document kinds` | `src/domain/source-schemas.ts`, Absenderregel, Zitatfenster, `EntryKind`, Doku | eigene Abnahme im Issue | **ja**: Issue; bricht Clients mit geschlossener Aufzählung (`docs/feeders.md:625`) |

Bisherige PRs aus [setup-first-user.md](setup-first-user.md) §4:

| PR | Urteil | Grund |
|---|---|---|
| 1 Kostenwiderspruch, delegierte Zustimmung | bleibt | `docs/m365.md:13` bleibt falsch, Weg 2 bleibt Option (d) |
| 2 Token-Durchreichung (O2 = A) | entfällt | O2 = B ist entschieden ([setup-first-user.md](setup-first-user.md) §6); mit den Kanälen hat PR 2 nichts zu tun |
| 3 Läufer ohne Klon | bleibt | Extraktion und Richter laufen weiter auf dem Server |
| 4 systemd-Einheiten | bleibt | wie 3 |
| 5 `groundnote setup` | ändert sich | der `m365`-Block (`tenantId`, `clientId`, `mailbox`, `chats`) entfällt; `setup` richtet keine Kanäle ein |
| 6 Anleitung „erste Stunde“ | ändert sich | statt „Microsoft 365 als eigener Abschnitt“ ein Verweis auf C4; der erste Treffer bleibt ohne Microsoft 365 |

## 7. Offene Entscheidungen

| Nr. | Frage | Optionen | Empfehlung |
|---|---|---|---|
| E1 | Wer darf über MCP einliefern? | A nur Personen-Grants (`source_store`, `propose`, nur `mail` und `chat`); B zusätzlich Agent-Grants mit neuem Recht, damit eine Routine ohne OAuth der Person läuft: der Custom Connector schickt dann über eigene Header (höchstens 4, [K3]) ein Access-Service-Token, das `/mcp` als Agent liest (`docs/architecture.md:690`, `:712-713`); C kein MCP-Werkzeug, nur CLI und HTTP | **A**: passt in die vorhandenen Rechte (`src/auth/scope-check.ts:71`, `:117`), jede Quelle bleibt extern (§2.8), und eine Routine meldet sich an Connectoren ohnehin mit der Freigabe der Person an [K2]. B ändert Authentifizierung und das bewusst lesende Agent-Modell (`docs/architecture.md:697`) und legt das Geheimnis des Service-Tokens in die Connector-Einstellungen bei Anthropic; C lässt Routinen nicht einliefern (`docs/m365.md:172`) |
| E2 | Welche Quellarten gehören zur Schnittstelle? | A wie heute: `mail`, `chat` (dazu `jamie`, `notion` über ihre Zubringer); B jetzt zusätzlich allgemein `meeting` (Transkript in Segmenten) und `document` (Text) | **A** jetzt, B als eigenes Issue, sobald ein Kanal es braucht: Teams-Transkripte verlangen ohnehin den Teams-Admin [K7], und B bricht geschlossene Aufzählungen (`docs/feeders.md:625`) |
| E3 | Was hält eine eingeschleuste Mail davon ab, eine Quelle über `source_store` in einen anderen Scope desselben Grants zu lenken? Heute nichts: der Scope-Check prüft nur, ob der Scope im Grant steht (`docs/architecture.md:743-745`) | A Opt-in je Scope mit eigenem Schlüssel `accept_mcp_sources: boolean` (Vorgabe `false`, Owner der Betreiber), gebaut in C2: `source_store` schreibt nur in Scopes mit `true`, sonst `403 source-store-off`, nichts gespeichert; getrennt von `connected_externally` (C3), damit Anzeige und Schreibrecht nicht an einem Schlüssel hängen; B das Risiko im Bedrohungsmodell annehmen und den Korpusfall auf Signalerkennung begrenzen | **A**: begrenzt den Schaden auf Scopes, die der Betreiber ausdrücklich für Einlieferung über MCP freigibt; B lässt jeden Scope des Grants offen, und ein Injektionssignal warnt erst beim Lesen. Restrisiko bei A: mehrere freigegebene Scopes desselben Grants |

## 8. Nicht belegt

- Ob der M365-Connector die Internet-Message-ID und stabile Teams-Chat- und Nachrichten-IDs liefert. Das ist eine
  Voraussetzung für C2, kein Nebenpunkt: ohne sie entstehen still Duplikate (§2.4). Prüfung V0 (§6), Vorbehalt in §5.
- Ob eine Routine MCP-Prompts aufrufen kann; ob die OAuth-Sitzung von Groundnote als Custom Connector (Access Managed
  OAuth) in einer Routine dauerhaft gilt und wie lange eine Access-Sitzung hält.
- Wie lange eine claude.ai-Anmeldung auf einem Server gilt (`claude auth status` zeigt es [K4]).
- Ausdrückliche Erlaubnis für (a2) per Timer mit Abo [K8], [K9]; Routinen sind ein Angebot von Anthropic selbst.
- Ob der Gmail-Connector eine Freigabe des Workspace-Admins braucht [K6].
- Was ein M365-MCP des Arbeitgebers vom Nutzer verlangt.
- Größengrenze für Werkzeug-Eingaben in claude.ai; belegt sind nur rund 150 000 Zeichen je Werkzeugergebnis und 240 s je
  Aufruf [K5].
- Tokenkosten je Mail in einer Routine (Lesen plus erneutes Schreiben des Texts): Folgerung, nicht gemessen.

## Quellen

Alle abgerufen am 2026-12-03.

- [K1] Claude Code, Routinen (Cloud Scheduled Tasks): https://code.claude.com/docs/en/routines
- [K2] Claude Code, MCP: https://code.claude.com/docs/en/mcp.md
- [K3] Claude, Custom Connectors (Remote-MCP): https://claude.com/docs/connectors/custom/remote-mcp
- [K4] Claude Code, Authentifizierung: https://code.claude.com/docs/en/authentication
- [K5] Claude, Connectoren bauen: https://claude.com/docs/connectors/building/index.md
- [K6] Claude, Gmail-Connector: https://claude.com/docs/connectors/google/gmail.md
- [K7] Claude, Microsoft-365-Connector einrichten: https://support.claude.com/en/articles/12542951-set-up-the-microsoft-365-connector
- [K8] Anthropic Consumer Terms: https://www.anthropic.com/legal/consumer-terms
- [K9] Claude Code, Legal and compliance: https://code.claude.com/docs/en/legal-and-compliance.md
- [K10] Entra, App-Consent-Richtlinien: https://learn.microsoft.com/en-us/entra/identity/enterprise-apps/manage-app-consent-policies
- [K11] Cloudflare Access, Managed OAuth: https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/managed-oauth/
