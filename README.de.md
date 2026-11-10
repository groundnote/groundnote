# Groundnote

Groundnote ist ein selbst betriebener [MCP](https://modelcontextprotocol.io)-Server. Er hält Regeln
aus Besprechungen und Mails mit Zitat, Quelle und Datum fest, damit ein KI-Assistent sie Monate
später wiederfindet. Die ausführliche Beschreibung steht in der [englischen README](README.md).

> **Stand: früh, noch nicht veröffentlicht.** Gebaut sind die Suchstufen a, b (lokales
> Embedding-Modell) und c (JEV-Prüfer mit Monatsdeckel), die Freigabeseite mit den
> Freigabemodi A, B und C für Regeln und Struktur, der Wissensgraph, der MCP-Server, die CLI mit
> `doctor`, die nächtliche Datensicherung für einen Timer des Betriebssystems, die Zubringer für
> Jamie und Microsoft Graph sowie das endgültige Löschen mit verschlüsselten Sicherungen. Es fehlen
> noch API-Anbieter für Stufe b, Sammelbericht und Modell-Klassifikator der Freigabemodi und die
> Überwachung von Litestream durch den Dienst.

## Wozu

In der Werkstattbesprechung im März sagt Mara: „matte black frames need two extra days in the
oven.“ Im November fragt ein Kunde per Mail, ob sein Rahmen in RAL 9005 bis Freitag fertig sein
kann. Groundnote hat den Satz als Regel gespeichert, mit Besprechung und Minute, und ein Mensch hat
sie einmal bestätigt. Der Assistent bekommt die Regel samt Zitat und Datum zurück, gefunden über das
Synonym „RAL 9005“ = „matte black“.

## Kernideen

- **Bereiche:** je eine SQLite-Datei, keine Abfragen über Dateigrenzen hinweg.
- **Nur anhängen:** Eine Regel wird nie überschrieben, eine Änderung ist eine neue Fassung.
- **Freigabe-Modi A/B/C, eigene Seite.** Über MCP lässt sich nur vorschlagen, nichts bestätigen.
  Was danach passiert, steht je Bereich in der Konfiguration: **A `autonomous`** (der Code
  übernimmt), **B `classified`** (er übernimmt, außer die Regel berührt eine sensible Klasse) oder
  **C `manual`** (ein Mensch entscheidet alles; ohne `approval`-Block läuft jeder Bereich so).
  Entscheidet nur Code, nie ein Modell. **Pflichtausnahmen** (Zahlungsdaten, Zugangsdaten,
  Widersprüche, Einschleusungssignale, ungeprüfte Zitate, externe Absender mit sensiblem Inhalt,
  unsichere Fälle) gehen in jedem Modus an einen Menschen. Automatisch Übernommenes ist in jeder
  Antwort gekennzeichnet und lässt sich mit `rule_retract` zurücknehmen. Einzelheiten: [docs/approval-modes.md](docs/approval-modes.md).
- **Zitate werden gegen die gespeicherte Quelle geprüft.** Ein manueller Vorschlag ohne Quelle bleibt ungeprüft und ist auf der Freigabeseite so markiert.
- **Gestufte Suche a/b/c:** Jede Antwort nennt, welche Stufe gelaufen ist. Stufe b rechnet mit einem
  lokalen Modell, ohne dass Text den Rechner verlässt. Stufe c (JEV-Prüfer von TypeSafe AI)
  verarbeitet Suchanfrage und Regeltexte in den USA. Beide sind standardmäßig aus.

## Schnellstart und Betrieb

Die Doku ist englisch. Einstieg für Betreiber: [Anleitungen](docs/guide/README.md); für KI-Assistenten: [llms.txt](llms.txt). Bauen, starten und mit Claude Code verbinden: [Quickstart](README.md#quickstart). Konfiguration,
Cloudflare Access und Datensicherung: [docs/configuration.md](docs/configuration.md). Sicherheit und
Meldeweg: [SECURITY.md](SECURITY.md). Mitarbeit: [CONTRIBUTING.md](CONTRIBUTING.md). Einbinden in
Claude, Cursor und VS Code: [Connect your MCP client](README.md#connect-your-mcp-client).

## Betreut von

Ruben Sylvester ([`rubensyv` auf GitHub](https://github.com/rubensyv)).

## Lizenz

[Apache License 2.0](LICENSE). Copyright 2026 Ruben Sylvester.
