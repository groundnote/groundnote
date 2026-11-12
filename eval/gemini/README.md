# Gemini Decision 1 gegen JEV (synthetisch, 11./12.11.2026)

Google hat am 11.11.2026 `gemini-decision-1` mit der Decisions API veröffentlicht. `decisions.ts` ist
ein Adapter mit derselben Schnittstelle wie der JEV-Client (`JevClient`/`JevAsker`), so läuft Stufe c
durch das echte `search()` und `RerankStage`, und der Vorfilter nutzt Frage und Mails aus `eval/prefilter/items.ts` und die Metriken aus
`eval/prefilter/metrics.ts`, wie `jev.ts`.
API-Form aus https://aistudio.google.com/docs/decisions-api (abgerufen 11.11.2026): `POST
/v1beta/decisions`, Header `x-goog-api-key`, gemeinsamer `input`, bis 1.000 `questions`, `noul` in
0,01–0,99, nur Eingabe-Token kosten (0,10 USD je Mio.).

```sh
pnpm eval:semantic -- --judge gemini-relevance --sweep 0.3,0.4,0.5,0.6,0.7,0.8,0.9 --no-answer-extra --out gemini-relevance-sweep
pnpm eval:semantic -- --judge jev --sweep 0.3,0.4,0.5,0.6,0.7,0.8,0.9 --no-answer-extra --out jev-sweep
pnpm eval:prefilter-gemini        # und pnpm eval:prefilter für JEV
```

- **Nur synthetische Daten**: Korpus `eval/lexical/data` plus `eval/semantic/no-answer-extra.json`
  (300 Regeln, 206 Anfragen, davon 42 ohne Antwort) und `eval/prefilter/mails.json` (40 Mails). Der
  Schlüssel ist einer der Gratisstufe, die mit Eingaben trainieren darf; der Gemini-Vorfilter nimmt
  darum kein `--input`, und `run.ts` liest nur feste Pfade.
- **Schlüssel** nur aus `~/.config/groundnote/gemini-test.key` (ein Deskriptor, `O_NOFOLLOW`, Modus
  0600 Pflicht), nie ausgegeben; Weiterleitungen abgelehnt, damit der Header nicht mitwandert. Fehlt
  die Datei, bricht der Lauf vor Modell, Temp-Verzeichnis und Netz ab.
- **Drosselung** (`Pacer`) unter 90 % der Gratisstufe (200 RPM, 50k TPM, 10.000 RPD), außerhalb der
  gemessenen Zeit. Gemini läuft mit `timeout_ms` 5000 (JEV: Vorgabe 1000), damit langsame Aufrufe in
  der Latenz stehen statt als Ausfall.
- **Stufe-c-Varianten**: `relevance` = JEV-Frage und -Kriterien wörtlich, je Kandidat eine
  `noul`-Frage, Anfrage als gemeinsame Eingabe; `answers` = strengere Frage „beantwortet die Regel die
  Anfrage?“; `score` = vier geordnete Stufen, Erwartungswert / 3.
- **Schwellensuche** wie bei JEV: ein Lauf mit Schwelle 0 und Limit 50, jede Schwelle filtert diese
  Liste (`atThreshold`). Latenz = `search()` gesamt (a+b+c) in diesem Lauf.

## Ergebnis Stufe c (206 Anfragen, 42 ohne Antwort)

| Richter | Schwelle | R@5 | Hit@5 | Fehlalarme ohne Antwort | p50 ms | p95 ms | Token | USD je Anfrage (Liste) |
|---|---|---|---|---|---|---|---|---|
| JEV 1.14.0 | 0,5 | 0,90 | 0,98 | 13/42 | 291 | 410 | 1,02 Mio. | 0,00021 |
| JEV 1.14.0 | 0,7 | 0,87 | 0,98 | 9/42 | 291 | 410 | | |
| JEV 1.14.0 | 0,8 | 0,84 | 0,97 | 6/42 | 291 | 410 | | |
| JEV 1.14.0 | 0,9 | 0,78 | 0,93 | 1/42 | 291 | 410 | | |
| Gemini `relevance` | 0,5 | 0,87 | 0,98 | 5/42 | 550 | 1192 | 1,11 Mio. | 0,00054 |
| Gemini `relevance` | 0,7 | 0,84 | 0,98 | 3/42 | 550 | 1192 | | |
| Gemini `relevance` | 0,9 | 0,79 | 0,95 | 1/42 | 550 | 1192 | | |
| Gemini `score` | 0,5 | 0,85 | 0,98 | 4/42 | 545 | 973 | 1,04 Mio. | 0,00051 |
| Gemini `score` | 0,6 | 0,81 | 0,96 | 2/42 | 545 | 973 | | |
| Gemini `answers` | 0,3 | 0,77 | 0,93 | 2/42 | 549 | 1260 | 1,06 Mio. | 0,00052 |
| Gemini `answers` | 0,7 | 0,59 | 0,74 | 1/42 | 549 | 1260 | | |

Alle Schwellen 0,3–0,9 je Richter: `eval/semantic/results/{jev,gemini-relevance,gemini-answers,gemini-score}-sweep.md`.
JEV lag am 12.11. bei 0,7 mit 9/42 Fehlalarmen. Der Auftrag nannte aus einem früheren Lauf 12/42 bei
gleichem Hit@5 0,98; dieser Lauf ist nicht im Repo abgelegt. Nimmt man die Angabe beim Wort, schwankt
JEV zwischen Läufen um etwa drei Anfragen ohne Antwort.

- **Güte**: Bei gleichem R@5 hatte Gemini `relevance` in diesem einen Lauf weniger Fehlalarme (R@5
  0,87: 5 statt 9; R@5 0,84: 3 statt 6 von 42). Der Abstand von 3–4 Anfragen liegt in der Größenordnung
  der Streuung zwischen zwei JEV-Läufen; ein Vorsprung ist damit angedeutet, nicht belegt. Hit@5 bleibt bei beiden bis 0,8 bei 0,97–0,98. Sprachübergreifend gleich
  (Hit@5 1,00), Umschreibungen bei JEV etwas besser (Hit@5 0,88 gegen 0,81 bei 0,5).
- **`answers`** ist zu streng: wenig Fehlalarme, aber Hit@5 fällt schon bei 0,5 auf 0,85.
- **`score`** gleicht `relevance` bei 0,5, kippt aber ab 0,7 steil (Hit@5 0,84); die Schwelle wäre
  empfindlich.
- **Latenz** (`search()` gesamt, a+b+c, Gratisstufe): p50 550 gegen 291 ms (1,9-fach), p95 je
  Variante 1192 (`relevance`), 1260 (`answers`) und 973 ms (`score`) gegen 410 ms bei JEV (2,4- bis
  3,1-fach). Gemessen ist nicht Stufe c allein und nicht mit `timeout_ms` 1000; ob Stufe c mit der
  Vorgabe ausfiele, ist nicht gezählt. Bei `relevance` und `answers` liegt schon p95 der ganzen Suche
  über 1000 ms, was Ausfälle mit der Vorgabe nahelegt. Ob die bezahlte Stufe schneller ist, ist nicht
  gemessen.
- **Kosten**: Gemini braucht ähnlich viele Token, kostet aber 0,10 statt 0,042 USD je Mio.: etwa das
  2,5-Fache je Anfrage. Gemessen in der Gratisstufe (0 USD); die Spalte nennt den Listenpreis.
- **Stabilität**: `answers` bekam zweimal 429 (2 von 206 Anfragen ohne Stufe c); die anderen Läufe
  liefen ohne Fehler.

## Ergebnis Vorfilter (40 Mails, 20 verwertbar, 20 leer)

| Richter | AUC | Ersparnis bei ≥ 98 % erhaltenen verwertbaren Mails | Schwelle | p50 ms | Token | USD (Liste) |
|---|---|---|---|---|---|---|
| JEV 1.14.0 | 1,000 | 50 % (20 von 20 leeren erkannt) | 0,95 | 224 | 17.485 | 0,00073 |
| Gemini Decision 1 | 1,000 | 50 % (20 von 20 leeren erkannt) | 0,73 | 263 | 9.836 | 0,00098 |

Beide trennen den synthetischen Satz vollständig; er ist leichter als echte Post und sagt nichts über
die Ersparnis im Betrieb. Gemini trennt schon bei 0,5 vollständig, JEV erst nahe 0,95.
Zahlen: `eval/prefilter/results/{jev,gemini}-synthetic.json`.

## Kosten der Messläufe

Gemini: 3,23 Mio. Token, 0,32 USD zum Listenpreis, tatsächlich 0 USD (Gratisstufe). JEV: 0,044 USD.

## Empfehlung: nicht wechseln, als Kandidat für Stufe c weiter messen

- **Nicht wechseln**: Die Gratisstufe darf mit Eingaben trainieren, kommt also für echte Bereiche nicht
  in Frage; die bezahlte Stufe braucht eine eigene Anbieterentscheidung (Provider-Eintrag neben
  `typesafe`, Auftragsverarbeitung, Datenort). Dazu kostet eine Anfrage das 2,5-Fache, und die
  Latenz (p95 der Suche 973–1260 ms gegen 410 ms) passt schlecht zur Vorgabe `timeout_ms` 1000.
- **Vorfilter**: kein Grund zu ergänzen, beide sind auf dem synthetischen Satz gleich.
- **Stufe c weiter messen**: Gemini `relevance` hatte bei gleichem Recall weniger Fehlalarme, innerhalb
  der Streuung eines Laufs. Das lohnt eine zweite Messung mit mehreren Läufen je Richter, mit bezahltem Schlüssel (Latenz, ohne Training) und mit größerem
  Satz ohne Antwort, bevor über eine Ergänzung entschieden wird, z. B. als Richter des
  Abdeckungsurteils (`COVERAGE_QUESTION`), wo die Latenz weniger zählt.

## Grenzen

- `RerankStage` kennt nur den Provider `typesafe` und verbucht zum JEV-Preis; der Runner rechnet die
  Token zum Gemini-Listenpreis um. Der Kostendeckel (0,5 USD zum JEV-Preis ≈ 1,2 USD zum Gemini-Preis)
  gilt je Lauf, nicht über mehrere Läufe.
- Dass nur synthetische Daten gehen, sichern die beiden Runner, nicht das Modul: ein künftiger Harness,
  der `geminiClient` an `stageC` gibt, ginge an der Provider-Prüfung vorbei. Für echte Daten braucht
  Gemini einen eigenen Provider-Namen in `stage-c.ts`.
- Ein Lauf je Richter; die Streuung schätzt nur der Abstand zum früheren, nicht abgelegten JEV-Lauf
  (9 gegen 12 von 42).
- Die zwei 429 trotz Drosselung sind nicht geklärt; vermutlich zählt Google Token anders als die
  gemeldeten Eingabe-Token, die der `Pacer` bucht.
