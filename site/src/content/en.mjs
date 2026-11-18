const GH = "https://github.com/groundnote/groundnote";

export default {
  lang: "en",
  locale: "en_US",
  home: "/",
  other: { label: "Deutsch", lang: "de", home: "/de/", privacy: "/de/privacy/", legal: "/de/legal/" },
  docsLabel: "Documentation",
  docsHint: "",
  docsHome: "/docs/",
  imageDir: "/img/",
  demo: { wide: "/img/demo-search.svg", narrow: "/img/demo-search-narrow.svg" },
  privacyPath: "/privacy/",
  legalPath: "/legal/",
  nav: { aria: "Main", skip: "Skip to content", homeAria: "Groundnote, start page" },
  docs: {
    menu: "Documentation pages",
    navAria: "Documentation",
    edit: "Edit on GitHub",
    notice: "",
    indexTitle: "Documentation",
    indexDescription: "Configuration, architecture, search, security and project documents for Groundnote.",
    indexIntro: `Everything here is rendered from the <code>docs/</code> folder of the repository. To try Groundnote first, follow the <a href="${GH}/blob/main/README.md#quickstart">quickstart in the README</a>.`,
    anchorLabel: "Link to this section",
    tableLabel: "Table",
    onThisPage: "On this page",
    crumbsAria: "Breadcrumb",
    pagerAria: "Previous and next page",
    previous: "Previous",
    next: "Next",
    search: "Search the docs",
    searchTitle: "Search the documentation",
    searchPlaceholder: "Search, for example restore backup",
    searchClose: "Close",
    searchHint: "Searches every page of the documentation. Press Esc to close.",
    searchEmpty: "Nothing matches “%s”. Try fewer or shorter words.",
    searchOne: "1 section found",
    searchMany: "%d sections found",
    searchMore: "%d sections found, showing the best %n",
    searchLoading: "Loading the search index …",
    searchFailed: "The search index did not load. The list of all pages is on the documentation start page.",
    copy: "Copy",
    copied: "Copied",
    copyFailed: "Not copied, select the text",
  },
  footer: {
    license: `<a href="${GH}/blob/main/LICENSE">Licence: Apache-2.0</a>`,
    maintainer: `Maintainer: <a href="https://github.com/rubensyv">rubensyv</a>`,
    operator: "Groundnote is an open-source project; the site is operated by Sylvester UG (haftungsbeschränkt).",
    privacy: "Privacy",
    legal: "Legal notice",
  },
  meta: {
    image: "/social-preview.png",
    title: "Groundnote: the rules from your meetings and mail, with quote and source",
    description:
      "A self-hosted MCP server that keeps the rules from your meetings and mail with quote, source and date, so your assistant can find them again.",
    imageAlt: "The Groundnote logo: a note planted in a line of ground.",
  },
  hero: {
    title: "The rule from March, found in November.",
    lead: "Groundnote is a self-hosted MCP server. It keeps the rules from your meetings and mail with quote, source and date, so your assistant can find them again.",
    github: "View on GitHub",
    docs: "Read the documentation",
    demoAlt:
      "A terminal sends a customer's question about a frame in RAL 9005 to a local Groundnote. The answer is a rule from a March meeting, with the quote, the speaker and the minute in the recording.",
    demoNote: `A real search against a local instance with invented data, formatted by <a href="${GH}/blob/main/examples/demo/hit.jq"><code>examples/demo/hit.jq</code></a>.`,
  },
  why: {
    heading: "Why",
    marchLabel: "March, workshop meeting. Mara says:",
    marchQuote: "“matte black frames need two extra days in the oven.”",
    novemberLabel: "November, a customer writes:",
    novemberQuote: "“Could you paint my frame in RAL 9005 by Friday?”",
    body: [
      `Nobody remembers the meeting, let alone that RAL 9005 is the paint the workshop calls matte black.`,
      `Groundnote keeps that sentence as a rule, together with the meeting it came from and the minute it was said. A person confirms it once. When the mail comes in, the assistant asks Groundnote and gets the rule back with its quote and date. Once nobody has confirmed or reviewed a rule for 180 days (configurable), the answer asks whether it is still valid.`,
      `Groundnote decides nothing and answers nobody on your behalf. It tells you what was said, by whom and when.`,
    ],
  },
  how: {
    heading: "How it works",
    flowAlt:
      "Four steps: capture a meeting or mail, an assistant proposes a rule with a quote, code adopts it by the scope's mode or a person approves it on a separate page, search answers with the rule and its source.",
    steps: [
      {
        title: "Capture",
        text: `A meeting transcript or a mail is posted to <code>POST /v1/sources</code> and stored as it arrived. The feeders for Jamie and Microsoft Graph do this on their own; for anything else your own script calls the API.`,
      },
      {
        title: "Propose",
        text: `An assistant reads it and calls <code>propose_rule</code> with a statement and a quote. The quote has to be in the stored source, otherwise the proposal is refused. A manual proposal, typed in without a stored source, has nothing to check against, and the approval page marks it as unchecked.`,
      },
      {
        title: "Approve",
        text: `Each scope sets a mode. In C, the default without an <code>approval</code> block, every proposal waits for a person. In A and B deterministic code adopts what it may, never a model. Payment data, contradictions, injection signals and the other <a href="/docs/approval-modes/">mandatory exceptions</a> wait for a person in every mode.`,
      },
      {
        title: "Answer",
        text: `<code>search_rules</code> returns the rule with its quote and source, earlier and later versions, contradicting and related rules, and where it sits in your structure.`,
      },
    ],
    after: "Rules are never edited in place. A change is a new version, and the old one points to its successor.",
  },
  search: {
    heading: "Search in three stages",
    alt: "Stage a (lexical, local) and stage b (a local embedding model, off by default) are fused; stage c, a reranker in the USA, is off by default. Every answer says which stages ran.",
    stages: [
      {
        name: "a",
        text: `Runs on your machine and is always on. It handles spelling, word forms, German compound words, typos and your synonym list, which is how “RAL 9005” finds “matte black”.`,
      },
      {
        name: "b",
        text: `Embeds rules and queries with a local ONNX model, fetched once with <code>groundnote model fetch</code>, and fuses its ranks with stage a. Nothing leaves your machine. Off by default.`,
      },
      {
        name: "c",
        text: `Sends the best candidates to <span class="abroad">TypeSafe AI's JEV reranker in the USA</span>, which re-orders them within a monthly cap. Off by default.`,
      },
    ],
    after: `Every response lists each stage as <code>ran</code>, <code>off</code>, <code>failed</code>, <code>budget</code> or <code>not-allowed</code>, so you can tell when a stage did not run.`,
  },
  measured: {
    heading: "What the measurements say",
    lexicalBasis: `Stage a against plain full-text search, on a held-out synthetic set: 300 invented rules and 137 queries that were written after tuning and never used for it. Source: <a href="${GH}/blob/main/eval/lexical/results/latest.md">lexical report</a>.`,
    lexicalWorse: `The last two rows got worse, which is the price of the extra variants. <a href="/docs/search/lexical/">The search documentation</a> shows every set and what each step adds.`,
    lexicalHead: ["", "Plain full-text", "Stage a, defaults"],
    lexicalCaption: "Stage a on the held-out set of 300 invented rules and 137 queries",
    lexicalRows: [
      ["Relevant rules in the top ten (recall@10)", "67 %", "75 %"],
      ["Rank of the first relevant hit (MRR, 1.0 = always first)", "0.66", "0.80"],
      ["Outdated version ranked above the current rule", "86 %", "7 %"],
      ["Questions without an answer that still get a confident hit", "17 %", "25 %", "worse"],
      ["Search time, 95th percentile", "1.2 ms", "1.7 ms", "worse"],
    ],
    semanticBasis: `Stages b and c on a synthetic set of 300 rules and 180 queries, with <code>bge-m3</code>, through the real search. Source: <a href="${GH}/blob/main/eval/semantic/results/latest.md">semantic report</a>.`,
    semanticNotes: [
      `On this set stage b helps most with paraphrases (recall@5 30 % to 54 %) and with questions asked in the other language, German or English (48 % to 85 %). Only stage c filters questions without an answer.`,
      `Not everything improves. Each stage adds search time, and stage c pushes some categories down: recall@5 falls from 86 % to 80 % for queries with codes and from 95 % to 91 % for direct ones. With the model loaded the measuring process used 6.6 GB of memory. The JEV calls of the whole run cost 0.06 USD.`,
    ],
    semanticHead: ["", "a", "a + b", "a + b + c"],
    semanticCaption: "Search stages on the synthetic set of 300 rules and 180 queries",
    semanticRows: [
      ["Relevant rules in the top five (recall@5)", "73 %", "84 %", "90 %"],
      ["Rank of the first relevant hit (MRR)", "0.83", "0.89", "0.98"],
      ["Questions without an answer that still get a hit", "16 of 16", "16 of 16", "5 of 16"],
      ["Search time, median / 95th percentile", "5 / 8 ms", "25 / 114 ms", "241 / 309 ms"],
    ],
    worse: "worse",
  },
  schema: {
    heading: "Data model",
    alt: "A scope is one SQLite file. It holds an entity tree, rules with versions, and sources with the quote each rule came from.",
    body: [
      `Each scope (a team, a customer area, a project) is its own SQLite file, with no joins across files. Searching several scopes has to be asked for and is only allowed when the grant covers all of them.`,
      `Inside a scope, entities such as customers, projects, topics and people form one tree of any depth, and links tie them to rules and sources. More in the <a href="/docs/graph/">knowledge graph documentation</a>.`,
    ],
  },
  security: {
    heading: "Security and privacy",
    points: [
      `Text from mails and transcripts is treated as untrusted. It can only become a proposal, and quotes and names leave the server inside marked blocks.`,
      `None of the 24 MCP tools can confirm anything. In modes A and B only code can adopt a proposal, and the mandatory exceptions still wait for a person.`,
      `Secrets come only from the environment, and the server refuses to start when the data directory is readable by others.`,
    ],
    abroadTitle: "Stage c sends data abroad",
    abroad: `Stage c sends the search query and the candidate rule texts to TypeSafe AI, which processes them in the USA. It is off by default, and a scope can only use it when it sets <code>reranker: true</code> and its <code>providers_allowed</code> list names <code>typesafe</code>. Stages a and b never send text anywhere.`,
    more: `Read the <a href="/docs/security/threat-model/">threat model</a> and the <a href="/docs/providers/">data flow to the provider</a> before you switch stage c on. Report vulnerabilities privately as described in <a href="${GH}/blob/main/SECURITY.md">SECURITY.md</a>.`,
  },
  quickstart: {
    heading: "Quickstart",
    intro: `There is no published image before the first release, so you build it from the repository. This runs in dev-token mode, which is meant for your own machine only. Never publish the port on a public interface in this mode.`,
    steps: [
      { title: "Build the image", code: "clone" },
      {
        title: "Start it",
        text: `Write a <code>groundnote.json</code> with one scope and start the container in dev-token mode, published on <code>127.0.0.1</code> only.`,
      },
      {
        title: "Create the scope and grant yourself access",
        text: `Without the grant every MCP call answers <code>unauthorized</code>.`,
      },
      { title: "Connect Claude Code", code: "connect" },
    ],
    after: `Steps 2 and 3 take a config file and more than a dozen flags, so they stay in one place: the <a href="${GH}/blob/main/README.md#quickstart">full quickstart in the README</a>, ready to copy.`,
  },
  status: {
    heading: "Status",
    intro: "Groundnote is early and unreleased, and the API may still change.",
    builtTitle: "Built",
    built: [
      "Search stages a, b (local embeddings) and c (JEV reranker with a monthly cap)",
      "Approval page with approval modes A, B and C for rules and structure",
      "Knowledge graph with its review page",
      "Feeders for Jamie and Microsoft Graph",
      "MCP server with 24 tools and 7 prompts",
      "HTTP API and Markdown export",
      `The <code>groundnote</code> CLI as a thin API client, with <code>doctor</code>`,
      "Redaction with a tombstone, and backups and exports encrypted to a key per scope",
      `Backup runs, restore probes and <code>backup nightly</code> for an OS timer, plus <code>backup verify</code> and <code>restore --to</code>`,
      "Sealed entries with the always-on key holder, for test instances only; release on the holder in progress (architecture §16.14)",
    ],
    plannedTitle: "Not built yet",
    planned: [
      "API providers for stage b",
      "A digest and a model classifier for the approval modes",
      "Litestream supervision by the service",
      `The interactive key holder of sealed entries, with <code>lock</code>, <code>delete</code>, intake, <code>display</code> and <code>restore</code>`,
    ],
    after: `What comes next is in the <a href="/docs/architecture/#15-next-slices">architecture document</a>, proposals measured on real data are in the <a href="/docs/roadmap/">roadmap</a>, and changes in the <a href="${GH}/blob/main/CHANGELOG.md">changelog</a>.`,
  },
  cta: {
    heading: "Try it on your own machine.",
    github: "View on GitHub",
    docs: "Read the documentation",
  },
  privacy: {
    title: "Privacy",
    description: "What groundnote.dev does with your visit: no cookies, no tracking, and Cloudflare as processor.",
    controller: "Controller",
    intro: "This notice covers the website groundnote.dev. Groundnote, the software, runs on your own machine and is not part of it.",
    sections: [
      {
        heading: "What happens when you visit",
        paragraphs: [
          "The site sets no cookies and has no tracking or analytics. It runs no JavaScript in your browser and loads nothing from other servers: pages, fonts and images all come from groundnote.dev.",
        ],
      },
      {
        heading: "Hosting and legal basis",
        paragraphs: [
          "The site runs on Cloudflare Workers. Cloudflare, Inc. acts as our processor: to deliver a page it has to handle each request, which includes your IP address, the address requested and what your browser sends along.",
          "The legal basis is Art. 6(1)(f) GDPR, our legitimate interest in running the site and keeping it secure.",
        ],
      },
      {
        heading: "Transfer to the USA",
        paragraphs: [
          "Cloudflare, Inc. is based in the USA, and a request is answered by a data centre near you, which can lie outside the EU. Data can therefore reach the USA. The transfer rests on the adequacy decision for the EU-US Data Privacy Framework and on standard contractual clauses.",
        ],
      },
      {
        heading: "Storage",
        paragraphs: [
          `We store no access data ourselves. Cloudflare keeps connection data for as long as operation and security require; details are in <a href="https://www.cloudflare.com/privacypolicy/">Cloudflare's privacy policy</a>.`,
        ],
      },
      {
        heading: "Your rights",
        paragraphs: [
          `You have the right of access, rectification, erasure, restriction and objection (Art. 15–18 and 21 GDPR). You can complain to a supervisory authority (Art. 77 GDPR); the one responsible for us is the State Commissioner for Data Protection of Lower Saxony (Der Landesbeauftragte für den Datenschutz Niedersachsen). To reach us, use the details in the <a href="/legal/">legal notice</a>.`,
        ],
      },
      {
        heading: "Links",
        paragraphs: ["Links to GitHub leave this site. GitHub's own privacy terms apply there."],
      },
    ],
  },
  legal: {
    title: "Legal notice",
    description: "Provider, register entry and contact for groundnote.dev.",
    intro: "This site is operated by:",
    representedBy: "Represented by the managing director",
    register: "Register court and number",
    vatId: "VAT ID",
    email: "Email",
    contentResponsible: "Responsible for the content under § 18 (2) MStV",
  },
  notFound: {
    title: "No page at this address",
    body: "The address may be mistyped, or the page has moved. Start from one of these:",
    home: "Start page",
    docs: "Documentation",
  },
};
