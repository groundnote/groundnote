# Erstnutzer richtet Groundnote allein auf einem Linux-Server ein (Vorschlag, nicht gebaut)

Status: Vorschlag, nichts davon gebaut. Basis: `origin/main` bei b1b94441 (0.2.0, 2026-12-02). Externe Angaben mit
Abrufdatum 2026-12-03 stehen unter [Quellen](#quellen); was dort nicht belegt ist, steht in §7.

Ziel: Ein technisch versierter Erstnutzer ohne Vorwissen über Groundnote setzt eine Instanz selbst auf und findet nach
etwa einer Stunde die erste freigegebene Regel per Suche wieder. Randbedingungen: kein Mac, kein dauerhaft laufender
Rechner; Groundnote, Extraktion, Richter und Zubringer laufen auf **einem** dauerhaft laufenden Linux-Server. Das
Postfach ist Microsoft 365 mit Teams in einem **fremden Tenant** (Arbeitgeber-Tenant), den der Erstnutzer nicht
administriert. Er hat ein Claude-Abo.

Empfehlung in einer Zeile: **ein x86-VPS mit 2 vCPU und 4 GB, Zugang über Cloudflare Tunnel plus Access mit Managed
OAuth (der einzige Produktionsmodus, den der Code trägt), Extraktions- und Richter-Läufer als systemd-Timer auf demselben
Server mit dem `setup-token` des Nutzers über ein Startskript, auf das das schon gebaute `GROUNDNOTE_CLAUDE` zeigt,
Kanäle bindet der Nutzer selbst an ([channel-interface.md](channel-interface.md)): für Microsoft 365 der offizielle
Claude-Connector (einmal ein Global Admin im Tenant) oder ein M365-MCP des Arbeitgebers, in einer Claude-Routine, die über
das MCP-Werkzeug `source_store` einliefert, und kleine PRs: Kostenwiderspruch, Lieferweg des Läufers, systemd-Einheiten,
`groundnote setup`, Anleitung „In einer Stunde zum ersten Treffer“; die Token-Durchreichung im Code entfällt, weil O2 = B
entschieden ist.**

Die Empfehlung stand unter den Entscheidungen O1 (Verteilweg des Läufers), O2 (Abo-Token im Läufer), O3
(Plattenverschlüsselung auf dem VPS) und O4 (Umfang von `groundnote setup`); sie sind entschieden, §6.

## 1. Heute

| Was | Stand | Beleg |
|---|---|---|
| Installer | keiner; Docker-Anleitung und Bare-Metal-Anleitung mit Handschritten | `docs/guide/install-docker.md:22-159`, `docs/guide/install-bare-metal.md:33-154` |
| Schnellstart | nur `dev-token` an `127.0.0.1`, „für die eigene Maschine“ | `docs/guide/quickstart.md:4-8`, `:54-57` |
| Auth-Modi | genau zwei: `cloudflare-access` und `dev-token`, ohne Vorgabe startet der Dienst nicht | `src/config/env.ts:5`, `:154-161`; `docs/configuration.md:88` |
| `dev-token` | bindet nur an Loopback, außer `GROUNDNOTE_DEV_ALLOW_NON_LOOPBACK`; Doku: nur lokale Tests | `src/config/env.ts:200`, `:218`; `docs/configuration.md:125-126` |
| OAuth-Erkennung | `/.well-known/oauth-protected-resource` nennt einen Autorisierungsserver nur in `cloudflare-access`; `dev-token` nennt keinen | `src/http/routes/well-known.ts:3-9` |
| Produktion | hinter Cloudflare Access, drei Access-Anwendungen (`/mcp`, `/approval`, `/v1/*`), Managed OAuth auf `/mcp` | `docs/configuration.md:117-125`, `src/config/file.ts:39-58`, `docs/guide/install-docker.md:34-35` |
| Claude Desktop und claude.ai | brauchen HTTPS von außen und den Login über Access mit Managed OAuth | `docs/guide/mcp-clients.md:33-41` |
| Kanal `api` hinter Access | nimmt ohne JWT einen Dienst-Bearer `gn_` an; `mcp` liest hinter Access keinen Bearer | `src/auth/credentials.ts:106-113` |
| Abo-Läufer (Extraktion) | Klon plus `pnpm build`, Start von `dist/extraction/external-main.js`, Takt per cron oder launchd | `docs/guide/extraction.md:132-134`, `:208-229`; `examples/runner/README.md:3`, `:16-18` |
| Abo-Läufer (Richter) | `judge.sh` startet `dist/extraction/judge-external-main.js`, Grant mit Recht `judge`, einmal täglich | `examples/runner/README.md:26-40` |
| Beispiel-Takt | für die Läufer nur `examples/runner/launchd.plist`; die systemd-Beispiele decken Nacht-Sicherung und Qualitäts-Nachtlauf ab, keinen Läufer | `ls examples/runner`; `examples/systemd/groundnote-nightly.*`, `quality-nightly.*` |
| Umgebung des `claude`-Kindprozesses | nur `PATH`, `HOME`, `USER`, `LOGNAME`, `LANG`, `TMPDIR`, `SHELL`; `CLAUDE_CODE_OAUTH_TOKEN` aus der Umgebung des Läufers kommt nicht an | `src/extraction/claude-cli.ts:55-60`, `:85` |
| Befehl für `claude` | `GROUNDNOTE_CLAUDE` setzt den Pfad des Programms, Vorgabe `claude`; dokumentiert als „path of the `claude` tool“ | `src/extraction/external-main.ts:29`, `src/extraction/judge-external-main.ts:43`, `docs/guide/extraction.md:225` |
| Programmnamen der Läufer | die Hilfetexte nennen `groundnote-runner` und `groundnote-judge-runner`, `package.json` kennt nur `groundnote` | `src/extraction/external-main.ts:23`, `src/extraction/judge-external-main.ts:39`, `package.json:16-18` |
| Verteilung | nur das Image `ghcr.io/groundnote/groundnote` (amd64, arm64); kein npm-Paket in der Release-Anleitung | `docs/releasing.md:102`, `package.json:16-21` |
| Image | Node, `age`, `sqlite3`, `openssh-client`; kein `claude` | `Dockerfile:87-88`, `:99-107` |
| Kosten des Abo-Läufers | Code bucht den Listenpreis gegen die Monatsgrenze; Anleitung sagt das auch; Läufer-README sagt das Gegenteil | `src/extraction/service.ts:426-435`, `src/extraction/claude-cli.ts:13`, `docs/guide/extraction.md:33` gegen `examples/runner/README.md:12-13` |
| Plattenverschlüsselung | `at_rest` ist Pflicht; LUKS erkennt `doctor`, Cloud-Volumes nicht (dann `attested_at`, jährlich) | `src/config/file.ts:298`, `docs/guide/install-bare-metal.md:161-182` |
| Sicherung | `copy` (age-verschlüsselt in ein Verzeichnis, empfohlen) oder `litestream`; den Weg vom Server weg übernimmt restic, borg o. ä. des Betreibers | `docs/backup.md:33-34`, `docs/guide/install-docker.md:159` |
| Nacht-Timer | `groundnote-nightly.service`/`.timer`, `EnvironmentFile=/etc/groundnote/ops.env` (root, 0600) | `docs/cli.md:894-905`, `examples/systemd/` |
| Schlüssel | `GROUNDNOTE_KEY_DIR` auf dem Host, der Dienst liest die Identitäten selbst | `docs/configuration.md:91` |
| Versiegelter Speicher | nicht für Produktivdaten; Stufe `strict` braucht Secure Enclave und Touch ID eines Macs, der Dauer-Halter läuft auf eigener Maschine | `docs/guide/holder-release.md:3-5`, `docs/guide/keyholder-channel.md:113`, `:177`, `:210` |
| Microsoft 365 | drei Wege: eigene App (app-only, Admin), delegiert per Device-Login (`graph-delegated`), Import über den Claude-Connector | `docs/m365.md:10-18` |
| Delegierter Zubringer | keine eingebaute Client-ID: `tenant_id` und `client_id` (UUID) setzt der Betreiber; Scopes `openid offline_access Mail.Read` und optional `Chat.Read` | `src/config/feeders.ts:76-90`, `src/feeders/graph-client.ts:230-232`, `:320-322` |
| Tenant-Bindung | der Code prüft, dass Token und ID-Token den konfigurierten Tenant und dieselbe Person nennen | `src/feeders/graph-delegated.ts:100`, `:126`, `:322` |
| Teams | gelesen werden nur Chats (`/me/chats`), keine Kanäle, keine Transkripte | `src/feeders/graph-client.ts:147-149`, `docs/m365.md:154-157` |
| Connector-Import | nur auf Anfrage einer Person; MCP hat kein Werkzeug zum Speichern von Quellen, Speichern nur per CLI oder `POST /v1/sources` mit dem Credential der Person (Lücke geschnitten in [channel-interface.md](channel-interface.md) §2.9) | `docs/m365.md:14`, `:159-176`; `src/mcp/prompts.ts:181`, `:264` |
| MCP-Client-Zubringer | keiner: `src/` importiert `@modelcontextprotocol/sdk/client` nirgends | `rg "modelcontextprotocol/sdk/client" src` ohne Treffer |
| Einrichtungsbefehl | keiner; es gibt `config init` (nur `cli.json` mit einem Credential), `scope create`, `key create`, `grants add`, `doctor` | `docs/cli.md:42-122`, `:170-185`, `:573-617` |

Folgen: (a) Ohne Mac und ohne Klon kommt der Erstnutzer heute nicht zu einem Abo-Läufer, der ohne Zutun weiterläuft.
(b) Ein `setup-token` in der Umgebung des Läufers erreicht `claude` nicht; heute setzt es nur ein Startskript des
Betreibers, auf das `GROUNDNOTE_CLAUDE` zeigt (§2.3). (c) Der einzige Weg zu claude.ai ist Cloudflare
Access. (d) Für Microsoft 365 im fremden Tenant hängt jeder Weg an einer Entscheidung des Tenant-Betreibers (§3,
[channel-interface.md](channel-interface.md) §5).

## 2. Zielbild Serverbetrieb

### 2.1 Hosting

Bedarf: Dienst, `claude` für die Läufer, optional Stufe b (nach dem Laden 0,85 GB mit 97m oder 1,6 GB mit 311m,
`docs/guide/install-docker.md:216`). 2 vCPU und 4 GB reichen dafür nach diesen Zahlen; den Speicherbedarf von `claude -p`
belegt keine Quelle (§7).

| Option | Leistung | Öffentlicher Listenpreis (Abruf 2026-12-03) | Aufwand |
|---|---|---|---|
| Hetzner Cloud CX23 (x86) | 2 vCPU, 4 GB, 40 GB | 5,99 €/Monat zzgl. MwSt.; Seite zeigt zeitweise „currently unavailable“ [Q1] | Konsole, Debian/Ubuntu-Image, SSH-Schlüssel; minutengenau kündbar laut Anbieter nicht erhoben |
| Hetzner Cloud CAX11 (Arm) | 2 vCPU, 4 GB | 6,49 €/Monat zzgl. MwSt. [Q1] | wie CX23; das Image gibt es für arm64 (`docs/releasing.md:102`), `claude` auf Linux arm64 ist nicht belegt (§7) |
| Hetzner Cloud CPX22 (x86) | 2 vCPU, 4 GB, 80 GB | 16,99 € (HEL1) bis 19,99 € (NBG1) zzgl. MwSt. [Q2] | wie CX23 |
| netcup VPS 500 G12.5 | 2 vCore, 4 GB, 64 GB | Seite zeigt 8,26 € und „9,50 € (inkl. 19 % MwSt.)“, widersprüchlich; Laufzeit 1, 12 oder 24 Monate [Q3] | Preis vor Bestellung prüfen |
| IONOS VPS M+ | 2 vCore, 4 GB, 120 GB | 12 € inkl. MwSt., Einrichtung 10 €, monatlich kündbar [Q4] | Standard-VPS |

Empfehlung: **Hetzner CX23**, solange verfügbar; sonst netcup VPS 500 nach Preisprüfung. CAX11 erst, wenn `claude` auf
arm64 belegt ist. Hinzu kommt eine eigene Domain für Cloudflare (§2.2, Preis nicht erhoben) und ein Ziel für die
Sicherung außerhalb des Servers (§2.5, Preis nicht erhoben).

### 2.2 Zugang

Kontext: Der Erstnutzer nutzt Groundnote aus claude.ai (Web oder App). Das braucht eine von außen erreichbare
HTTPS-Adresse und einen OAuth-Login (`docs/guide/mcp-clients.md:33-41`). Der Code trägt genau zwei Modi
(`src/config/env.ts:5`); nur `cloudflare-access` nennt einen Autorisierungsserver (`src/http/routes/well-known.ts:3-9`).

Entscheidung: **Cloudflare Tunnel plus Access mit Managed OAuth**, wie in `docs/guide/install-docker.md:34-35`, `:102`.
Zero Trust Free kostet 0 $ bis 50 Nutzer, Access und Connector inklusive [Q5]; Tunnel sind kostenlos [Q6]. Bedingung:
eine eigene Domain, die bei Cloudflare liegt [Q7]. Quick Tunnels ohne Domain sind nur zum Testen und tragen kein SSE
[Q8], scheiden also aus. Managed OAuth macht Access zum OAuth-2.0-Server mit Dynamic Client Registration, Groundnote
prüft `Cf-Access-Jwt-Assertion` [Q9]; das baut der Code heute (`src/auth/credentials.ts:106-110`).

Die CLI auf demselben Server geht an `http://127.0.0.1:8794` mit einem Dienst-Bearer: der Kanal `api` nimmt ihn hinter
Access ohne JWT an (`src/auth/credentials.ts:113`). Die Läufer auf demselben Server gehen wie ein Läufer auf einer anderen Maschine an die öffentliche HTTPS-Adresse, nie an
einen Loopback-Port (§2.3): Ein Port auf `127.0.0.1` kann in einer Lücke von jedem lokalen Nutzer belegt werden. Hinter
Access melden sie sich mit je einem eigenen Access-Service-Token an, das eine Policy „Service Auth“ auf der
API-Anwendung (`aud_api`) zulässt (§2.3, D495). Der Tunnel braucht damit die drei Access-Anwendungen für Menschen und
claude.ai, keine weitere; die API-Anwendung trägt zusätzlich die Policy für die Service-Tokens der Läufer.

Alternativen:

| Alternative | Warum nicht |
|---|---|
| Tailscale Serve | nur im Tailnet [Q10]; claude.ai erreicht eine Tailnet-Adresse nicht (nicht belegt, aber Serve ist laut Q10 nicht öffentlich) |
| Tailscale Funnel mit `dev-token` | öffentlich nur unter `*.ts.net`, Beta, Bandbreitengrenzen [Q10]; `dev-token` hat keinen OAuth-Server (`well-known.ts:3-9`), einen festen MCP-Bearer und ein festes Freigabe-Passwort und ist laut Doku nur für lokale Tests (`docs/configuration.md:125-126`) |
| Neuer Auth-Modus (eigener OAuth-Server, Tailnet-Identität) | berührt Authentifizierung und `docs/architecture.md` §5; nur nach Issue (AGENTS.md), nicht Teil dieses Vorschlags |

Tailscale bleibt sinnvoll für den SSH-Zugang zum Server (Personal kostenlos bis 6 Nutzer, [Q11]); das berührt Groundnote nicht.

### 2.3 Läufer für Extraktion und Richter auf demselben Server

Kontext: Der Abo-Läufer ruft `claude -p` mit abgeschalteten Werkzeugen, MCP-Servern und Einstellungen auf
(`src/extraction/claude-cli.ts:17`) und gibt dem Kind nur eine feste Umgebung mit (`:55-60`). Für CI-Pipelines, Skripte
und Umgebungen ohne Browser-Login empfiehlt die Claude-Code-Doku ein mit `claude setup-token` erzeugtes, ein Jahr gültiges
Token in `CLAUDE_CODE_OAUTH_TOKEN`; `setup-token` speichert es nirgends [Q12]. Ein normales `/login` verlängert sich durch
Nutzung nicht [Q12]. Steht das Token nur in der Umgebung des Läufers, erreicht es den Kindprozess nicht
(`claude-cli.ts:56`): ein Läufer unter systemd scheitert dann nach Ablauf des `/login`.

Entscheidung (unter O2): **Startskript über `GROUNDNOTE_CLAUDE`**, ohne Code-PR. Beide Läufer rufen den Befehl auf,
den `GROUNDNOTE_CLAUDE` nennt (`src/extraction/external-main.ts:29`, `src/extraction/judge-external-main.ts:43`). Ein
kleines Skript des Betreibers liest das Token aus einer Datei und startet `claude` mit `CLAUDE_CODE_OAUTH_TOKEN`; die
Argumente reicht es unverändert durch. Das Token steht nicht in der Umgebung des Läufer-Prozesses; dieselbe uid kann die
Token-Datei aber lesen, bei der Lesbarkeit ist B also gleichwertig mit A, nicht besser. Groundnote speichert und
protokolliert es nie. Skizze (Beispiel in PR 4, §4):

```sh
#!/bin/sh
# /usr/local/lib/groundnote/claude-with-token, Ziel von GROUNDNOTE_CLAUDE
CLAUDE_CODE_OAUTH_TOKEN="$(cat /etc/groundnote/claude-token)" || exit 1
export CLAUDE_CODE_OAUTH_TOKEN
exec /opt/groundnote-runner/bin/claude "$@"
```

Abwägung gegen die Code-Variante (O2 A, PR 2): Das Skript braucht keine Code-Änderung (Issue und `security-reviewer` braucht PR 4 trotzdem, §4), und Groundnote vermittelt
das Token nicht einmal als Umgebungsvariable (vgl. „collect, store, or intermediate“, [Q14]). Dafür liegt es außerhalb
der Tests des Projekts; deshalb liefert PR 4 es als Beispiel mit und prüft es in der Abnahme am echten Aufruf. Die
Code-Variante reicht genau `CLAUDE_CODE_OAUTH_TOKEN` durch, sonst nichts (der Grant-Token bleibt draußen wie heute,
`claude-cli.ts:55`); sie reicht das Token unverändert durch und speichert und protokolliert es nie, verlangt aber, dass
das Token in der Umgebung des Läufer-Prozesses steht.

Grenzen, die die Anleitung nennt (Norm und Fundstelle, keine Bewertung):

- Consumer Terms § 3 Nr. 7: kein Zugriff „through automated or non-human means … except via an Anthropic API Key or where
  we otherwise explicitly permit it“ [Q13]. Die `setup-token`-Doku nennt „CI pipelines, scripts“ [Q12]; dass ein Timer mit
  Abo ausdrücklich erlaubt ist, belegt keine Quelle (§7).
- Claude-Code-Rechtsseite: Abo-Limits setzen „ordinary, individual usage“ voraus; Dritte dürfen claude.ai-Zugangsdaten
  nicht „collect, store, or intermediate“; der Nutzer meldet sich im unveränderten Programm mit eigenem Abo an [Q14].
- Mit `CLAUDE_CODE_OAUTH_TOKEN` holt `claude` keine claude.ai-Connectors [Q12], [Q15]; der Läufer braucht keine
  (`claude-cli.ts:17`, `--strict-mcp-config`).
- Ob `--safe-mode` das Token liest, belegt keine Quelle; von `--bare` ist belegt, dass es das Token nicht liest [Q12].
  Die Abnahme von PR 4 prüft das am echten Aufruf.

Einheiten (Vertrag, Owner je Datei):

| Datei | Inhalt | Owner (einziger Schreiber) |
|---|---|---|
| `/etc/groundnote/claude-token` (root:`groundnote-claude`, 0440) | das Token aus `claude setup-token` | der Nutzer, von Hand; `groundnote setup` schreibt diese Datei nie; bei O2 = A stattdessen `EnvironmentFile=/etc/groundnote/claude-token.env` (root, 0600) mit `CLAUDE_CODE_OAUTH_TOKEN=…`, ebenfalls nur von Hand |
| `/usr/local/lib/groundnote/claude-with-token` (root, 0755) | das Startskript oben, Pfade fest, ruft `/opt/groundnote-runner/bin/claude` | Beispiel aus PR 4, vom Betreiber unverändert kopiert |
| `/opt/groundnote-runner` (root, 0755) | npm-Präfix mit `groundnote@<Dienstversion>` und `@anthropic-ai/claude-code@<Version>`; eigenes Präfix, weil das Paket auch ein `groundnote` mitbringt, das die Dienst-CLI in `/usr/local/bin` verdecken würde | der Betreiber |
| `/etc/groundnote/runner.token`, `judge.token` (root:root, 0600) | Ausgabe von `grants add --kind service --rights extract` bzw. `judge`; systemd reicht jedes nur an seine Einheit (`LoadCredential=`, `GROUNDNOTE_TOKEN_FILE=/run/credentials/<Einheit>.service/…`; fester Pfad statt `%d`, weil `%d` erst systemd 251 kennt) | `groundnote setup` (O4 B) oder der Betreiber |
| `groundnote-runner.service` + `.timer` | `Type=oneshot`, `User=groundnote-runner`, `SupplementaryGroups=groundnote-claude`, `UMask=0077`, `StateDirectory=groundnote-runner`, `Environment=HOME=/var/lib/groundnote-runner`, `GROUNDNOTE_CLAUDE=/usr/local/lib/groundnote/claude-with-token`, `GROUNDNOTE_URL=https://<öffentliche Adresse>`, `LoadCredential=runner.token:/etc/groundnote/runner.token`, `ExecStart=/opt/groundnote-runner/bin/groundnote-runner …`, Härtung; Timer `OnCalendar=*:0/5`, `Persistent=true` | Beispiel aus PR 4, unverändert kopiert |
| `groundnote-judge.service` + `.timer` | wie oben mit eigenem Nutzer `groundnote-judge`, eigenem `StateDirectory` und `judge.token`; Timer `OnCalendar=*-*-* 04:30:00 Europe/Berlin`, `RandomizedDelaySec=15min` | Beispiel aus PR 4 |

`GROUNDNOTE_URL` ist die öffentliche HTTPS-Adresse wie bei einem Läufer auf einer anderen Maschine, kein Loopback-Port
(geändert nach Befund B1 in PR 4): Ein Port auf `127.0.0.1` kann in einer Lücke (Neustart, Upgrade, Boot) von jedem
lokalen Nutzer belegt werden, der dann das Grant-Token erhält und dem Läufer eigene Prompts unterschiebt. TLS belegt nur
den Endpunkt, der TLS für die Adresse beendet (Edge oder Proxy), nicht den Dienst dahinter.

Hinter Cloudflare Access (#538, D495) sendet jeder Läufer statt des Grant-Tokens ein eigenes Access-Service-Token
(`CF-Access-Client-Id`, `CF-Access-Client-Secret`) aus zwei Dateien, deren Pfade `GROUNDNOTE_ACCESS_CLIENT_ID_FILE` und
`GROUNDNOTE_ACCESS_CLIENT_SECRET_FILE` nennen (`src/extraction/runner-credential.ts`). Access macht daraus das JWT, dessen
`common_name` der Grant nennt (`grants add --kind service --access-common-name <Client ID>`); einen Bearer daneben lehnt
der Dienst ab (`src/auth/credentials.ts:103`). Die Einheiten tragen dafür je zwei auskommentierte `LoadCredential=`-Zeilen
(`/etc/groundnote/runner-access-id`, `-secret` bzw. `judge-access-…`, root:root 0600) mit den festen Pfaden
`/run/credentials/<Einheit>.service/…`. Die Policy „Service Auth“ sitzt auf der Access-Anwendung mit `aud_api`, nicht auf
einer eigenen Anwendung für die Läuferpfade: Der Dienst prüft jedes JWT auf `/v1` gegen `aud_api`. Auf die Pfade begrenzt
der Grant (`extract` bzw. `judge`). Weil Client-ID und Secret anders als ein Bearer durch Access kommen, liegt
`/etc/groundnote` dann per Bind-Mount auf dem verschlüsselten Volume der Daten (§2.4), und `ConditionPathIsMountPoint=`
überspringt die Läufer bei gesperrtem Volume; dieselbe Ablage schützt das Abo-Token `claude-token` (Bestand seit #539,
es öffnet das Abo, nicht die Daten) mit. Einrichtung und Rückweg: `examples/runner/README.md`, „Behind Cloudflare
Access“.

Mindestversion der Einheiten ist systemd 250: `LoadCredential=` gibt es ab 247, `ProcSubset=pid` zusammen mit
`ProtectKernelTunables=yes` und `ProtectKernelLogs=yes` ab 250, `%d` erst ab 251
([systemd-NEWS](https://github.com/systemd/systemd/blob/main/NEWS), abgerufen 2026-12-04).

`HOME` muss schreibbar sein: Der Läufer-Nutzer ist ein Systemnutzer ohne eigenes Verzeichnis, und `claude` bekommt `HOME`
durchgereicht (`claude-cli.ts:56`). **Vermutung, nicht belegt:** `claude` schreibt auch mit `--no-session-persistence`
(`claude-cli.ts:17`) Einstellungen und Zustand nach `~/.claude.json` und `~/.claude/`. `StateDirectory=` legt dafür
`/var/lib/groundnote-runner` an; die Abnahme von PR 4 prüft, was dort nach einem Lauf liegt.

Läufer und Richter sind je ein eigener Systemnutzer ohne Login-Shell (`groundnote-runner`, `groundnote-judge`), getrennt
vom Dienstnutzer (uid 10001 im Container, `Dockerfile:91`), damit das Abo-Token nie in der Umgebung des Dienstes steht
und keiner der beiden das Grant-Token des anderen lesen kann (`LoadCredential=` macht die Daten nur dem Nutzer der
Einheit und root zugänglich, systemd.exec(5)). Das Abo-Token lesen beide über die Gruppe `groundnote-claude`.

### 2.4 Plattenverschlüsselung auf dem VPS

`at_rest` ist Pflicht (`src/config/file.ts:298`). LUKS erkennt `doctor` selbst, eine verschlüsselte Cloud-Platte nicht
(`docs/guide/install-bare-metal.md:169`, `:172`). Ohne dauerhaft laufenden Rechner gibt es beim Neustart niemanden, der
eine Passphrase am Bootbildschirm eingibt. Vorschlag (unter O3): System unverschlüsselt, **Datenpartition oder -Volume
mit LUKS** für Daten, Sicherungsverzeichnis und Schlüsselverzeichnis; nach jedem Neustart entsperrt der Nutzer per SSH
(auch vom Telefon) und startet den Dienst. Bis dahin ist Groundnote aus. `backup nightly` pingt die Dead-Man-URL nur,
wenn Sicherung und Probe gelungen sind, sonst schlägt der Schalter an (`docs/cli.md:667-669`); ist der Dienst aus, kommt
kein Ping (`docs/guide/operations.md:46-47`). `backup.deadman_url` ist Pflicht (`docs/configuration.md:82`).

### 2.5 Sicherung

Was es gibt: `backup.kind: copy` schreibt konsistente, je Scope age-verschlüsselte Kopien in ein Verzeichnis
(`docs/backup.md:33`), der Nacht-Timer läuft auf dem Host (`docs/cli.md:894-905`, `docs/guide/install-docker.md:123`).
Was fehlt: der Weg vom Server weg. Den übernimmt restic, borg oder ein Snapshot des Betreibers (`docs/backup.md:33`,
`docs/guide/install-docker.md:159`). Für den Erstnutzer heißt das: ein Ziel außerhalb des VPS (Anbieter und Preis
nicht erhoben) und die Schlüssel-Identitäten im Passwortmanager (`docs/guide/install-docker.md:116`), sonst ist die
Kopie bei Verlust des Servers wertlos. `groundnote setup` fragt `directory`, `deadman_url` und `retention_days` ab
(Pflichtfelder laut `docs/configuration.md:82`) und kopiert die Nacht-Einheiten.

### 2.6 Schlüssel und versiegelter Speicher

- Schlüsselverzeichnis: geht auf Linux ohne Einschränkung; der Dienst liest die Identitäten selbst
  (`docs/configuration.md:91`), `groundnote key create` legt sie an (`docs/cli.md:618`). Auf dem VPS liegt das Verzeichnis
  auf dem LUKS-Volume (§2.4), außerhalb des Datenverzeichnisses (`key-dir-invalid`, `docs/configuration.md:91`; das
  Datenverzeichnis selbst `:90`).
- Token-Tresor des Graph-Zubringers, nur wenn der Nutzer den eingebauten Zubringer wählt (Weg (d) in
  [channel-interface.md](channel-interface.md) §4): Refresh-Token age-verschlüsselt an den Instanzschlüssel
  (`src/feeders/token-vault.ts:6-11`, `docs/m365.md:145-146`); braucht nur `GROUNDNOTE_KEY_DIR` und eine Instanz-Identität.
- Versiegelter Speicher: **bleibt aus.** Er ist nicht für Produktivdaten freigegeben (`docs/guide/holder-release.md:3-5`),
  `strict` verlangt Secure Enclave und Touch ID eines Macs (`docs/guide/keyholder-channel.md:177`), und der Dauer-Halter
  läuft auf eigener Maschine (`:113`), die der Erstnutzer nicht hat. Ohne `sealed`-Block antworten die Befehle `409
  sealed-off` (`docs/cli.md:53`, `:54`, `:103`); der Assistent setzt den Block nicht.

## 3. Microsoft 365 im fremden Tenant

### 3.1 Was der Tenant hergibt

- Delegierte Rechte ohne Admin-Pflicht laut Microsoft: `Mail.Read`, `Calendars.Read`, `Chat.Read`, `offline_access`; mit
  Admin-Pflicht: `ChannelMessage.Read.All`, `OnlineMeetingTranscript.Read.All` [Q16].
- Aber: In neuen Tenants gilt standardmäßig „Let Microsoft manage your consent settings“; Nutzer dürfen zustimmen
  „EXCEPT“ einer Liste, die derzeit u. a. `Mail.Read`, `Calendars.Read`, `Chat.Read` enthält; Ausnahme sind bekannte
  Mail-Programme per App-ID [Q17]. Mit „verified publishers“ nur verifizierte Herausgeber und Rechte mit geringer
  Wirkung [Q18]. Folgerung: Im Standard-Tenant braucht eine App, die Mail oder Chats liest, eine Admin-Zustimmung,
  außer sie ist eines der per App-ID ausgenommenen bekannten Mail-Programme. Groundnote ist keines. Von Microsoft-Erstanbieter-Clients rät die Doku ab (`docs/m365.md:117-122`); Microsoft
  empfiehlt statt einer fremden Client-ID eine eigene App-Registrierung als verifizierter Herausgeber [Q20].
- Refresh-Token: 90 Tage, erneuert sich bei jeder Nutzung, jederzeit widerrufbar; nach Widerruf neue interaktive
  Anmeldung [Q19].

`docs/m365.md:13` nennt für Weg 2 „nobody, if … the user may consent“. Nach Q17 trifft das im Standard-Tenant nicht zu;
PR 1 korrigiert die Zeile.

### 3.2 Drei Wege gegeneinander

| | (a) Eingebauter Graph-Zubringer, delegiert per Device-Login | (b) Import über den M365-Connector in Claude | (c) M365-MCP des Arbeitgebers über denselben Claude-Agenten |
|---|---|---|---|
| Gebaut | ja: `graph-delegated` (`src/config/feeders.ts:76-90`, `src/feeders/graph-delegated.ts`) | ja, als Prompt `import_from_connector` (`src/mcp/prompts.ts:181`, `:264`) | wie (b): der Agent liest den Server als Custom Connector; Groundnote braucht keinen MCP-Client (kein `@modelcontextprotocol/sdk/client` in `src/`) |
| Client-ID | keine eingebaute; eine App des Tenants mit „Allow public client flows“ (`docs/m365.md:111-113`); Microsoft-Erstanbieter-Clients rät die Doku ab (`:117-122`), Microsoft rät zur eigenen Registrierung [Q20] | die App von Anthropic | die des Betreibers des MCP-Servers |
| Admin-Zustimmung im Standard-Tenant | ja, einmal für `Mail.Read`, `offline_access`, optional `Chat.Read` (§3.1) | ja: „A Microsoft Entra Global Administrator in your tenant needs to authorize the integration before anyone can connect“ [Q21] | nicht belegt: legt der Betreiber des MCP-Servers fest |
| Unbeaufsichtigt | ja: Abruf alle `poll_minutes` per Delta (`docs/m365.md:151-155`), Refresh-Token rotiert (`:151`), Neuanmeldung per `groundnote feeders login` über SSH, Code im Browser eines beliebigen Geräts (`docs/m365.md:133-135`, `docs/cli.md:694`) | nein: nur auf Anfrage (`docs/m365.md:14`). Cloud Scheduled Tasks laufen in der Anthropic-Cloud mit Connectors, höchstens stündlich, Research Preview [Q22]; sie können heute nicht speichern: MCP hat kein Werkzeug für Quellen (`docs/m365.md:172`), Speichern verlangt das Credential der Person (`:174-176`), hinter Access ein JWT aus dem Login (`src/ops/cli-credentials.ts:25-26`, `docs/cli.md:183-185`); mit `source_store` ([channel-interface.md](channel-interface.md) §2.9, PR C2) speichert die Routine als die Person | wie (b), in derselben Routine |
| Auf dem Server mit `setup-token` | entfällt (kein Claude im Spiel) | nein: Connectors nur mit claude.ai-Login, nicht mit `CLAUDE_CODE_OAUTH_TOKEN` [Q15] | wie (b) [Q15] |
| Teams | Chats (`Chat.Read`), keine Kanäle, keine Transkripte (`src/feeders/graph-client.ts:147-149`) | Chats und Kanäle; Transkripte brauchen den Teams-Admin [Q21] | je nach Server |
| Was fehlt | nichts im Code; die Zustimmung | das MCP-Werkzeug `source_store` für Personen-Grants (channel-interface.md §2.9, PR C2; Issue vorab, berührt Scope-Isolation und den Eingang der Absenderregel) | dasselbe wie (b), sonst nichts in Groundnote |
| Kosten | keine über den Server hinaus (`docs/m365.md:13`) | Token für jede gelesene Nachricht (`docs/m365.md:14`), aus dem Abo | wie (b) |

### 3.3 Empfehlung

Ersetzt durch [channel-interface.md](channel-interface.md) §5 nach der Entscheidung des Projektverantwortlichen vom
2026-12-03 (sinngemäß): Jeder Nutzer bindet seine Kanäle selbst an, Groundnote stellt nur die Schnittstelle.

**(b) oder (c), in einer stündlichen Claude-Routine, die über `source_store` einliefert**, unter dem Vorbehalt der
Vorprüfung V0 (liefert der Connector die Internet-Message-ID?, channel-interface.md §6). Für (b) ist keine
App-Registrierung durch den Nutzer oder das Projekt nötig, aber einmal ein Global Admin, der den Claude-Connector im
Tenant autorisiert, falls er noch nicht freigegeben ist [Q21]. (c) ist die Alternative, wenn der Arbeitgeber ein M365-MCP
betreibt; was der Nutzer dafür braucht, legt dessen Betreiber fest (nicht belegt). Beide brauchen PR C2 aus
channel-interface.md §6. (a) bleibt eine gleichrangige Option für Nutzer, die ohne Claude einliefern wollen; im
Standard-Tenant braucht er eine Admin-Zustimmung für eine App des Tenants (§3.1).

Verworfen außerdem: eine vom Projekt veröffentlichte Multi-Tenant-App, weil `Mail.Read` auch dann im Standard-Tenant eine
Admin-Zustimmung braucht [Q17] und das Projekt zum Herausgeber einer App mit Zugriff auf fremde Postfächer würde;
Weiterleitung an ein IMAP-Postfach (`src/feeders/imap`), weil das eine Entscheidung des Tenant-Betreibers ist und
nicht belegt ist, dass externe Weiterleitung im Tenant erlaubt ist.

### 3.4 Geschäftsentscheidungen des Tenant-Betreibers (nicht Groundnote)

Der Erstnutzer bittet den Betreiber des Tenants um eine der beiden Varianten; die Anleitung nennt nur, was er braucht:

1. Ein Global Admin autorisiert den Microsoft-365-Connector von Claude einmal im Tenant, falls er noch nicht freigegeben
   ist [Q21]; Transkripte bräuchten zusätzlich den Teams-Admin [Q21]. Oder: Der Arbeitgeber stellt ein M365-MCP bereit,
   das der Nutzer als Custom Connector verbindet.
2. Ob Arbeitspost überhaupt über ein privates Claude-Abo und auf einem privat betriebenen Server verarbeitet werden darf
   (Routine, Extraktion über das Claude-Abo, §2.3). Das entscheidet der Tenant-Betreiber; Groundnote kann es nicht prüfen.

Wählt der Nutzer stattdessen den eingebauten Zubringer (a), braucht er die schmale App-Registrierung mit einmaliger
Admin-Zustimmung (`docs/m365.md:111-122`) und gegebenenfalls eine Ausnahme vom Conditional Access für den
Device-Code-Flow (`docs/m365.md:194`).

Lehnt der Tenant-Betreiber ab, gibt es kein automatisches Postfach. Der erste Treffer (§4, PR 6) hängt deshalb nicht an
Microsoft 365.

## 4. Schnitt in PRs

Reihenfolge: PR 1 sofort; PR 2 nur, wenn O2 = A; PR 3 nach O1; PR 4 nach PR 3 (und PR 2, falls gebaut); PR 5 nach
Issue und O4; PR 6 zuletzt. Mit O2 = B (§6) entfällt PR 2. Die Kanal-PRs C1 bis C4 aus
[channel-interface.md](channel-interface.md) §6 laufen daneben; PR 6 verweist auf die Anleitung aus C4. D-Nummern vergibt
jeder PR beim Bau gegen `main` (zuletzt D491, `git log`).

| PR | Umfang (Pfade) | Abnahme (prüfbar) | Abhängig von | Freigabe/Scope/Auth |
|---|---|---|---|---|
| **1** `docs: fix subscription runner cost and delegated consent` | `examples/runner/README.md:12-13`, `docs/m365.md:13`, `:111` (Tenant-Satz auf das, was der Code prüft: `graph-delegated.ts:100`, `:126`) | README sagt wie `service.ts:426-435`: Listenpreis zählt gegen `extraction_usd_month`; `m365.md:13` nennt die Admin-Zustimmung im Standard-Tenant mit Quelle; `rg "nothing counts against" examples/runner docs/guide` ohne Treffer | – | nein |
| **2** (nur bei O2 = A) `fix(extraction): pass CLAUDE_CODE_OAUTH_TOKEN to claude` | `src/extraction/claude-cli.ts:56` (ein Name mehr), Test in `test/extraction/`, `docs/guide/extraction.md` (Absatz „Subscription on a server“ mit Q12–Q14), `docs/abweichungen.md` | Test: `childEnv` reicht genau diese Variable durch und weiterhin keinen `GROUNDNOTE_*`-Wert; echter Lauf auf Linux ohne `~/.claude`-Anmeldung, nur mit Token in der Umgebung, liefert ein Ergebnis (Nachweis: `judge-runner-run`-Zeile mit Zählern); `rg CLAUDE_CODE_OAUTH_TOKEN src` zeigt keinen Log- oder Schreibpfad | O2 | **ja bei strenger Lesart**: ändert, wie der Läufer sich gegenüber Anthropic anmeldet („authentication“ in AGENTS.md), daher Issue vorab; sicherheitsrelevant (Geheimnis in Umgebung): `security-reviewer` |
| **3** `ci(release): publish the runners without a checkout` | `package.json` (`bin`: `groundnote-runner`, `groundnote-judge-runner`, `files`), Lieferweg nach O1 (`.github/workflows/`, `docs/releasing.md`) | Das Paket aus dem PR-Build (`pnpm pack`) installiert sich in einem leeren Verzeichnis und startet beide Läufer mit Hilfetext (`external-main.ts:23`, `judge-external-main.ts:39`); `npm publish --dry-run` listet nur `dist` und die Metadaten; der Release-Workflow veröffentlicht mit Provenienz | O1 | nein |
| **4** `feat(runner): systemd units for the runners on Linux` | `examples/systemd/groundnote-runner.{service,timer}`, `groundnote-judge.{service,timer}`, `examples/runner/claude-with-token.sh`, `examples/runner/README.md` | Auf einem frischen Debian-VPS ohne Klon: Installation aus PR 3, Einheiten und Startskript kopieren, `systemctl enable --now`; `systemd-analyze verify` ohne Fehler; `systemctl list-timers` zeigt beide; `extraction status` zählt einen geholten Auftrag; bei O2 = B hat der Läufer-Prozess kein `CLAUDE_CODE_OAUTH_TOKEN` in `/proc/<pid>/environ`, nur der `claude`-Prozess; `/var/lib/groundnote-runner` ist danach belegt (prüft die Vermutung aus §2.3) | PR 3; PR 2, falls gebaut | **ja bei derselben strengen Lesart wie PR 2**: legt fest, wie das Abo-Token zu `claude` kommt (Token-Datei, Startskript, `GROUNDNOTE_CLAUDE` in den Einheiten), daher Issue vorab und `security-reviewer` |
| **5** `feat(ops): groundnote setup` | `src/ops/cli-setup.ts` (neu), `src/ops/cli-commands.ts`, `src/ops/cli-help.ts`, `docs/cli.md`, Tests in `test/ops/` | Siehe Vertrag unten; ein Lauf auf leerem Verzeichnis erzeugt eine `groundnote.json`, die das Schema (`src/config/file.ts`) ohne Fehler lädt, eine `ops.env` (0600) mit zwei verschiedenen Geheimnissen ≥ 32 Zeichen, nie auf stdout; ein zweiter Lauf überschreibt nichts (`target-exists`); `doctor` danach ohne `fail` außer den genannten Handschritten | Issue, O4 | **ja**: schreibt den `access`-Block und legt Personen- und Dienst-Grants an. Issue vorab (AGENTS.md); der Code von `src/auth/` und `src/approval/` bleibt unberührt |
| **6** `docs(guide): first hit within an hour on a Linux server` | `docs/guide/server-first-hour.md` (neu, Englisch wie alle Anleitungen), `docs/guide/README.md`, `site/src/docs-nav.mjs` (Eintrag in `DOCS_NAV`, sonst bricht der Manifest-Check `site/build.mjs:55`, `:209`), `llms.txt` (Dokumentar) | Eine Person ohne Vorwissen folgt ihr auf einem frischen VPS; gemessen: von SSH-Login bis zur ersten freigegebenen Regel, die `search` findet, ≤ 60 Minuten, ohne Microsoft 365 im Pfad; danach ein Abschnitt „Kanäle anbinden“, der auf die Anleitung aus PR C4 verweist; der Manifest-Check läuft grün | PR 4, PR 5, C4 | nein |

Vertrag von `groundnote setup` (Skizze, PR 5). Neue Bezeichner Englisch; vorhandene Schlüssel sind Vertrag und bleiben
wörtlich (`public_url`, `access.team_domain`, `access.aud_mcp`, `access.aud_approval`, `access.aud_api`, `at_rest`,
`backup.kind`, `backup.directory`, `backup.deadman_url`, `backup.retention_days`):

```ts
// Eingaben als Flags oder Rückfragen; Owner: der Betreiber. Der Assistent schreibt jede Zieldatei einmal (`wx`).
const SetupInput = z.strictObject({
  publicUrl: HttpsUrl,                      // → public_url
  access: z.strictObject({                  // → access.*; aus der Cloudflare-Konsole abgeschrieben
    teamDomain: HttpsUrl, audMcp: z.string().min(1), audApproval: z.string().min(1), audApi: z.string().min(1),
  }),
  scopes: z.array(ScopeName).min(1),        // → scopes[].name, providers_allowed ["anthropic"]
  personEmail: z.email(),                   // → grants add --kind person (read, propose, decide)
  atRest: z.enum(["luks", "attested"]),     // → at_rest {kind: "volume"[, attested_at]}
  backup: z.strictObject({ directory: AbsPath, deadmanUrl: HttpsUrl, retentionDays: z.number().int().min(1) }),
  runners: z.strictObject({ extraction: z.boolean(), judge: z.boolean() }),
});
// Ausgaben und ihr einziger Schreiber:
//   groundnote.json            setup (einmal), danach der Betreiber
//   /etc/groundnote/ops.env    setup (einmal): GROUNDNOTE_OPS_TOKEN, GROUNDNOTE_SESSION_SECRET, AUTH_MODE, Pfade
//   runner.token, judge.token  setup über die vorhandenen Ops-Endpunkte (grants add), Modus 0600
//   claude-token               nie setup: der Nutzer legt das Token aus `claude setup-token` selbst ab
```

Der Assistent legt keine Cloudflare-Objekte an (kein Cloudflare-API-Token auf dem Server) und setzt keinen
`approval`-Block: ohne ihn läuft jeder Scope `manual` (`docs/configuration.md:80-81`). Kanäle richtet er nicht ein:
die Anbindung wählt der Nutzer selbst ([channel-interface.md](channel-interface.md)).

## 5. Verworfene Alternativen (je ein Satz)

- **Läufer im Groundnote-Image**: Das Image enthält kein `claude` (`Dockerfile:87-88`), und ob Claude Code in einem
  fremden öffentlichen Image weitergegeben werden darf, belegt keine Quelle.
- **Interner API-Läufer als Standard**: Er kostet je Token zusätzlich zum vorhandenen Abo (`docs/guide/extraction.md:30`)
  und bleibt Option D von O2 für Betreiber, die das Abo nicht automatisch nutzen wollen.
- **Installationsskript `curl | sh`**: Es führt ungeprüften Code als root aus, während Image und Release heute über den
  Digest und Attestierung geprüft werden (`docs/guide/install-docker.md:24-29`, `docs/releasing.md:232`).
- **Tailscale statt Cloudflare**: §2.2; claude.ai braucht OAuth, das nur `cloudflare-access` trägt.

## 6. Entscheidungen

| Nr. | Frage | Optionen | Empfehlung |
|---|---|---|---|
| O1 | Wie kommt der Läufer ohne Klon auf den Server? | A npm-Paket `groundnote` mit `bin` `groundnote-runner` und `groundnote-judge-runner`, Veröffentlichung mit Provenienz im Release-Workflow; B eine gebündelte Datei je Läufer als Release-Asset mit Attestierung; C eigenes Läufer-Image | **A**: `package.json:16-21` ist vorbereitet, die Hilfetexte nennen die Namen schon (`external-main.ts:23`), und der Nutzer bekommt die `groundnote`-CLI für die API-Befehle mit. Kosten: npm-Konto der Organisation, native Abhängigkeit `better-sqlite3` wird mitinstalliert, obwohl die Läufer sie nicht brauchen |
| O2 | Wie kommt das Abo-Token des Nutzers zu `claude`? | A Code-PR 2: der Läufer reicht genau `CLAUDE_CODE_OAUTH_TOKEN` unverändert durch, speichert und protokolliert es nie; Issue vorab (strenge Lesart „authentication“), `security-reviewer`; B Startskript des Betreibers über das gebaute `GROUNDNOTE_CLAUDE` (`external-main.ts:29`, `judge-external-main.ts:43`, `docs/guide/extraction.md:225`), Beispiel in PR 4, kein Code-PR; C `/login` auf dem Server, das sich durch Nutzung nicht verlängert [Q12]; D nur der interne API-Läufer | **B**: heute baubar ohne Code-Änderung, das Token steht nicht in der Umgebung des Läufer-Prozesses (dieselbe uid kann die Datei lesen, also gleichwertig mit A), Groundnote vermittelt es nicht [Q14]; Issue und `security-reviewer` braucht PR 4 wie A den PR 2; Preis: ein Skript außerhalb der Projekttests, das PR 4 als Beispiel liefert und am echten Aufruf prüft. A nur, wenn das Projekt das Skript nicht als Beispiel pflegen will. In allen Fällen nennt die Anleitung Q12–Q14; ob ein Timer „ordinary, individual usage“ ist, bleibt Sache des Nutzers und ist nicht belegt |
| O3 | Welche Plattenverschlüsselung empfiehlt die Anleitung auf einem VPS? | A LUKS-Datenvolume, Entsperren per SSH nach jedem Neustart; B Verschlüsselung des Anbieters mit `attested_at`; C LUKS mit Schlüsseldatei auf der Systemplatte | **A**: `doctor` erkennt es (`install-bare-metal.md:169`); B ist nur bezeugt, C schützt nur gegen ausgemusterte Platten |
| O4 | Wie weit geht `groundnote setup`? | A nur Dateien erzeugen und die nächsten Befehle nennen; B zusätzlich nach dem Start `scope create`, `key create --instance`, Schlüssel je Scope, Grants über die Ops-Endpunkte; C zusätzlich Cloudflare-Objekte per API | **B**: nimmt die fehleranfälligen Handschritte ab, ohne neue externe Zugangsdaten auf dem Server |

Notiz: O1 = A, O2 = B, O3 = A und O4 = B sind vom Projektverantwortlichen am 2026-12-03 entschieden. Außerdem betreibt
und bezahlt der Erstnutzer den Server selbst.

## 7. Nicht belegt

- Ausdrückliche Erlaubnis, das Abo per cron oder systemd zu nutzen (Q12 nennt nur „scripts“, „CI pipelines“).
- Ob `claude -p --safe-mode` `CLAUDE_CODE_OAUTH_TOKEN` liest (belegt ist nur: `--bare` liest es nicht).
- Speicherbedarf von `claude -p`; Verfügbarkeit von `claude` auf Linux arm64.
- Was `claude` mit `--no-session-persistence` und echtem Token in `~/.claude.json` und `~/.claude/` ablegt (Vermutung in
  §2.3). Im Container von PR 4 legte `claude -p` 2.1.336 mit ungültigem Token beide an; der Lauf mit echtem Token steht
  aus.
- Die Läufer mit Access-Service-Token hinter einem echten Cloudflare Access (§2.3, D495); belegt ist es nur mit einem
  Stellvertreter der Edge im Test (`test/memory/extraction/judge-runner.test.ts`). Ebenso offen: der Bind-Mount von
  `/etc/groundnote` auf das LUKS-Volume mit `ConditionPathIsMountPoint=` auf einem echten Server.
- Offizieller unbeaufsichtigter Graph-Betrieb über die 90-Tage-Regel hinaus (nur Weg (a)); ob externe Weiterleitung im
  Tenant erlaubt ist. Was für Routinen und Connectoren nicht belegt ist, steht in [channel-interface.md](channel-interface.md) §8.
- Dass claude.ai eine Tailnet-Adresse nicht erreicht (folgt aus Q10, ist aber nicht eigens belegt); eigene Domain bei Funnel.
- Preise für Domain, Zusatz-Volume und Sicherungsziel außerhalb des Servers.

## Quellen

Alle abgerufen am 2026-12-03.

- [Q1] Hetzner Cloud, Cost-Optimized: https://www.hetzner.com/cloud/cost-optimized/
- [Q2] Hetzner Cloud, Regular Performance: https://www.hetzner.com/cloud/regular-performance/
- [Q3] netcup VPS: https://www.netcup.com/de/server/vps
- [Q4] IONOS VPS: https://www.ionos.de/server/vps
- [Q5] Cloudflare Zero Trust Pläne: https://www.cloudflare.com/plans/sase-zero-trust.md
- [Q6] Cloudflare Tunnel, Routing: https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/routing-to-tunnel/
- [Q7] Cloudflare Tunnel, Remote Tunnel anlegen: https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/get-started/create-remote-tunnel/
- [Q8] Cloudflare Quick Tunnels: https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/do-more-with-tunnels/trycloudflare/
- [Q9] Cloudflare Access, Managed OAuth: https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/managed-oauth/
- [Q10] Tailscale Funnel: https://tailscale.com/kb/1223/funnel
- [Q11] Tailscale Preise: https://tailscale.com/pricing
- [Q12] Claude Code, Authentifizierung, langlebiges Token: https://code.claude.com/docs/en/authentication#generate-a-long-lived-token
- [Q13] Anthropic Consumer Terms: https://www.anthropic.com/legal/consumer-terms
- [Q14] Claude Code, Legal and compliance: https://code.claude.com/docs/en/legal-and-compliance.md
- [Q15] Claude Code, MCP: https://code.claude.com/docs/en/mcp.md
- [Q16] Microsoft Graph Permissions Reference: https://learn.microsoft.com/en-us/graph/permissions-reference
- [Q17] Entra, App-Consent-Richtlinien: https://learn.microsoft.com/en-us/entra/identity/enterprise-apps/manage-app-consent-policies
- [Q18] Entra, Nutzerzustimmung konfigurieren: https://learn.microsoft.com/en-us/entra/identity/enterprise-apps/configure-user-consent
- [Q19] Entra, Refresh-Token: https://learn.microsoft.com/en-us/entra/identity-platform/refresh-tokens
- [Q20] Microsoft Graph, Known Issues: https://learn.microsoft.com/en-us/graph/known-issues
- [Q21] Claude, Microsoft-365-Connector einrichten: https://support.claude.com/en/articles/12542951-set-up-the-microsoft-365-connector
- [Q22] Claude Code, Cloud Scheduled Tasks: https://code.claude.com/docs/en/routines
