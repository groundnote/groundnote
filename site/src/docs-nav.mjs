// Every file under docs/ has to appear here or in EXCLUDED; build.mjs stops otherwise.
// A slug is the path without .md; a README takes the slug of its folder.
// summary is also the page description. The German fields label the /de/docs shell; the documents
// themselves stay in English.
export const DOCS_NAV = [
  {
    group: "Guides",
    groupDe: "Anleitungen",
    items: [
      {
        file: "guide/README.md",
        label: "Operator guides",
        labelDe: "Anleitungen für Betreiber",
        summary: "Every task of running an instance and the guide for it, with commands, expected output, a check and a way back.",
        summaryDe: "Jede Aufgabe im Betrieb einer Instanz und die Anleitung dazu, mit Befehlen, erwarteter Ausgabe, Prüfschritt und Rückweg.",
      },
      {
        file: "guide/configuration-reference.md",
        label: "Configuration reference",
        labelDe: "Konfigurationsreferenz",
        summary: "Every key of groundnote.json with type, default and limits, generated from the schema.",
        summaryDe: "Jeder Schlüssel von groundnote.json mit Typ, Standardwert und Grenzen, aus dem Schema erzeugt.",
      },
    ],
  },
  {
    group: "Run it",
    groupDe: "Betrieb",
    items: [
      {
        file: "configuration.md",
        label: "Configuration",
        labelDe: "Konfiguration",
        summary: "The groundnote.json file, environment variables, Cloudflare Access and backup settings.",
        summaryDe: "Die Datei groundnote.json, Umgebungsvariablen, Cloudflare Access und Einstellungen zur Datensicherung.",
      },
      {
        file: "cli.md",
        label: "CLI",
        labelDe: "CLI",
        summary: "Every command of the groundnote CLI, doctor and the nightly backup run.",
        summaryDe: "Alle Befehle der CLI groundnote, doctor und die nächtliche Datensicherung.",
      },
      {
        file: "backup.md",
        label: "Backup",
        labelDe: "Datensicherung",
        summary: "The ways to back up a Groundnote instance, and how to restore and verify it.",
        summaryDe: "Die Wege, eine Groundnote-Instanz zu sichern, und wie du sie wiederherstellst und prüfst.",
      },
      {
        file: "m365.md",
        label: "Microsoft 365",
        labelDe: "Microsoft 365",
        summary: "Three ways to bring Outlook mail and Teams chats in, and what their failures mean.",
        summaryDe: "Drei Wege, Outlook-Mails und Teams-Chats einzubinden, und was ihre Fehler bedeuten.",
      },
      {
        file: "providers.md",
        label: "Providers",
        labelDe: "Anbieter",
        summary: "Which text goes to which provider, and the terms to read before you switch one on.",
        summaryDe: "Welcher Text an welchen Anbieter geht und welche Bedingungen du vor dem Einschalten lesen solltest.",
      },
    ],
  },
  {
    group: "How it works",
    groupDe: "Wie es arbeitet",
    items: [
      {
        file: "architecture.md",
        label: "Architecture",
        labelDe: "Architektur",
        summary: "The binding contract for the data model, the API and authentication.",
        summaryDe: "Der verbindliche Vertrag für Datenmodell, API und Anmeldung.",
      },
      {
        file: "approval-modes.md",
        label: "Approval modes",
        labelDe: "Freigabemodi",
        summary: "Modes A, B and C, how proposals are classified, the mandatory exceptions and retract.",
        summaryDe: "Die Modi A, B und C, wie Vorschläge eingestuft werden, die Pflichtausnahmen und das Zurücknehmen.",
      },
      {
        file: "graph.md",
        label: "Knowledge graph",
        labelDe: "Wissensgraph",
        summary: "Entities and links: the tree that gives rules and sources their place in a scope.",
        summaryDe: "Entitäten und Verknüpfungen: der Baum, der Regeln und Quellen ihren Platz in einem Bereich gibt.",
      },
      {
        file: "search/lexical.md",
        label: "Lexical search",
        labelDe: "Lexikalische Suche",
        summary: "How stage a searches, and what each step adds in the measurements.",
        summaryDe: "Wie Stufe a sucht und was jeder Schritt in den Messungen bringt.",
      },
      {
        file: "search/stages-b-c.md",
        label: "Search stages b and c",
        labelDe: "Suchstufen b und c",
        summary: "Local embeddings and the JEV reranker: settings, limits and how they fit into the search.",
        summaryDe: "Lokale Embeddings und der JEV-Prüfer: Einstellungen, Grenzen und ihr Platz in der Suche.",
      },
      {
        file: "feeders.md",
        label: "Feeders",
        labelDe: "Zubringer",
        summary: "Jamie and Microsoft Graph: how sources arrive, are routed to a scope and refreshed.",
        summaryDe: "Jamie und Microsoft Graph: wie Quellen ankommen, einem Bereich zugeordnet und aktualisiert werden.",
      },
      {
        file: "structure-adoption.md",
        label: "Structure adoption",
        labelDe: "Strukturübernahme",
        summary: "How modes A and B adopt entities and links, and when a move waits for a person.",
        summaryDe: "Wie die Modi A und B Entitäten und Verknüpfungen übernehmen und wann ein Umzug auf einen Menschen wartet.",
      },
      {
        file: "memory.md",
        label: "Memory",
        labelDe: "Gedächtnis",
        summary: "How rules, notes and commitments are extracted from sources and reach the approval page.",
        summaryDe: "Wie Regeln, Notizen und Zusagen aus Quellen gewonnen werden und auf die Freigabeseite kommen.",
      },
      {
        file: "redaction.md",
        label: "Redaction",
        labelDe: "Schwärzung",
        summary: "Redaction, erasure and encrypted backups: the contract of what goes and what stays.",
        summaryDe: "Schwärzung, Löschung und verschlüsselte Datensicherung: der Vertrag, was geht und was bleibt.",
      },
    ],
  },
  {
    group: "For agents",
    groupDe: "Für Agenten",
    items: [
      {
        file: "agents.md",
        label: "Guide for agents",
        labelDe: "Leitfaden für Agenten",
        summary: "How an AI agent uses the MCP tools and prompts, with complete example dialogues.",
        summaryDe: "Wie ein KI-Agent die MCP-Funktionen und Prompts nutzt, mit vollständigen Beispieldialogen.",
      },
    ],
  },
  {
    group: "Security",
    groupDe: "Sicherheit",
    items: [
      {
        file: "security/threat-model.md",
        label: "Threat model",
        labelDe: "Bedrohungsmodell",
        summary: "What Groundnote defends against, and how.",
        summaryDe: "Wovor sich Groundnote schützt und wie.",
      },
      {
        file: "security/data-at-rest.md",
        label: "Data at rest",
        labelDe: "Gespeicherte Daten",
        summary: "How stored data and backups are protected. A design record; the built erasure is in Redaction.",
        summaryDe: "Wie gespeicherte Daten und Sicherungen geschützt sind. Ein Entwurf; das gebaute Löschen steht unter Schwärzung.",
      },
    ],
  },
  {
    group: "Project",
    groupDe: "Projekt",
    items: [
      {
        file: "roadmap.md",
        label: "Roadmap",
        labelDe: "Fahrplan",
        summary: "Proposals measured on real data, and what comes next.",
        summaryDe: "An echten Daten gemessene Vorschläge und was als Nächstes kommt.",
      },
      {
        file: "practice-findings.md",
        label: "Practice findings",
        labelDe: "Befunde aus der Praxis",
        summary: "What a practice test with real meetings, mails and chats showed.",
        summaryDe: "Was ein Praxistest mit echten Besprechungen, Mails und Chats gezeigt hat.",
      },
      {
        file: "releasing.md",
        label: "Releasing",
        labelDe: "Release",
        summary: "How a version gets from main to the image and the release page.",
        summaryDe: "Wie eine Version von main zum Image und auf die Release-Seite kommt.",
      },
      {
        file: "abweichungen.md",
        label: "Deviations",
        labelDe: "Abweichungen",
        summary: "Where Groundnote departs from the original German contract, and why.",
        summaryDe: "Wo Groundnote vom ursprünglichen deutschen Vertrag abweicht und warum.",
      },
      {
        file: "glossary.md",
        label: "Glossary",
        labelDe: "Glossar",
        summary: "The German contract terms and their English names in the code.",
        summaryDe: "Die deutschen Vertragsbegriffe und ihre englischen Namen im Code.",
      },
      {
        file: "brand/README.md",
        label: "Brand",
        labelDe: "Marke",
        summary: "The mark, the colours and the type, and how to use them.",
        summaryDe: "Das Zeichen, die Farben und die Schrift und wie du sie verwendest.",
      },
    ],
  },
];

// Package reports, proposals and repository administration are for contributors; they stay on GitHub.
export const EXCLUDED = [
  "brand/research.md",
  "brand/repo-settings.md",
  "github-setup.md",
  "memory/README.md",
  "memory/entity-merge.md",
  "memory/extraction.md",
  "memory/identity.md",
  "memory/integration.md",
  "memory/kinds.md",
  "memory/output.md",
  "memory/quality.md",
  "memory/sources.md",
  "memory/view.md",
  "proposals/notion-retrieval.md",
  "proposals/p3-approval-load.md",
  "proposals/q17-one-off.md",
];
