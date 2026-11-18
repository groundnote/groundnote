const GH = "https://github.com/groundnote/groundnote";

export default {
  lang: "de",
  locale: "de_DE",
  home: "/de/",
  other: { label: "English", lang: "en", home: "/", privacy: "/privacy/", legal: "/legal/" },
  docsLabel: "Dokumentation",
  docsHint: " (auf Englisch)",
  docsHome: "/de/docs/",
  imageDir: "/img/de/",
  demo: { wide: "/img/demo-search-de.svg", narrow: "/img/demo-search-de-narrow.svg" },
  privacyPath: "/de/privacy/",
  legalPath: "/de/legal/",
  nav: { aria: "Hauptmenü", skip: "Zum Inhalt springen", homeAria: "Groundnote, Startseite" },
  docs: {
    menu: "Seiten der Dokumentation",
    navAria: "Dokumentation",
    edit: "Auf GitHub bearbeiten",
    notice: "Diese Seite gibt es bisher nur auf Englisch.",
    indexTitle: "Dokumentation",
    indexDescription: "Konfiguration, Architektur, Suche, Sicherheit und Projektdokumente zu Groundnote.",
    indexIntro: `Alles hier entsteht aus dem Ordner <code>docs/</code> des Repositorys, bisher nur auf Englisch. Wer Groundnote zuerst ausprobieren will, folgt dem <a href="${GH}/blob/main/README.md#quickstart">Schnellstart im README</a>.`,
    anchorLabel: "Link zu diesem Abschnitt",
    tableLabel: "Tabelle",
    onThisPage: "Auf dieser Seite",
    crumbsAria: "Navigationspfad",
    pagerAria: "Vorherige und nächste Seite",
    previous: "Zurück",
    next: "Weiter",
    search: "Dokumentation durchsuchen",
    searchTitle: "Dokumentation durchsuchen",
    searchPlaceholder: "Suchbegriff, zum Beispiel restore backup",
    searchClose: "Schließen",
    searchHint: "Durchsucht alle Seiten. Die Seiten sind auf Englisch, englische Begriffe finden mehr. Esc schließt.",
    searchEmpty: "Nichts passt zu „%s“. Versuche weniger oder kürzere Wörter.",
    searchOne: "1 Abschnitt gefunden",
    searchMany: "%d Abschnitte gefunden",
    searchMore: "%d Abschnitte gefunden, hier die besten %n",
    searchLoading: "Lade den Suchindex …",
    searchFailed: "Der Suchindex ließ sich nicht laden. Die Liste aller Seiten steht auf der Startseite der Dokumentation.",
    copy: "Kopieren",
    copied: "Kopiert",
    copyFailed: "Nicht kopiert, Text bitte markieren",
  },
  footer: {
    license: `<a href="${GH}/blob/main/LICENSE">Lizenz: Apache-2.0</a>`,
    maintainer: `Betreut von <a href="https://github.com/rubensyv">rubensyv</a>`,
    operator: "Groundnote ist ein Open-Source-Projekt. Die Seite betreibt die Sylvester UG (haftungsbeschränkt).",
    privacy: "Datenschutz",
    legal: "Impressum",
  },
  meta: {
    image: "/social-preview-de.png",
    title: "Groundnote: Regeln aus Besprechungen und Mails, mit Zitat und Quelle",
    description:
      "Ein selbst betriebener MCP-Server, der Regeln aus Besprechungen und Mails mit Zitat, Quelle und Datum festhält, damit ein KI-Assistent sie wiederfindet.",
    imageAlt: "Das Groundnote-Logo: eine Notiz, eingepflanzt in eine Bodenlinie.",
  },
  hero: {
    title: "Die Regel aus dem März, im&nbsp;November gefunden.",
    lead: "Groundnote ist ein selbst betriebener MCP-Server. Er hält Regeln aus Besprechungen und Mails mit Zitat, Quelle und Datum fest, damit dein KI-Assistent sie wiederfindet.",
    github: "Auf GitHub ansehen",
    docs: "Dokumentation lesen",
    demoAlt:
      "Ein Terminal schickt die Frage eines Kunden nach einem Rahmen in RAL 9005 an ein lokales Groundnote. Die Antwort ist eine Regel aus einer Besprechung im März, mit Zitat, Sprecherin und der Minute in der Aufnahme.",
    demoNote: `Eine echte Suche in einer lokalen Instanz mit erfundenen Daten, formatiert von <a href="${GH}/blob/main/site/src/img/demo-search-de.hit.jq"><code>demo-search-de.hit.jq</code></a>. Der <a href="${GH}/blob/main/site/src/img/demo-search-de.source.md">Rohlauf</a> liegt im Repository.`,
  },
  why: {
    heading: "Wozu",
    marchLabel: "März, Werkstattbesprechung. Mara sagt:",
    marchQuote: "„Mattschwarze Rahmen brauchen zwei Tage länger im Ofen.“",
    novemberLabel: "November, ein Kunde schreibt:",
    novemberQuote: "„Könnt ihr meinen Rahmen bis Freitag in RAL 9005 lackieren?“",
    body: [
      `Niemand erinnert sich an die Besprechung, und erst recht nicht daran, dass RAL 9005 der Lack ist, den die Werkstatt mattschwarz nennt.`,
      `Groundnote hält den Satz als Regel fest, zusammen mit der Besprechung und der Minute, in der er fiel. Ein Mensch bestätigt ihn einmal. Kommt die Mail, fragt der Assistent Groundnote und bekommt die Regel mit Zitat und Datum zurück. Hat 180 Tage lang niemand die Regel bestätigt oder geprüft (einstellbar), fragt die Antwort, ob sie noch gilt.`,
      `Groundnote entscheidet nichts und antwortet niemandem in deinem Namen. Es sagt dir, was wer wann gesagt hat.`,
    ],
  },
  how: {
    heading: "Wie es arbeitet",
    flowAlt:
      "Vier Schritte: Eine Besprechung oder Mail wird erfasst, ein Assistent schlägt eine Regel mit Zitat vor, Code übernimmt sie je nach Modus des Bereichs oder ein Mensch gibt sie auf einer eigenen Seite frei, die Suche antwortet mit der Regel und ihrer Quelle.",
    steps: [
      {
        title: "Erfassen",
        text: `Das Transkript einer Besprechung oder eine Mail geht an <code>POST /v1/sources</code> und wird so gespeichert, wie es ankam. Die Zubringer für Jamie und Microsoft Graph tun das selbst. Für alles andere ruft dein eigenes Skript die API auf.`,
      },
      {
        title: "Vorschlagen",
        text: `Ein Assistent liest den Text und ruft <code>propose_rule</code> mit einer Aussage und einem Zitat auf. Das Zitat muss in der gespeicherten Quelle stehen, sonst wird der Vorschlag abgelehnt. Ein manueller Vorschlag ohne gespeicherte Quelle lässt sich nicht prüfen, die Freigabeseite markiert ihn als ungeprüft.`,
      },
      {
        title: "Freigeben",
        text: `Jeder Bereich legt einen Modus fest. In C wartet jeder Vorschlag auf einen Menschen; ohne <code>approval</code>-Block läuft jeder Bereich so. In A und B übernimmt deterministischer Code, was er darf, nie ein Modell. Zahlungsdaten, Widersprüche, Einschleusungssignale und die übrigen <a href="/de/docs/approval-modes/">Pflichtausnahmen</a> warten in jedem Modus auf einen Menschen.`,
      },
      {
        title: "Antworten",
        text: `<code>search_rules</code> liefert die Regel mit Zitat und Quelle, frühere und spätere Fassungen, widersprechende und verwandte Regeln und ihren Platz in deiner Struktur.`,
      },
    ],
    after: "Regeln werden nie überschrieben. Eine Änderung ist eine neue Fassung, und die alte verweist auf ihre Nachfolgerin.",
  },
  search: {
    heading: "Suche in drei Stufen",
    alt: "Stufe a (lexikalisch, lokal) und Stufe b (ein lokales Embedding-Modell, standardmäßig aus) werden zusammengeführt. Stufe c, ein Prüfer in den USA, ist standardmäßig aus. Jede Antwort nennt, welche Stufen gelaufen sind.",
    stages: [
      {
        name: "a",
        text: `Läuft auf deinem Rechner und ist immer an. Sie kennt Schreibweisen, Wortformen, deutsche Komposita, Tippfehler und deine Synonymliste. So findet „RAL 9005“ die Regel zu „mattschwarz“.`,
      },
      {
        name: "b",
        text: `Rechnet Regeln und Anfragen mit einem lokalen ONNX-Modell in Vektoren um, das einmal per <code>groundnote model fetch</code> geladen wird, und führt die Ränge mit Stufe a zusammen. Nichts verlässt deinen Rechner. Standardmäßig aus.`,
      },
      {
        name: "c",
        text: `Schickt die besten Kandidaten an den <span class="abroad">JEV-Prüfer von TypeSafe AI in den USA</span>, der sie innerhalb eines Monatsdeckels neu ordnet. Standardmäßig aus.`,
      },
    ],
    after: `Jede Antwort führt jede Stufe als <code>ran</code>, <code>off</code>, <code>failed</code>, <code>budget</code> oder <code>not-allowed</code> auf. Du siehst also, wenn eine Stufe nicht gelaufen ist.`,
  },
  measured: {
    heading: "Was die Messungen sagen",
    lexicalBasis: `Stufe a im Vergleich mit einfacher Volltextsuche auf synthetischen Testdaten, die beim Einstellen der Suche nicht benutzt wurden: 300 erfundene Regeln und 137 Anfragen, erst danach geschrieben. Quelle: <a href="${GH}/blob/main/eval/lexical/results/latest.md">Bericht zur lexikalischen Suche</a>.`,
    lexicalWorse: `Die letzten beiden Zeilen sind schlechter geworden, das ist der Preis der zusätzlichen Varianten. <a href="/de/docs/search/lexical/">Die Dokumentation zur Suche</a> zeigt alle Testdaten und was jeder Schritt bringt.`,
    lexicalHead: ["", "Einfache Volltextsuche", "Stufe a, Standardwerte"],
    lexicalCaption: "Stufe a auf synthetischen Testdaten aus 300 erfundenen Regeln und 137 Anfragen",
    lexicalRows: [
      ["Relevante Regeln unter den ersten zehn (recall@10)", "67 %", "75 %"],
      ["Rang des ersten relevanten Treffers (MRR, 1,0 = immer zuerst)", "0,66", "0,80"],
      ["Veraltete Fassung steht über der aktuellen Regel", "86 %", "7 %"],
      ["Fragen ohne Antwort, die trotzdem einen sicheren Treffer bekommen", "17 %", "25 %", "worse"],
      ["Suchzeit, 95. Perzentil", "1,2 ms", "1,7 ms", "worse"],
    ],
    semanticBasis: `Stufen b und c auf synthetischen Testdaten aus 300 Regeln und 180 Anfragen, mit <code>bge-m3</code>, durch die echte Suche. Quelle: <a href="${GH}/blob/main/eval/semantic/results/latest.md">Bericht zur semantischen Suche</a>.`,
    semanticNotes: [
      `Auf diesen Testdaten hilft Stufe b am meisten bei Umschreibungen (recall@5 von 30 % auf 54 %) und bei Fragen in der jeweils anderen Sprache, Deutsch oder Englisch (von 48 % auf 85 %). Nur Stufe c filtert Fragen ohne Antwort heraus.`,
      `Nicht alles wird besser. Jede Stufe kostet Suchzeit, und Stufe c drückt einzelne Kategorien: recall@5 fällt bei Anfragen mit Codes von 86 % auf 80 % und bei direkten Fragen von 95 % auf 91 %. Mit geladenem Modell brauchte der Messprozess 6,6 GB Speicher. Die JEV-Aufrufe des ganzen Laufs kosteten 0,06 USD.`,
    ],
    semanticHead: ["", "a", "a + b", "a + b + c"],
    semanticCaption: "Suchstufen auf synthetischen Testdaten aus 300 Regeln und 180 Anfragen",
    semanticRows: [
      ["Relevante Regeln unter den ersten fünf (recall@5)", "73 %", "84 %", "90 %"],
      ["Rang des ersten relevanten Treffers (MRR)", "0,83", "0,89", "0,98"],
      ["Fragen ohne Antwort, die trotzdem einen Treffer bekommen", "16 von 16", "16 von 16", "5 von 16"],
      ["Suchzeit, Median / 95. Perzentil", "5 / 8 ms", "25 / 114 ms", "241 / 309 ms"],
    ],
    worse: "schlechter",
  },
  schema: {
    heading: "Datenmodell",
    alt: "Ein Bereich ist eine SQLite-Datei. Sie enthält einen Baum aus Entitäten, Regeln mit Fassungen und Quellen mit dem Zitat, aus dem jede Regel stammt.",
    body: [
      `Jeder Bereich (ein Team, ein Kundenbereich, ein Projekt) ist eine eigene SQLite-Datei, ohne Abfragen über Dateigrenzen hinweg. Eine Suche über mehrere Bereiche muss man ausdrücklich anfordern, und sie ist nur erlaubt, wenn die Berechtigung alle abdeckt.`,
      `Innerhalb eines Bereichs bilden Entitäten wie Kunden, Projekte, Themen und Personen einen Baum beliebiger Tiefe, und Verknüpfungen binden sie an Regeln und Quellen. Mehr dazu in der <a href="/de/docs/graph/">Dokumentation zum Wissensgraphen</a>.`,
    ],
  },
  security: {
    heading: "Sicherheit und Datenschutz",
    points: [
      `Text aus Mails und Transkripten gilt als nicht vertrauenswürdig. Er kann nur zum Vorschlag werden, und Zitate und Namen verlassen den Server nur in gekennzeichneten Blöcken.`,
      `Keine der 24 MCP-Funktionen kann etwas bestätigen. In den Modi A und B kann nur Code einen Vorschlag übernehmen, und die Pflichtausnahmen warten weiter auf einen Menschen.`,
      `Secrets kommen nur aus der Umgebung, und der Server startet nicht, wenn andere das Datenverzeichnis lesen können.`,
    ],
    abroadTitle: "Stufe c schickt Daten ins Ausland",
    abroad: `Stufe c schickt die Suchanfrage und die Regeltexte der Kandidaten an TypeSafe AI, und das Unternehmen verarbeitet sie in den USA. Sie ist standardmäßig aus. Ein Bereich kann sie nur nutzen, wenn er <code>reranker: true</code> setzt und <code>typesafe</code> in seiner Liste <code>providers_allowed</code> steht. Die Stufen a und b schicken nie Text nach außen.`,
    more: `Lies das <a href="/de/docs/security/threat-model/">Bedrohungsmodell</a> und den <a href="/de/docs/providers/">Datenfluss zum Anbieter</a>, bevor du Stufe c einschaltest. Sicherheitslücken meldest du vertraulich wie in <a href="${GH}/blob/main/SECURITY.md">SECURITY.md</a> beschrieben.`,
  },
  quickstart: {
    heading: "Schnellstart",
    intro: `Vor dem ersten Release gibt es kein veröffentlichtes Image, du baust es also aus dem Repository. Das läuft im Dev-Token-Modus, der nur für deinen eigenen Rechner gedacht ist. Gib den Port in diesem Modus nie auf einer öffentlichen Schnittstelle frei.`,
    steps: [
      { title: "Image bauen", code: "clone" },
      {
        title: "Starten",
        text: `Lege eine <code>groundnote.json</code> mit einem Bereich an und starte den Container im Dev-Token-Modus, nur auf <code>127.0.0.1</code> freigegeben.`,
      },
      {
        title: "Bereich anlegen und dir Zugriff geben",
        text: `Ohne diese Berechtigung antwortet jeder MCP-Aufruf mit <code>unauthorized</code>.`,
      },
      { title: "Claude Code verbinden", code: "connect" },
    ],
    after: `Die Schritte 2 und 3 brauchen eine Konfigurationsdatei und mehr als ein Dutzend Parameter, deshalb stehen sie an einer Stelle: im <a href="${GH}/blob/main/README.md#quickstart">vollständigen Schnellstart im README</a>, auf Englisch und fertig zum Kopieren.`,
  },
  status: {
    heading: "Stand",
    intro: "Groundnote steht am Anfang und ist noch nicht veröffentlicht. Die API kann sich noch ändern.",
    builtTitle: "Gebaut",
    built: [
      "Suchstufen a, b (lokale Embeddings) und c (JEV-Prüfer mit Monatsdeckel)",
      "Freigabeseite mit den Freigabemodi A, B und C für Regeln und Struktur",
      "Wissensgraph mit eigener Prüfseite",
      "Zubringer für Jamie und Microsoft Graph",
      "MCP-Server mit 24 Funktionen und 7 Prompts",
      "HTTP-API und Markdown-Export",
      `Die CLI <code>groundnote</code> als schlanker API-Client, mit <code>doctor</code>`,
      "Schwärzung mit Tombstone, dazu Sicherungen und Exporte, verschlüsselt je Bereich",
      `Datensicherung, Wiederherstellungsproben und <code>backup nightly</code> für einen Timer des Betriebssystems, dazu <code>backup verify</code> und <code>restore --to</code>`,
      "Versiegelte Einträge mit dem ständigen Schlüsselhalter, nur für Testinstanzen; Freigabe am Halter im Bau (Architektur §16.14)",
    ],
    plannedTitle: "Noch nicht gebaut",
    planned: [
      "API-Anbieter für Stufe b",
      "Sammelbericht und Modell-Klassifikator der Freigabemodi",
      "Überwachung von Litestream durch den Dienst",
      `Der interaktive Schlüsselhalter versiegelter Einträge, mit <code>lock</code>, <code>delete</code>, <code>intake</code>, <code>display</code> und <code>restore</code>`,
    ],
    after: `Was als Nächstes kommt, steht im <a href="/de/docs/architecture/#15-next-slices">Architekturdokument</a>, an echten Daten gemessene Vorschläge im <a href="/de/docs/roadmap/">Fahrplan</a>, Änderungen im <a href="${GH}/blob/main/CHANGELOG.md">Änderungsprotokoll</a>. Die Dokumentation ist auf Englisch.`,
  },
  cta: {
    heading: "Probier es auf deinem eigenen Rechner aus.",
    github: "Auf GitHub ansehen",
    docs: "Dokumentation lesen (auf Englisch)",
  },
  privacy: {
    title: "Datenschutz",
    description: "Was groundnote.dev mit deinem Besuch macht: keine Cookies, kein Tracking, Cloudflare als Auftragsverarbeiter.",
    controller: "Verantwortliche",
    intro: "Dieser Hinweis gilt für die Website groundnote.dev. Groundnote, die Software, läuft auf deinem eigenen Rechner und gehört nicht dazu.",
    sections: [
      {
        heading: "Was bei deinem Besuch passiert",
        paragraphs: [
          "Die Seite setzt keine Cookies und nutzt weder Tracking noch Statistikdienste. Sie führt in deinem Browser kein JavaScript aus und lädt nichts von fremden Servern: Seiten, Schriften und Bilder kommen alle von groundnote.dev.",
        ],
      },
      {
        heading: "Betrieb und Rechtsgrundlage",
        paragraphs: [
          "Die Seite läuft auf Cloudflare Workers. Cloudflare, Inc. ist unser Auftragsverarbeiter: Um eine Seite auszuliefern, muss das Unternehmen jede Anfrage verarbeiten, dazu gehören deine IP-Adresse, die aufgerufene Adresse und das, was dein Browser mitschickt.",
          "Rechtsgrundlage ist Art. 6 Abs. 1 lit. f DSGVO, unser berechtigtes Interesse am Betrieb und an der Sicherheit der Seite.",
        ],
      },
      {
        heading: "Übermittlung in die USA",
        paragraphs: [
          "Cloudflare, Inc. sitzt in den USA, und eine Anfrage beantwortet ein Rechenzentrum in deiner Nähe, das auch außerhalb der EU liegen kann. Daten können also in die USA gelangen. Grundlage dafür sind der Angemessenheitsbeschluss zum EU-US Data Privacy Framework und Standardvertragsklauseln.",
        ],
      },
      {
        heading: "Speicherdauer",
        paragraphs: [
          `Wir selbst speichern keine Zugriffsdaten. Cloudflare speichert Verbindungsdaten so lange, wie es für Betrieb und Sicherheit nötig ist; Einzelheiten stehen in der <a href="https://www.cloudflare.com/privacypolicy/">Datenschutzerklärung von Cloudflare</a>.`,
        ],
      },
      {
        heading: "Deine Rechte",
        paragraphs: [
          `Du hast das Recht auf Auskunft, Berichtigung, Löschung, Einschränkung der Verarbeitung und Widerspruch (Art. 15–18 und 21 DSGVO). Außerdem kannst du dich bei einer Aufsichtsbehörde beschweren (Art. 77 DSGVO); zuständig ist der Landesbeauftragte für den Datenschutz Niedersachsen. Kontakt zu uns findest du im <a href="/de/legal/">Impressum</a>.`,
        ],
      },
      {
        heading: "Links",
        paragraphs: ["Links zu GitHub führen von dieser Seite weg. Dort gelten die Datenschutzbestimmungen von GitHub."],
      },
    ],
  },
  legal: {
    title: "Impressum",
    description: "Anbieter, Registereintrag und Kontakt für groundnote.dev.",
    intro: "Angaben nach § 5 DDG:",
    representedBy: "Vertreten durch den Geschäftsführer",
    register: "Registergericht und Nummer",
    vatId: "USt-IdNr.",
    email: "E-Mail",
    contentResponsible: "Verantwortlicher nach § 18 Abs. 2 MStV",
  },
  notFound: {
    title: "Unter dieser Adresse gibt es keine Seite",
    body: "Vielleicht ist die Adresse vertippt, oder die Seite ist umgezogen. Von hier geht es weiter:",
    home: "Startseite",
    docs: "Dokumentation (auf Englisch)",
  },
};
