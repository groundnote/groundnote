import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SITE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.dirname(SITE);
const DIST = path.join(SITE, "dist");
const REPO_LINK = /^https:\/\/github\.com\/groundnote\/groundnote\/(blob|tree|edit)\/main\/([^#?]+)/;
const OWN_ORIGIN = /^https:\/\/groundnote\.dev(?=\/|$)/;

const ENGLISH_WORDS = /\b(the|with|and|your|search|rule)\b/i;

const errors = [];
const external = new Set();
const pages = new Map();

function htmlFiles(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return htmlFiles(full);
    return entry.name.endsWith(".html") ? [full] : [];
  });
}

function decode(value) {
  return value.replaceAll("&amp;", "&").replaceAll("&quot;", '"').replaceAll("&lt;", "<").replaceAll("&gt;", ">");
}

function attributes(html, name) {
  return [...html.matchAll(new RegExp(`\\s${name}="([^"]*)"`, "g"))].map((m) => decode(m[1]));
}

function targetFile(pathname) {
  const relative = decodeURIComponent(pathname).replace(/^\//, "");
  const candidates = pathname.endsWith("/")
    ? [`${relative}index.html`]
    : [relative, `${relative}/index.html`, `${relative}.html`];
  for (const candidate of candidates) {
    const full = path.join(DIST, candidate);
    if (existsSync(full) && statSync(full).isFile()) return full;
  }
  return null;
}

function checkInternal(link, from) {
  const [rawPath, anchor] = link.split("#");
  const resolved = rawPath === "" ? from : targetFile(new URL(rawPath, `https://x${pageUrl(from)}`).pathname);
  if (!resolved) {
    errors.push(`${pageUrl(from)}: broken link ${link}`);
    return;
  }
  if (anchor && resolved.endsWith(".html") && !pages.get(resolved).ids.has(decodeURIComponent(anchor))) {
    errors.push(`${pageUrl(from)}: broken anchor ${link}`);
  }
}

function pageUrl(file) {
  return `/${path.relative(DIST, file).replace(/index\.html$/, "")}`;
}

function checkLink(link, from) {
  const repoLink = link.match(REPO_LINK);
  if (repoLink) {
    const target = decodeURIComponent(repoLink[2]);
    if (!existsSync(path.join(REPO, target))) errors.push(`${pageUrl(from)}: no such file in the repo: ${target}`);
    return;
  }
  if (OWN_ORIGIN.test(link)) {
    checkInternal(link.replace(OWN_ORIGIN, "") || "/", from);
    return;
  }
  if (/^[a-z][a-z0-9+.-]*:/i.test(link)) {
    external.add(link);
    return;
  }
  checkInternal(link, from);
}

// Machine values stay as they are: code, and blocks marked as English, are left out.
function checkGerman(page, html) {
  const body = html
    .replace(/<head>[\s\S]*<\/head>/, "")
    .replace(/<(pre|code)[\s>][\s\S]*?<\/\1>/g, " ");
  const german = body.replace(/<(\w+)[^>]*\slang="en"[^>]*>[\s\S]*?<\/\1>/g, " ");
  const labels = attributes(german, "alt").concat(attributes(german, "aria-label"), attributes(german, "title"));
  const text = [german.replace(/<[^>]+>/g, " "), ...labels].join(" ");
  const hit = text.match(new RegExp(`.{0,30}${ENGLISH_WORDS.source}.{0,30}`, "i"));
  if (hit) errors.push(`${page}: English left on a German page: ${hit[0].trim()}`);
}

for (const file of htmlFiles(DIST)) {
  const html = readFileSync(file, "utf8");
  pages.set(file, { html, ids: new Set(attributes(html, "id")) });
}

for (const [file, { html }] of pages) {
  const page = pageUrl(file);
  // A script may only be an empty element that loads a file from this site.
  const inlineScript = /<script(?![^>]*\ssrc="\/[^"]*")[\s>]|<script[^>]*>[^<]/i;
  if (/\sstyle="|<style[\s>]|\son[a-z]+="/i.test(html) || inlineScript.test(html)) {
    errors.push(`${page}: inline style or script`);
  }
  for (const tag of html.match(/<img\s[^>]*>/g) ?? []) {
    if (!/\salt="/.test(tag)) errors.push(`${page}: image without alt: ${tag}`);
  }
  if (!/^\/(de\/)?docs\//.test(page)) {
    const text = html.replace(/<head>[\s\S]*<\/head>/, "").replace(/<[^>]+>/g, " ");
    if (/[—–]/.test(text.replace(/\d–\d/g, ""))) errors.push(`${page}: dash in running text`);
  }
  if (page.startsWith("/de/")) checkGerman(page, html);
  for (const link of [...attributes(html, "href"), ...attributes(html, "src")]) checkLink(link, file);
  for (const srcset of attributes(html, "srcset")) checkLink(srcset.split(" ")[0], file);
  for (const content of html.matchAll(/<meta property="og:image" content="([^"]+)"/g)) checkLink(content[1], file);
  if (page.startsWith("/de/docs/")) {
    const canonical = html.match(/<link rel="canonical" href="https:\/\/groundnote\.dev([^"]+)"/)?.[1];
    if (canonical !== page.slice("/de".length)) errors.push(`${page}: canonical is not the English page`);
    if (!/<html lang="de">/.test(html)) errors.push(`${page}: not marked as German`);
  }
}

// llms.txt is read on its own, so every link in it must be absolute and resolve.
const llms = path.join(DIST, "llms.txt");
for (const [, link] of readFileSync(llms, "utf8").matchAll(/\]\(([^)\s]+)\)/g)) {
  if (!/^https:\/\//.test(link)) errors.push(`/llms.txt: relative link ${link}`);
  else checkLink(link, llms);
}

// The recording must show what the recorded run printed.
const rawRun = readFileSync(path.join(SITE, "src/img/demo-search-de.source.md"), "utf8");
const recording = readFileSync(path.join(SITE, "src/img/demo-search-de.svg"), "utf8");
const outputBlock = rawRun.match(/as shown in the recording:\n\n```text\n([\s\S]*?)\n```/)?.[1] ?? "";
if (outputBlock === "") errors.push("demo-search-de.source.md: no output block");
for (const line of outputBlock.split("\n").filter(Boolean)) {
  const value = line.slice(8).replaceAll('"', "&quot;");
  if (!recording.includes(value)) errors.push(`demo-search-de.svg differs from the raw run: ${line}`);
}

console.log(`checked ${pages.size} pages`);
console.log(`external links, not fetched (${external.size}):`);
for (const link of [...external].sort()) console.log(`  ${link}`);
if (errors.length > 0) {
  console.error(`\n${errors.length} problems:`);
  for (const error of [...new Set(errors)]) console.error(`  ${error}`);
  process.exit(1);
}
console.log("all internal links, anchors and repository links resolve");
