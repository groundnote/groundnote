# Testdaten und Historie: Scan vom 2026-11-18

Bericht zu [release-checklist.md](release-checklist.md) §4 „Test data and history“. Er nennt Fundstellen
(Commit, Pfad, Zeile, Art) und nie den Wert selbst. Der Scan selbst änderte nichts; was danach in HEAD ersetzt
wurde und dass die Historie bleibt, steht unter „Entschieden“ und im Nachtrag.

Stand: `main` bei `1f27730c`, alle Refs des Klons (`--all`).

## Ergebnis in Kürze

- **gitleaks** über die ganze Historie: 44 Treffer in 23 Commits, alle unter `test/`, alle erfundene
  Testwerte, die das Muster eines Schlüssels haben, weil der Test genau dieses Muster prüft. Außerhalb von
  `test/` fand gitleaks nichts.
- **Durchsuch-Skript** über `eval/` und `test/` (3024 Dateiversionen aus 990 Commits und HEAD): 823
  Funde sind am Wert selbst als erfunden erkennbar, 8 sind technische Kennungen und 31 brauchen einen
  Menschen. Von diesen 31 sind nach Sichtung 3 Fehlalarme des Musters, 24 erfundene Testwerte, die das
  Skript nicht als solche erkennen kann, 2 allgemeine Rollenadressen bei einem Mailanbieter und 2 IBANs
  mit gültiger Prüfsumme. Personendaten einer echten Person habe ich nicht gefunden.
- Alles, was beim Scan nur noch in der Historie stand (17 Funde), ist am Wert als erfunden erkennbar. Nach
  dem Ersatz kommen die vier ersetzten Werte dazu (Nachtrag).
- Die zwei IBANs und die zwei Rollenadressen sind in HEAD ersetzt (Nachtrag unten); die Historie behält
  sie.
- Offen bleibt der Blick der Maintainer auf `eval/` und `test/`, den die Checkliste verlangt.

## 1. gitleaks

```sh
gitleaks git --log-opts=--all --redact --no-banner --report-format json --report-path <datei> .
```

gitleaks 8.30.1, 1696 Commits, Standardregeln, `--redact`. Exit 1 mit 44 Treffern:

| Regel | Pfad | Commit:Zeile | Einstufung |
|---|---|---|---|
| `age-secret-key` | `test/ops/doctor-run.test.ts` | `b3ebca19`:499, `b50d3c2e`:499, `ba13429a`:421 | erfunden: ein einziges Zeichen wiederholt, als Fremdkörper im Sicherungsordner |
| `generic-api-key` | `test/decision/policy/intake.test.ts` | `9fd277c4`:225, `b3ebca19`:227, `b50d3c2e`:227 | erfunden: WLAN-Passwort in einer erfundenen Mail, die die Ablehnung von Geheimnissen prüft |
| `generic-api-key` | `test/deploy/integrity-reporter.test.ts` | `08649421`:70, :71, `2f2f9afb`:67, :68, `7392f914`:70, :71, `eda25c5c`:60, :61 | erfunden: Werte mit dem Präfix `invented-` |
| `generic-api-key` | `test/eval/gemini-decisions.test.ts` | `7c8a94b1`:10, `96b2b569`:10, `b4982576`:10 | erfunden: im Code als „Invented, … never a real one“ ausgewiesen |
| `generic-api-key` | `test/http/events-notion.test.ts` | `133f8ac9`:63, `2328d38d`:62, `2c167f20`:62 | erfunden: Zählfolge `0123456789abcdef` |
| `generic-api-key` | `test/http/quote-oracle.test.ts` | `b3ebca19`:20, `b50d3c2e`:20, `eb39dfe4`:20 | erfunden: Token in einer Link-URL auf `files.example.org` |
| `generic-api-key` | `test/mcp/sealed-write.test.ts` | `40734f49`:27, `61b1e8df`:27, `730ce951`:27 | erfunden: Wert beginnt mit `ERFUNDEN-` |
| `generic-api-key` | `test/ops/cli-json.test.ts` | `73040be9`, `83965f67`, `be4d469b` je :161, :162, :281 | erfunden: Grant-Token und Notion-Token aus Tastatur- und Alphabetfolgen |
| `generic-api-key` | `test/ops/doctor-redaction.test.ts` | `b3ebca19`:284, `b50d3c2e`:284, `ba13429a`:271 | erfunden: age-Präfix mit `ABCDEF` |
| `generic-api-key` | `test/search/rerank/fake-jev.ts` | `b3ebca19`:3, `b50d3c2e`:3, `f443a711`:3 | erfunden: Zählfolge in einem Fake-Dienst |
| `jwt` | `test/ops/support/cli-harness.ts` | `b3ebca19`:7, `b50d3c2e`:7, `f28421e7`:7 | erfunden: Claim `sub` ist `test` |

Ein Repository ohne Treffer bekommt man so nicht: Die Tests prüfen, dass Groundnote solche Muster
erkennt und schwärzt, also müssen sie die Muster enthalten. Für das Secret Scanning von GitHub nach
Schritt 5.2 heißt das, dass diese Stellen dort ebenfalls auftauchen können und als Testdaten geschlossen
werden.

## 2. Durchsuch-Skript

```sh
node scripts/scan-test-data.mjs            # Markdown wie unten
node scripts/scan-test-data.mjs --json     # ein Objekt je Fund, ohne Wert
```

Das Skript liest jede Dateiversion unter `eval/` und `test/` aus allen Refs und HEAD und sucht
Mailadressen, Telefonnummern, IBANs, Anschriften (Straße mit Hausnummer, PLZ mit Ort) und Namen (ein
häufiger Vorname vor einem großgeschriebenen Wort). Am Wert erkennt es „erfunden“: reservierte Domains
(`example.org`, `.test`, `.invalid` …), falsche IBAN-Prüfsumme, bekannte Beispiel-IBANs, Zählfolgen,
`Muster`, `Beispiel`, `Mustermann`. Technische Adressformen (Algorithmen von OpenSSH, Chat-Kennungen von
Teams, Dienstkonten) zählt es als „technisch“. Alles andere ist „prüfen“. Exit 1 heißt: es gibt Funde
der Klasse „prüfen“.

| Art | erfunden (HEAD) | erfunden (nur Historie) | technisch | prüfen (HEAD) | prüfen (nur Historie) |
|---|---|---|---|---|---|
| Mailadresse | 673 | 15 | 8 | 8 | 0 |
| Telefonnummer | 9 | 0 | 0 | 3 | 0 |
| IBAN | 13 | 0 | 0 | 2 | 0 |
| Anschrift | 4 | 0 | 0 | 1 | 0 |
| Name | 107 | 2 | 0 | 17 | 0 |

### Sichtung der Klasse „prüfen“

Zeile in HEAD; der Commit ist der, der die Stelle zuerst brachte.

| Art | Commit | Pfad | Zeile | Einschätzung |
|---|---|---|---|---|
| Anschrift | `f1d47e97` | `eval/lexical/data/queries.json` | 1023 | Fehlalarm: Artikelnummer vor einem Produktnamen |
| IBAN | `2102d049` | `test/approval/exceptions.test.ts` | 198 | gültige Prüfsumme, nicht in der Liste des Skripts; ersetzt in `903d0044`, nur noch Historie |
| IBAN | `2102d049` | `test/approval/exceptions.test.ts` | 200 | wie oben; ersetzt in `903d0044`, nur noch Historie |
| Mailadresse | `b2aec294` | `test/auth/access-jwt.test.ts` | 37 | erfunden: Homoglyph-Variante von `example.org` (Kelvin-Zeichen) |
| Mailadresse | `b2aec294` | `test/auth/access-jwt.test.ts` | 42 | erfunden: dieselbe Variante, klein geschrieben |
| Mailadresse | `a473d71a` | `test/decision/policy/sender.test.ts` | 66 | erfunden: Domain mit vorangestelltem Buchstaben vor `example.org` |
| Mailadresse | `c25d4faf` | `test/domain/schemas.test.ts` | 9 | erfunden: Form einer Message-ID von Gmail, kein Postfach |
| Mailadresse | `739e8255` | `test/identity/candidates.test.ts` | 96 | allgemeine Rollenadresse (`info@`) bei einem großen Mailanbieter, keine Person; ersetzt in `903d0044`, nur noch Historie |
| Mailadresse | `739e8255` | `test/identity/candidates.test.ts` | 96 | wie oben (`kontakt@`); ersetzt in `903d0044`, nur noch Historie |
| Mailadresse | `eb39dfe4` | `test/security/injection-linear.test.ts` | 124 | erfunden: Ein-Buchstaben-Adresse in einer Liste von Angriffswörtern |
| Mailadresse | `cdc437fc` | `test/security/injection-linear.test.ts` | 163 | erfunden: Angreiferadresse eines Prompt-Injection-Falls |
| Name | `2025e683` | `eval/lexical/data/heldout/queries.json` | 136 | erfunden: synthetischer Korpus (`eval/semantic/README.md`, `docs/search/lexical.md`) |
| Name | `2025e683` | `eval/lexical/data/heldout/queries.json` | 142 | erfunden: wie oben |
| Name | `2025e683` | `eval/lexical/data/heldout/queries.json` | 147 | erfunden: wie oben |
| Name | `f1d47e97` | `eval/lexical/data/queries.json` | 1144 | erfunden: wie oben |
| Name | `b2a13165` | `test/connectors/clickup/handoff.test.ts` | 20 | erfunden: Stabreim-Name einer Testperson |
| Name | `8fabdec2` | `test/graph/relink-speaker.test.ts` | 203 | erfunden: Testperson mit Kurzform als Alias |
| Name | `8fabdec2` | `test/graph/relink-speaker.test.ts` | 217 | erfunden: dieselbe Person und ein absichtlich falsch geschriebenes „Beispiel“ |
| Name | `4787fa08` | `test/graph/resolve.test.ts` | 81 | erfunden: Nachname „Ziel“ |
| Name | `b2a13165` | `test/handoff/service.test.ts` | 26 | erfunden: Stabreim-Name wie in `handoff.test.ts` |
| Name | `bd80a36c` | `test/http/sealed-operations.test.ts` | 199 | erfunden: Nachname „Neu“ |
| Name | `09a9e316` | `test/http/sealed-operations.test.ts` | 209 | erfunden: Nachname „Zweitname“ |
| Name | `0b42bcc7` | `test/http/sealed-read.test.ts` | 324 | erfunden: Nachname „Zwei“ |
| Name | `0b42bcc7` | `test/http/sealed-read.test.ts` | 325 | erfunden: Nachname „Drei“ |
| Name | `38982c4f` | `test/knowledge/service.test.ts` | 40 | erfunden: Stabreim-Name wie in `handoff.test.ts` |
| Name | `38982c4f` | `test/knowledge/service.test.ts` | 41 | erfunden: Stabreim-Name |
| Name | `7816f4ce` | `test/sealed/store.test.ts` | 267 | erfunden: Nachname „Archiv“ |
| Name | `2897212a` | `test/structure/adoption.test.ts` | 171 | erfunden: Nachname „Beispielhaft“ |
| Telefonnummer | `c38f35d8` | `test/decision/policy/classify.test.ts` | 208 | Fehlalarm: IBAN mit kyrillischem Buchstaben, den die IBAN-Regel absichtlich nicht nimmt |
| Telefonnummer | `d7881723` | `test/memory/contracts/identity.test.ts` | 24 | erfunden: Zählfolge in einer Testnummer zur Normalisierung |
| Telefonnummer | `e2f1d750` | `test/memory/kinds/practice-2.test.ts` | 55 | Fehlalarm: Lagerkennung |

Zusammen: 3 Fehlalarme des Musters, 24 erfundene Werte, 2 Rollenadressen und 2 IBANs; die letzten vier sind
in HEAD ersetzt (Zeilen dieser Tabelle: Stand `1f27730c`).

### Grenzen

- Namen findet das Skript nur nach einer Liste häufiger Vornamen. Ein Name ohne solchen Vornamen, ein
  Firmenname oder ein Name in einer anderen Schreibweise entgeht ihm. Darum bleibt der Blick der
  Maintainer Teil der Checkliste.
- Gelesen werden Textdateien bis 4 MiB; Binärdateien (Bilder, PDFs, Datenbanken) liest es nicht.
- Die Historie ist die des Klons mit allen Refs. Was nur auf einem anderen Klon liegt, fehlt.

## Entschieden

Vom Koordinator am 2026-11-18, technisch; der Betreiber kann jederzeit widersprechen.

1. Die zwei IBANs in `test/approval/exceptions.test.ts` sind durch die Beispiele des SWIFT-IBAN-Registers
   für GB (`GB29 NWBK …`) und AT (`AT61 1904 …`) ersetzt; das Skript kennt beide als Beispiel.
2. Die zwei Rollenadressen in `test/identity/candidates.test.ts` liegen jetzt auf einer reservierten Domain
   (RFC 2606), die der Test als Freemail einträgt. Die eingebaute Liste prüft
   `test/memory/contracts/config.test.ts` Domain für Domain.
3. Die Historie wird nicht umgeschrieben: Nichts in ihr gehört einer echten Person.

## Nachtrag: Scan nach dem Ersatz

`node scripts/scan-test-data.mjs` auf `044a5c5d` (Ersatz, mit `main` bei `6d736ab0` zusammengeführt; 3044
Dateiversionen aus 994 Commits aller Refs):

| Art | erfunden (HEAD) | erfunden (nur Historie) | technisch | prüfen (HEAD) | prüfen (nur Historie) |
|---|---|---|---|---|---|
| Mailadresse | 675 | 19 | 8 | 6 | 2 |
| Telefonnummer | 9 | 0 | 0 | 3 | 0 |
| IBAN | 15 | 1 | 0 | 0 | 2 |
| Anschrift | 4 | 0 | 0 | 1 | 0 |
| Name | 107 | 2 | 0 | 17 | 0 |

Die vier ersetzten Werte stehen nur noch in der Historie (`2102d049` und `739e8255`, Klasse „prüfen“, nur
Historie). Die IBAN „erfunden, nur Historie“ ist das Prüfziffer-Beispiel, das der erste Ersatz kurz
trug. Die übrigen Funde der Klasse „prüfen“ in HEAD sind die der Sichtung oben.

## Nachtrag: Stand vom 2026-11-19

`main` bei `fb627718`, 34 Commits nach dem Scan oben. Gescannt: `eval/` und `test/`, 3350 Dateiversionen aus 1082
Commits aller Refs dieses Klons und HEAD.

- **gitleaks** über die neuen Commits (`gitleaks git --log-opts="1f27730c..origin/main" --redact`): keine Treffer.
- **Durchsuch-Skript** über `eval/` und `test/`, alle Refs (`node scripts/scan-test-data.mjs --json`):

| Art | erfunden (HEAD) | erfunden (nur Historie) | technisch | prüfen (HEAD) | prüfen (nur Historie) |
|---|---|---|---|---|---|
| Mailadresse | 732 | 18 | 8 | 6 | 2 |
| Telefonnummer | 9 | 0 | 0 | 3 | 0 |
| IBAN | 17 | 1 | 0 | 0 | 2 |
| Anschrift | 4 | 0 | 0 | 1 | 0 |
| Name | 111 | 1 | 0 | 17 | 0 |

Die 31 Funde der Klasse „prüfen“ sind dieselben wie oben: Jede ihrer 22 Stellen (Pfad und Commit) steht in
der Sichtung dieses Berichts. Neu sind nur Funde der Klasse „erfunden“ aus den Tests seit dem 18.11. Dass „erfunden
(nur Historie)“ um zwei sank, liegt vermutlich an den Refs: Der Scan liest alle Refs dieses Klons, und Branches, die
seit dem 18.11. nach dem Merge gelöscht wurden, fehlen darin mit den Versionen, die nur sie trugen. Offen bleibt
der Blick der Maintainer auf `eval/` und `test/`.

## Nachtrag: Stand vom 2026-11-24

`main` bei `1b0967d7`, mit #389 zusammengeführt; alle Refs dieses Klons (106 Remote-Branches und 440 lokale Branches,
die mehr Historie tragen als GitHub) und HEAD. Die Sichtung macht die Sitzung; eine menschliche Durchsicht entfällt
(Entscheidung des Maintainers vom 2026-11-19, Restrisiko angenommen).

- **gitleaks** 8.30.1 über die ganze Historie (`gitleaks git --log-opts=--all --redact`, 1982 Commits): 48 Treffer in
  27 Commits, alle unter `test/`. Neu gegenüber dem 18.11. sind Stellen in drei Dateien, alle erfunden:
  `test/trust/support-wiring.ts`:70 (`generic-api-key`, Wert mit `test-key` und Zählfolge),
  `test/decision/policy/sample.test.ts`:259/264 und `test/trust/sample-ops.test.ts`:89/92 (`github-pat`, Präfix mit
  Zählfolge und Alphabet, der Test prüft, dass ein Token im Grund abgelehnt wird). `test/ops/cli-json.test.ts` und
  `test/mcp/sealed-write.test.ts` tauchen nur noch in zwei der drei Commits vom 18.11. auf (Refs gelöscht).
- **Durchsuch-Skript** über `eval/` und `test/`:

| Art | erfunden (HEAD) | erfunden (nur Historie) | technisch | prüfen (HEAD) | prüfen (nur Historie) |
|---|---|---|---|---|---|
| Mailadresse | 795 | 18 | 8 | 6 | 2 |
| Telefonnummer | 10 | 0 | 0 | 6 | 0 |
| IBAN | 23 | 1 | 0 | 1 | 2 |
| Anschrift | 5 | 0 | 0 | 3 | 0 |
| Name | 118 | 1 | 0 | 17 | 0 |

  Neu in der Klasse „prüfen“ sind sechs Funde an drei Stellen, alle erfunden:
  `test/decision/policy/digit-run-measurement.test.ts` (`3a8cf682`, Zeilen 68, 86, 88, 91: Angriffsformen aus den
  Beispiel-IBANs des SWIFT-Registers und der Prüfziffer-Beispiele, zerlegt oder mit Datum vermischt),
  `test/decision/policy/doubt-scope.test.ts`:39 und `test/decision/policy/doubt-sites.test.ts`:25 (Anschrift einer
  „Muster Beschläge GmbH“ in Musterstadt). Die übrigen 31 sind die der Sichtung oben.
- **Durchsuch-Skript über den übrigen Baum** (`--paths` mit `src`, `docs`, `site`, `scripts`, `.github`, `deploy`,
  `examples`, den Markdown-Dateien im Wurzelordner, `NOTICE`, `licenses`, `assets`), alle Refs: Klasse „prüfen“ sind
  Fehlalarme (Entscheidungs- und Migrationsnummern wie `D424`, `0006/0007` als Telefonnummer, Beispielnamen in
  `scripts/scan-test-data.mjs` selbst), die Namen und Adressen der Urheber in Lizenztexten Dritter (`licenses/`,
  `NOTICE`) und das Impressum der Website in `site/src/legal.json`, das öffentlich sein soll.
- **Identitäten in der Historie** (`git log --all --format='%an <%ae>%n%cn <%ce>'` und die Trailer
  `Signed-off-by`): neben der Projektadresse, `users.noreply.github.com`, Dependabot und `noreply@anthropic.com`
  steht die private Adresse des Maintainers, auf `main` im ersten Commit (`3192cfd3`) und in einer Commit-Nachricht
  (`2a22c710`), außerhalb von `main` als Autor, Committer oder im `Signed-off-by` in 35 Commits der übrigen 105
  Remote-Branches und in 612 der 1526 Commits, die von den Köpfen der Pull Requests aus erreichbar sind, aber nicht
  von `main` (441 `refs/pull/*/head`, die sich nicht selbst löschen lassen). Daten Dritter sind das nicht. Der Maintainer hat am
  2026-11-24 entschieden, das anzunehmen (E-041): Ein Umschreiben bräuchte einen Force-Push, und die Köpfe der Pull
  Requests behielten die Adresse trotzdem. `.mailmap` zeigt sie und die der Projektadresse unter der
  noreply-Adresse von GitHub an, die neue Commits tragen (E-042); die Commits selbst ändert sie nicht.
