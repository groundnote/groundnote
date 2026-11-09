import { cp, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import de from "./src/content/de.mjs";
import en from "./src/content/en.mjs";
import { DOCS_NAV, EXCLUDED } from "./src/docs-nav.mjs";
import { SVG_DE } from "./src/content/svg-de.mjs";
import { docUrl, renderDoc } from "./src/markdown.mjs";
import {
  README_COMMANDS,
  docPage,
  docsIndexPage,
  homePage,
  legalPage,
  notFoundPage,
  privacyPage,
} from "./src/templates.mjs";

const SITE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.dirname(SITE);
const DIST = path.join(SITE, "dist");
const ORIGIN = "https://groundnote.dev";

const FONTS = [
  { pkg: "@fontsource-variable/space-grotesk", name: "space-grotesk", files: ["space-grotesk-latin-wght-normal.woff2"] },
  {
    pkg: "@fontsource-variable/literata",
    name: "literata",
    files: ["literata-latin-wght-normal.woff2", "literata-latin-wght-italic.woff2"],
  },
];

function fail(message) {
  console.error(`build failed: ${message}`);
  process.exit(1);
}

async function markdownFiles(dir, prefix = "") {
  const found = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const relative = path.posix.join(prefix, entry.name);
    if (entry.isDirectory()) found.push(...(await markdownFiles(path.join(dir, entry.name), relative)));
    else if (entry.name.endsWith(".md")) found.push(relative);
  }
  return found;
}

// The manifest must cover docs/ exactly, so a new document cannot silently stay off the site.
function checkManifest(onDisk) {
  const listed = DOCS_NAV.flatMap((g) => g.items.map((i) => i.file));
  const known = new Set([...listed, ...EXCLUDED]);
  const unlisted = onDisk.filter((file) => !known.has(file));
  if (unlisted.length > 0) {
    fail(`docs not in site/src/docs-nav.mjs (list or exclude them): ${unlisted.join(", ")}`);
  }
  const present = new Set(onDisk);
  const missing = listed.filter((file) => !present.has(file));
  if (missing.length > 0) fail(`listed in site/src/docs-nav.mjs but missing: ${missing.join(", ")}`);
}

async function checkQuickstart() {
  const readme = await readFile(path.join(REPO, "README.md"), "utf8");
  const stale = README_COMMANDS.filter((command) => !readme.includes(command));
  if (stale.length > 0) fail(`quickstart commands no longer match README.md:\n${stale.join("\n")}`);
}

async function write(url, html) {
  const relative = url.endsWith("/") ? `${url}index.html` : url;
  const file = path.join(DIST, relative);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, html);
}

async function copyAssets() {
  await mkdir(path.join(DIST, "img"), { recursive: true });
  await mkdir(path.join(DIST, "fonts"), { recursive: true });
  const brand = path.join(REPO, "assets/brand");
  for (const name of ["favicon.svg", "favicon.ico", "apple-touch-icon.png", "icon-512.png", "social-preview.png"]) {
    await cp(path.join(brand, name), path.join(DIST, name));
  }
  await cp(path.join(SITE, "src/img/social-preview-de.png"), path.join(DIST, "social-preview-de.png"));
  for (const name of ["wordmark-light.svg", "wordmark-dark.svg"]) {
    await cp(path.join(brand, name), path.join(DIST, "img", name));
  }
  const readme = path.join(REPO, "assets/readme");
  for (const name of await readdir(readme)) await cp(path.join(readme, name), path.join(DIST, "img", name));
  for (const { pkg, name, files } of FONTS) {
    const root = path.join(SITE, "node_modules", pkg);
    for (const file of files) await cp(path.join(root, "files", file), path.join(DIST, "fonts", file));
    await cp(path.join(root, "LICENSE"), path.join(DIST, "fonts", `LICENSE-${name}.txt`));
  }
  for (const name of ["demo-search-narrow.svg", "demo-search-de.svg", "demo-search-de-narrow.svg"]) {
    await cp(path.join(SITE, "src/img", name), path.join(DIST, "img", name));
  }
  await cp(path.join(SITE, "src/site.css"), path.join(DIST, "site.css"));
  await cp(path.join(SITE, "src/docs.js"), path.join(DIST, "docs.js"));
}

async function svgSize(file) {
  const [, width, height] = (await readFile(file, "utf8")).match(/<svg[^>]*\swidth="(\d+)" height="(\d+)"/);
  return { width, height };
}

// German keeps a protected space before a unit; English writes 67%.
function typesetUnits(html, lang) {
  const spaced = html.replace(/(\d) (ms|GB|USD)\b/g, "$1\u00A0$2");
  return spaced.replace(/(\d) %/g, lang === "de" ? "$1\u00A0%" : "$1%");
}

function navFor(t, base) {
  const de = t.lang === "de";
  return DOCS_NAV.map(({ group, groupDe, items }) => ({
    group: de ? groupDe : group,
    items: items.map((i) => ({
      url: docUrl(i.file, base),
      label: de ? i.labelDe : i.label,
      summary: de ? i.summaryDe : i.summary,
    })),
  }));
}

const SNIPPET = 240;

function plainText(html) {
  return html
    .replace(/<svg[\s\S]*?<\/svg>|<a class="anchor"[^>]*>#<\/a>|<div class="code-head">[\s\S]*?<\/div>/g, "")
    .replace(/<\/?(?:a|code|strong|em|b|i|span|kbd|del|sub|sup|wbr)(?:\s[^>]*)?>/g, "")
    .replace(/<[^>]+>/g, " ")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&#39;", "'")
    .replaceAll("&amp;", "&")
    .replace(/\s+/g, " ")
    .trim();
}

// One entry per h2 or h3 section, so a hit leads to the paragraph and not only to the page.
// Paths are relative to the docs home and serve /docs/ and /de/docs/ from one file.
function searchSections(item, rendered) {
  const page = docUrl(item.file, "");
  const parts = rendered.body.split(/(?=<h[23] id=")/);
  return parts.map((part, i) => {
    const heading = i === 0 ? null : part.match(/^<h[23] id="([^"]+)">([\s\S]*?)<\/h[23]>/);
    const text = plainText(heading ? part.slice(heading[0].length) : part.replace(/^[\s\S]*?<\/h1>/, ""));
    // The start of a section is kept as the snippet; the rest only as its distinct words, which
    // keeps the index a fifth of the full text.
    const snippet = text.slice(0, SNIPPET).replace(/\s\S*$/, "");
    const rest = new Set(text.slice(snippet.length).toLowerCase().match(/[\p{L}\p{N}_./-]{2,}/gu) ?? []);
    return {
      u: heading ? `${page}#${heading[1]}` : page,
      p: rendered.title,
      h: heading ? plainText(heading[2]) : rendered.title,
      x: snippet,
      w: [...rest].join(" "),
    };
  });
}

async function buildDocsFor(t) {
  const base = t.docsHome;
  const items = DOCS_NAV.flatMap((g) => g.items);
  const nav = navFor(t, base);
  const pagesByRepoPath = new Map(items.map((i) => [`docs/${i.file}`, docUrl(i.file, base)]));
  const labelsByRepoPath = new Map(items.map((i) => [`docs/${i.file}`, i.label]));
  await write(base, docsIndexPage(t, nav));
  const index = [];
  for (const item of items) {
    const sourcePath = `docs/${item.file}`;
    const markdown = await readFile(path.join(REPO, sourcePath), "utf8");
    const rendered = renderDoc(markdown, sourcePath, {
      repoRoot: REPO,
      pagesByRepoPath,
      labelsByRepoPath,
      anchorLabel: t.docs.anchorLabel,
      tableLabel: t.docs.tableLabel,
    });
    const doc = { ...rendered, description: t.lang === "de" ? item.summaryDe : item.summary };
    await write(docUrl(item.file, base), docPage(t, { doc, file: item.file, sourcePath, nav }));
    index.push(...searchSections(item, rendered));
  }
  if (t.lang === "en") await writeFile(path.join(DIST, "docs/search-index.json"), JSON.stringify(index));
  return [base, ...items.map((i) => docUrl(i.file, base))];
}

// Replaces every text of a README diagram and widens the pill behind a text that grew.
function translateSvg(name, svg) {
  const lookup = (text) => {
    const german = SVG_DE[`${name}:${text}`] ?? SVG_DE[text];
    if (german === undefined) fail(`no German text for "${text}" in assets/readme/${name}: site/src/content/svg-de.mjs`);
    return german;
  };
  return svg
    .replace(/(<title[^>]*>)(.*?)(<\/title>)/s, (_, open, text, close) => `${open}${lookup(text)}${close}`)
    .replace(/(<desc[^>]*>)(.*?)(<\/desc>)/s, (_, open, text, close) => `${open}${lookup(text)}${close}`)
    .replace(
      /(<rect x="([\d.]+)" y="[\d.]+" width=")([\d.]+)(" height="26"[^>]*\/>)?(<text x=")([\d.]+)("[^>]*>)([^<]*)(<\/text>)/g,
      (match, rectHead, x, width, rectTail, textHead, textX, textTail, text, close) => {
        if (rectTail === undefined) return match;
        const german = lookup(text);
        if (german.length <= text.length) return `${rectHead}${width}${rectTail}${textHead}${textX}${textTail}${german}${close}`;
        const wider = (Number(width) * german.length) / text.length;
        const centre = Number(x) + wider / 2;
        return `${rectHead}${wider.toFixed(1)}${rectTail}${textHead}${centre.toFixed(1)}${textTail}${german}${close}`;
      },
    )
    .replace(/(<text(?![^>]*height)[^>]*>)([^<]*)(<\/text>)/g, (_, open, text, close) => {
      const german = Object.values(SVG_DE).includes(text) ? text : lookup(text);
      return `${open}${german}${close}`;
    });
}

async function buildGermanGraphics() {
  const readme = path.join(REPO, "assets/readme");
  await mkdir(path.join(DIST, "img/de"), { recursive: true });
  for (const name of ["flow", "search", "schema"]) {
    for (const theme of ["light", "dark"]) {
      const svg = await readFile(path.join(readme, `${name}-${theme}.svg`), "utf8");
      await writeFile(path.join(DIST, "img/de", `${name}-${theme}.svg`), translateSvg(name, svg));
    }
  }
}

// llms.txt is read outside the repository, so its links become absolute: a document with a page
// here points at that page, every other file at GitHub.
async function writeLlmsTxt() {
  const pages = new Map(DOCS_NAV.flatMap((g) => g.items).map((i) => [`docs/${i.file}`, docUrl(i.file)]));
  const source = await readFile(path.join(REPO, "llms.txt"), "utf8");
  const text = source.replace(/\]\(([^)\s]+)\)/g, (match, href) => {
    if (/^[a-z][a-z0-9+.-]*:/i.test(href)) return match;
    const [target, anchor] = href.split("#");
    const suffix = anchor ? `#${anchor}` : "";
    const page = pages.get(path.posix.normalize(target));
    return `](${page ? `${ORIGIN}${page}` : `https://github.com/groundnote/groundnote/blob/main/${target}`}${suffix})`;
  });
  await writeFile(path.join(DIST, "llms.txt"), text);
}

const legal = JSON.parse(await readFile(path.join(SITE, "src/legal.json"), "utf8"));

await checkQuickstart();
await rm(DIST, { recursive: true, force: true });
await copyAssets();
await buildGermanGraphics();
checkManifest(await markdownFiles(path.join(REPO, "docs")));

const urls = ["/", "/de/", "/privacy/", "/de/privacy/", "/legal/", "/de/legal/"];
for (const t of [en, de]) {
  await write(t.home, typesetUnits(homePage(t, await svgSize(path.join(DIST, t.demo.narrow))), t.lang));
  await write(t.privacyPath, privacyPage(t, legal));
  await write(t.legalPath, legalPage(t, legal));
}
await write("/404.html", notFoundPage(en));
await write("/de/404.html", notFoundPage(de));
urls.push(...(await buildDocsFor(en)));
await buildDocsFor(de);

await writeLlmsTxt();
await writeFile(path.join(DIST, "robots.txt"), `User-agent: *\nAllow: /\n\nSitemap: ${ORIGIN}/sitemap.xml\n`);
await writeFile(
  path.join(DIST, "sitemap.xml"),
  `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${urls.map((url) => `<url><loc>${ORIGIN}${url}</loc></url>`).join("\n")}
</urlset>
`,
);
await writeFile(
  path.join(DIST, "site.webmanifest"),
  `${JSON.stringify(
    {
      name: "Groundnote",
      short_name: "Groundnote",
      start_url: "/",
      display: "standalone",
      background_color: "#F7F4EC",
      theme_color: "#2E6A4C",
      icons: [
        { src: "/apple-touch-icon.png", sizes: "180x180", type: "image/png" },
        { src: "/icon-512.png", sizes: "512x512", type: "image/png" },
      ],
    },
    null,
    2,
  )}\n`,
);
console.log(`built ${urls.length} pages into site/dist`);
