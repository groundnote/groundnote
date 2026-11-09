import { createSlugger, docUrl, escapeHtml } from "./markdown.mjs";

const ORIGIN = "https://groundnote.dev";
const GH = "https://github.com/groundnote/groundnote";

function themed(light, dark, attrs) {
  return `<picture><source media="(prefers-color-scheme: dark)" srcset="${dark}"><img src="${light}" ${attrs}></picture>`;
}

function wordmark(t) {
  const alt = `alt="Groundnote" width="306" height="64"`;
  return `<a class="logo" href="${t.home}" aria-label="${t.nav.homeAria}">${themed("/img/wordmark-light.svg", "/img/wordmark-dark.svg", alt)}</a>`;
}

function head({ title, description, path, canonical, lang, alternates, noindex, ogLocale, image, imageAlt }) {
  const url = `${ORIGIN}${canonical ?? path}`;
  const links = alternates
    ? `<link rel="alternate" hreflang="en" href="${ORIGIN}${alternates.en}">
<link rel="alternate" hreflang="de" href="${ORIGIN}${alternates.de}">
<link rel="alternate" hreflang="x-default" href="${ORIGIN}${alternates.en}">
`
    : "";
  return `<!doctype html>
<html lang="${lang}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<meta name="description" content="${escapeHtml(description)}">
${noindex ? `<meta name="robots" content="noindex">\n` : ""}<link rel="canonical" href="${url}">
${links}<meta name="color-scheme" content="light dark">
<meta name="theme-color" media="(prefers-color-scheme: light)" content="#F7F4EC">
<meta name="theme-color" media="(prefers-color-scheme: dark)" content="#0E1411">
<link rel="icon" href="/favicon.ico" sizes="32x32">
<link rel="icon" href="/favicon.svg" type="image/svg+xml">
<link rel="apple-touch-icon" href="/apple-touch-icon.png">
<link rel="manifest" href="/site.webmanifest">
<meta property="og:type" content="website">
<meta property="og:site_name" content="Groundnote">
<meta property="og:title" content="${escapeHtml(title)}">
<meta property="og:description" content="${escapeHtml(description)}">
<meta property="og:url" content="${url}">
<meta property="og:locale" content="${ogLocale}">
<meta property="og:image" content="${ORIGIN}${image}">
<meta property="og:image:width" content="1280">
<meta property="og:image:height" content="640">
<meta property="og:image:alt" content="${escapeHtml(imageAlt)}">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:title" content="${escapeHtml(title)}">
<meta name="twitter:description" content="${escapeHtml(description)}">
<meta name="twitter:image" content="${ORIGIN}${image}">
<meta name="twitter:image:alt" content="${escapeHtml(imageAlt)}">
<link rel="preload" href="/fonts/space-grotesk-latin-wght-normal.woff2" as="font" type="font/woff2" crossorigin>
<link rel="preload" href="/fonts/literata-latin-wght-normal.woff2" as="font" type="font/woff2" crossorigin>
<link rel="stylesheet" href="/site.css">
</head>
`;
}

function topbar(t, switchTo) {
  return `<a class="skip" href="#main">${t.nav.skip}</a>
<header class="topbar">
<div class="wrap topbar-row">
${wordmark(t)}
<nav aria-label="${t.nav.aria}">
<a href="${t.docsHome}">${t.docsLabel}</a>
<a href="${GH}">GitHub</a>
<a href="${switchTo}" lang="${t.other.lang}" hreflang="${t.other.lang}">${t.other.label}</a>
</nav>
</div>
</header>
`;
}

function footer(t, switchTo) {
  return `<p class="operator">${t.footer.operator}</p>
<ul class="footer-links">
<li><a href="${t.legalPath}">${t.footer.legal}</a></li>
<li><a href="${t.privacyPath}">${t.footer.privacy}</a></li>
<li>${t.footer.license}</li>
<li>${t.footer.maintainer}</li>
<li><a href="${switchTo}" lang="${t.other.lang}" hreflang="${t.other.lang}">${t.other.label}</a></li>
</ul>`;
}

function band(t, switchTo, cta = "") {
  return `<footer class="band">
<div class="wrap">
${cta}${footer(t, switchTo)}
</div>
</footer>
`;
}

function ground(heading, id) {
  return `<div class="ground"><div class="wrap"><h2 id="${id}">${heading}</h2></div></div>`;
}

function figure(t, name, alt, width, height) {
  const attrs = `alt="${escapeHtml(alt)}" width="${width}" height="${height}" loading="lazy"`;
  return `<figure>${themed(`${t.imageDir}${name}-light.svg`, `${t.imageDir}${name}-dark.svg`, attrs)}</figure>`;
}

function table(caption, headRow, rows, m) {
  const head = headRow
    .map((cell, i) => (i === 0 ? "<td></td>" : `<th scope="col">${cell}</th>`))
    .join("");
  const body = rows
    .map(([label, ...cells]) => {
      const worse = cells.at(-1) === "worse";
      const values = worse ? cells.slice(0, -1) : cells;
      const flag = worse ? ` <span class="flag">${m.worse}</span>` : "";
      const tds = values.map((v) => `<td>${v}</td>`).join("");
      return `<tr><th scope="row">${label}${flag}</th>${tds}</tr>`;
    })
    .join("\n");
  return `<div class="scroll" tabindex="0" role="region" aria-label="${escapeHtml(caption)}">
<table class="numbers cols-${headRow.length - 1}"><caption>${caption}</caption>
<thead><tr>${head}</tr></thead>
<tbody>
${body}
</tbody></table>
</div>`;
}

function paragraphs(list) {
  return list.map((p) => `<p>${p}</p>`).join("\n");
}

const CODE = {
  clone: `git clone https://github.com/groundnote/groundnote.git && cd groundnote
docker build -t groundnote .`,
  connect: `claude mcp add --transport http groundnote http://127.0.0.1:8794/mcp \\
  --header "Authorization: Bearer $GN_MCP_TOKEN"`,
};

export const README_COMMANDS = Object.values(CODE);

export function homePage(t, narrowDemo) {
  const m = t.measured;
  const steps = t.how.steps
    .map((s) => `<li><h3>${s.title}</h3><p>${s.text}</p></li>`)
    .join("\n");
  const stages = t.search.stages
    .map((s) => `<div><dt>${s.name}</dt><dd>${s.text}</dd></div>`)
    .join("\n");
  const quick = t.quickstart.steps
    .map((s) => {
      const detail = s.code
        ? `<pre tabindex="0"><code>${escapeHtml(CODE[s.code])}</code></pre>`
        : `<p>${s.text}</p>`;
      return `<li><h3>${s.title}</h3>${detail}</li>`;
    })
    .join("\n");
  const cta = `<div class="cta">
<h2>${t.cta.heading}</h2>
<p class="actions">
<a class="button on-band" href="${GH}">${t.cta.github}</a>
<a class="quiet" href="${t.docsHome}">${t.cta.docs}</a>
</p>
</div>
`;
  return `${head({
    title: t.meta.title,
    description: t.meta.description,
    path: t.home,
    lang: t.lang,
    ogLocale: t.locale,
    image: t.meta.image,
    imageAlt: t.meta.imageAlt,
    alternates: { en: "/", de: "/de/" },
  })}<body>
${topbar(t, t.other.home)}
<main id="main">
<section class="hero">
<div class="wrap hero-grid">
<div class="hero-text">
<h1>${t.hero.title}</h1>
<p class="lead">${t.hero.lead}</p>
<p class="actions">
<a class="button" href="${GH}">${t.hero.github}</a>
<a class="quiet" href="${t.docsHome}">${t.hero.docs}${t.docsHint}</a>
</p>
</div>
<div class="planted"><picture><source media="(max-width: 39.99rem)" srcset="${t.demo.narrow}" width="${narrowDemo.width}" height="${narrowDemo.height}"><img src="${t.demo.wide}" alt="${escapeHtml(t.hero.demoAlt)}" width="668" height="402" aria-describedby="demo-note"></picture></div>
</div>
</section>
<div class="wrap hero-grid hero-note"><p id="demo-note">${t.hero.demoNote}</p></div>

<section>
${ground(t.why.heading, "why")}
<div class="wrap section-body split split-even">
<div class="said">
<blockquote class="source">
<p class="said-label">${t.why.marchLabel}</p>
<p class="said-quote">${t.why.marchQuote}</p>
</blockquote>
<blockquote>
<p class="said-label">${t.why.novemberLabel}</p>
<p class="said-quote">${t.why.novemberQuote}</p>
</blockquote>
</div>
<div>
${paragraphs(t.why.body)}
</div>
</div>
</section>

<section>
${ground(t.how.heading, "how")}
<div class="wrap section-body split">
<div>
<ol class="steps">
${steps}
</ol>
<p>${t.how.after}</p>
</div>
${figure(t, "flow", t.how.flowAlt, 640, 440)}
</div>
<div class="wrap section-body split">
<div>
<h3 id="search">${t.search.heading}</h3>
<dl class="stages">
${stages}
</dl>
<p>${t.search.after}</p>
</div>
${figure(t, "search", t.search.alt, 640, 680)}
</div>
<div class="wrap section-body">
<h3 id="measured">${m.heading}</h3>
<div class="split split-even">
<div>
<p>${m.lexicalBasis}</p>
<p>${m.lexicalWorse}</p>
</div>
${table(m.lexicalCaption, m.lexicalHead, m.lexicalRows, m)}
</div>
<div class="split split-even">
<div>
<p>${m.semanticBasis}</p>
${paragraphs(m.semanticNotes)}
</div>
${table(m.semanticCaption, m.semanticHead, m.semanticRows, m)}
</div>
</div>
<div class="wrap section-body split">
<div>
<h3 id="data-model">${t.schema.heading}</h3>
${paragraphs(t.schema.body)}
</div>
${figure(t, "schema", t.schema.alt, 640, 600)}
</div>
</section>

<section>
${ground(t.security.heading, "security")}
<div class="wrap section-body split split-even">
<div>
<ul class="plain">
${t.security.points.map((p) => `<li>${p}</li>`).join("\n")}
</ul>
<p>${t.security.more}</p>
</div>
<aside class="abroad-note">
<h3>${t.security.abroadTitle}</h3>
<p>${t.security.abroad}</p>
</aside>
</div>
</section>

<section>
${ground(t.quickstart.heading, "quickstart")}
<div class="wrap section-body">
<p class="measure">${t.quickstart.intro}</p>
<ol class="steps quick">
${quick}
</ol>
<p class="measure">${t.quickstart.after}</p>
</div>
</section>

<section>
${ground(t.status.heading, "status")}
<div class="wrap section-body">
<p class="measure">${t.status.intro}</p>
<div class="status">
<div class="status-built">
<h3>${t.status.builtTitle}</h3>
<ul class="plain">
${t.status.built.map((p) => `<li>${p}</li>`).join("\n")}
</ul>
</div>
<div class="status-planned">
<h3>${t.status.plannedTitle}</h3>
<ul class="plain">
${t.status.planned.map((p) => `<li>${p}</li>`).join("\n")}
</ul>
</div>
</div>
<p class="measure">${t.status.after}</p>
</div>
</section>
</main>
${band(t, t.other.home, cta)}</body>
</html>
`;
}

function simplePage(t, { title, description, path, alternates, switchTo, body, noindex }) {
  return `${head({
    title: `${title} | Groundnote`,
    description,
    path,
    lang: t.lang,
    ogLocale: t.locale,
    image: t.meta.image,
    imageAlt: t.meta.imageAlt,
    alternates,
    noindex,
  })}<body>
${topbar(t, switchTo)}
<main id="main" class="wrap page">
<h1>${title}</h1>
${body}
</main>
${band(t, switchTo)}</body>
</html>
`;
}

function postalAddress(l) {
  const e = escapeHtml;
  return `${e(l.company)}<br>${e(l.street)}<br>${e(l.postal_code)} ${e(l.city)}`;
}

function mail(l) {
  return `<a href="mailto:${escapeHtml(l.email)}">${escapeHtml(l.email)}</a>`;
}

export function privacyPage(t, legal) {
  return simplePage(t, {
    title: t.privacy.title,
    description: t.privacy.description,
    path: t.privacyPath,
    alternates: { en: "/privacy/", de: "/de/privacy/" },
    switchTo: t.other.privacy,
    body: `<p>${t.privacy.intro}</p>
<h2>${t.privacy.controller}</h2>
<address>${postalAddress(legal)}<br>${mail(legal)}</address>
${t.privacy.sections.map((s) => `<h2>${s.heading}</h2>\n${paragraphs(s.paragraphs)}`).join("\n")}`,
  });
}

export function legalPage(t, legal) {
  const e = escapeHtml;
  const l = t.legal;
  const entry = (label, value) => `<dt>${label}</dt><dd>${value}</dd>`;
  return simplePage(t, {
    title: l.title,
    description: l.description,
    path: t.legalPath,
    alternates: { en: "/legal/", de: "/de/legal/" },
    switchTo: t.other.legal,
    body: `<p>${l.intro}</p>
<address>${postalAddress(legal)}</address>
<dl class="legal">
${entry(l.representedBy, e(legal.managing_director))}
${entry(l.register, `${e(legal.register_court)}, ${e(legal.register_number)}`)}
${entry(l.vatId, e(legal.vat_id))}
${entry(l.email, mail(legal))}
${entry(l.contentResponsible, `${e(legal.content_responsible)}<br>${e(legal.street)}<br>${e(legal.postal_code)} ${e(legal.city)}`)}
</dl>`,
  });
}

export function notFoundPage(t) {
  const path = t.lang === "en" ? "/404.html" : "/de/404.html";
  return simplePage(t, {
    title: t.notFound.title,
    description: t.notFound.title,
    path,
    switchTo: t.other.home,
    noindex: true,
    body: `<p>${t.notFound.body}</p>
<ul class="plain">
<li><a href="${t.home}">${t.notFound.home}</a></li>
<li><a href="${t.docsHome}">${t.notFound.docs}</a></li>
</ul>`,
  });
}

function docsNavList(nav, currentUrl) {
  return nav
    .map(({ group, items }) => {
      const links = items
        .map(({ url, label }) => {
          const current = url === currentUrl ? ' aria-current="page"' : "";
          return `<li><a href="${url}"${current}>${escapeHtml(label)}</a></li>`;
        })
        .join("\n");
      return `<h2>${escapeHtml(group)}</h2>\n<ul>\n${links}\n</ul>`;
    })
    .join("\n");
}

// Long pages list only their h2 sections, so the list stays one glance long.
function tocEntries(headings) {
  const shown = headings.length > 28 ? headings.filter((h) => h.depth === 2) : headings;
  return shown
    .map((h) => `<li class="toc-${h.depth}"><a href="#${escapeHtml(h.id)}">${escapeHtml(h.text)}</a></li>`)
    .join("");
}

const SEARCH_ICON = `<svg class="search-icon" viewBox="0 0 16 16" width="16" height="16" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><circle cx="7" cy="7" r="4.75"/><path d="m10.5 10.5 3.75 3.75"/></svg>`;

// Without JavaScript the trigger is a plain link to the list of all pages; docs.js turns it into
// the search.
function searchTrigger(t) {
  return `<a class="search-trigger" href="${t.docsHome}" data-search>${SEARCH_ICON}<span>${t.docs.search}</span><kbd>/</kbd></a>`;
}

function searchDialog(t) {
  const d = t.docs;
  return `<dialog class="search" aria-labelledby="search-title" data-index="/docs/search-index.json" data-base="${t.docsHome}" data-hint="${escapeHtml(d.searchHint)}" data-empty="${escapeHtml(d.searchEmpty)}" data-one="${escapeHtml(d.searchOne)}" data-many="${escapeHtml(d.searchMany)}" data-more="${escapeHtml(d.searchMore)}" data-loading="${escapeHtml(d.searchLoading)}" data-failed="${escapeHtml(d.searchFailed)}">
<div class="search-box">
<label id="search-title" for="search-input">${SEARCH_ICON}<span class="visually-hidden">${d.searchTitle}</span></label>
<input id="search-input" type="search" autocomplete="off" spellcheck="false" placeholder="${escapeHtml(d.searchPlaceholder)}" aria-describedby="search-status" aria-controls="search-results">
<button type="button" class="search-close" data-close>${d.searchClose}</button>
</div>
<p class="search-status" id="search-status" role="status"></p>
<ul class="search-results" id="search-results" lang="en"></ul>
</dialog>
`;
}

function docsShell(t, { title, description, url, canonical, switchTo, nav, headings, main, onlyEnglish }) {
  const list = docsNavList(nav, url);
  const notice = onlyEnglish && t.docs.notice ? `<p class="only-english">${t.docs.notice}</p>\n` : "";
  const toc = tocEntries(headings);
  const rail = toc
    ? `<nav class="toc-rail" aria-labelledby="toc-rail-title">
<p class="toc-title" id="toc-rail-title">${t.docs.onThisPage}</p>
<ul class="toc" lang="en">${toc}</ul>
</nav>
`
    : "";
  return `${head({
    title: `${title} | Groundnote`,
    description,
    path: url,
    canonical,
    lang: t.lang,
    ogLocale: t.locale,
    image: t.meta.image,
    imageAlt: t.meta.imageAlt,
  })}<body>
${topbar(t, switchTo)}
<div class="wrap docs${rail ? " has-rail" : ""}" data-copy="${escapeHtml(t.docs.copy)}" data-copied="${escapeHtml(t.docs.copied)}" data-copy-failed="${escapeHtml(t.docs.copyFailed)}">
<div class="docs-tools">
${searchTrigger(t)}
<details class="docs-menu">
<summary>${t.docs.menu}</summary>
<nav class="docs-nav" aria-label="${t.docs.navAria}">
${list}
</nav>
</details>
</div>
<aside class="docs-side">
${searchTrigger(t)}
<nav class="docs-nav" aria-label="${t.docs.navAria}">
${list}
</nav>
</aside>
<main id="main" class="prose">
${notice}${main(toc)}
</main>
${rail}</div>
${searchDialog(t)}${band(t, switchTo)}<script src="/docs.js" defer></script>
</body>
</html>
`;
}

function pager(t, prev, next) {
  if (!prev && !next) return "";
  const link = (item, rel, dir) =>
    item
      ? `<a class="pager-${rel}" href="${item.url}" rel="${rel}"><span class="pager-dir">${dir}</span><span class="pager-title">${escapeHtml(item.label)}</span></a>`
      : "<span></span>";
  return `<nav class="pager" aria-label="${t.docs.pagerAria}">
${link(prev, "prev", t.docs.previous)}
${link(next, "next", t.docs.next)}
</nav>`;
}

export function docPage(t, { doc, file, sourcePath, nav }) {
  const english = docUrl(file);
  const german = docUrl(file, "/de/docs/");
  const isGerman = t.lang === "de";
  const url = isGerman ? german : english;
  const pages = nav.flatMap((g) => g.items.map((item) => ({ ...item, group: g.group })));
  const index = pages.findIndex((p) => p.url === url);
  const crumbs = `<nav class="crumbs" aria-label="${t.docs.crumbsAria}"><ol><li><a href="${t.docsHome}">${t.docs.indexTitle}</a></li><li>${escapeHtml(pages[index].group)}</li></ol></nav>`;
  return docsShell(t, {
    title: doc.title,
    description: doc.description,
    url,
    canonical: english,
    switchTo: isGerman ? english : german,
    nav,
    headings: doc.headings,
    // The short contents list sits under the title on narrow screens; wide ones show the rail.
    main: (toc) => {
      const inline = toc
        ? `<details class="toc-inline"><summary>${t.docs.onThisPage}</summary><ul class="toc" lang="en">${toc}</ul></details>\n`
        : "";
      const body = doc.body.replace(/<\/h1>\n/, (end) => `${end}${inline}`);
      return `${crumbs}
<article lang="en">
${body}</article>
<footer class="page-end">
<p class="edit"><a href="${GH}/edit/main/${sourcePath}">${t.docs.edit}</a></p>
${pager(t, pages[index - 1], pages[index + 1])}
</footer>`;
    },
    onlyEnglish: true,
  });
}

export function docsIndexPage(t, nav) {
  const slug = createSlugger();
  const groups = nav
    .map(
      ({ group, items }) => `<section class="docs-group">
<h2 id="${slug(group)}">${escapeHtml(group)}</h2>
<dl class="docs-index">
${items.map(({ url, label, summary }) => `<div><dt><a href="${url}">${escapeHtml(label)}</a></dt><dd>${escapeHtml(summary)}</dd></div>`).join("\n")}
</dl>
</section>`,
    )
    .join("\n");
  return docsShell(t, {
    title: t.docs.indexTitle,
    description: t.docs.indexDescription,
    url: t.docsHome,
    canonical: "/docs/",
    switchTo: t.lang === "de" ? "/docs/" : "/de/docs/",
    nav,
    headings: [],
    main: () => `<h1>${t.docs.indexTitle}</h1>
<p class="docs-intro">${t.docs.indexIntro}</p>
<div class="docs-groups">
${groups}
</div>`,
  });
}
