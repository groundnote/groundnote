import { statSync } from "node:fs";
import path from "node:path";

import { Marked } from "marked";

const REPO_URL = "https://github.com/groundnote/groundnote";

export function escapeHtml(text) {
  return text.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
}

function decodeEntities(text) {
  return text
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&#39;", "'")
    .replaceAll("&amp;", "&");
}

// Same steps as github-slugger, so that anchors written for github.com keep working here.
export function createSlugger() {
  const seen = new Map();
  return (text) => {
    const base = text
      .toLowerCase()
      .replace(/[^\p{L}\p{M}\p{N}\p{Pc}\- ]/gu, "")
      .replaceAll(" ", "-");
    let slug = base;
    let n = seen.get(base) ?? 0;
    while (seen.has(slug)) {
      n += 1;
      slug = `${base}-${n}`;
    }
    seen.set(base, n);
    seen.set(slug, 0);
    return slug;
  };
}

export function docSlug(file) {
  return file.replace(/\.md$/, "").replace(/(^|\/)README$/, "");
}

export function docUrl(file, base = "/docs/") {
  const slug = docSlug(file);
  return slug ? `${base}${slug}/` : base;
}

function rewriteHref(href, sourceFile, { repoRoot, pagesByRepoPath }) {
  if (/^[a-z][a-z0-9+.-]*:/i.test(href) || href.startsWith("#")) return href;
  const [target, anchor] = href.split("#");
  const repoPath = path.posix.normalize(path.posix.join(path.posix.dirname(sourceFile), target));
  if (repoPath.startsWith("..")) throw new Error(`${sourceFile}: link leaves the repository: ${href}`);
  const suffix = anchor ? `#${anchor}` : "";
  const page = pagesByRepoPath.get(repoPath);
  if (page) return `${page}${suffix}`;
  const kind = statSync(path.join(repoRoot, repoPath)).isDirectory() ? "tree" : "blob";
  return `${REPO_URL}/${kind}/main/${repoPath.replace(/\/$/, "")}${suffix}`;
}

const LANGUAGES = {
  sh: "Shell",
  bash: "Shell",
  shell: "Shell",
  console: "Shell",
  powershell: "PowerShell",
  ps1: "PowerShell",
  json: "JSON",
  jsonc: "JSON with comments",
  ts: "TypeScript",
  typescript: "TypeScript",
  js: "JavaScript",
  sql: "SQL",
  yaml: "YAML",
  yml: "YAML",
  toml: "TOML",
  ini: "INI",
  env: "Environment",
  dockerfile: "Dockerfile",
  text: "Text",
  txt: "Text",
};

// GitHub's five alert kinds. The title stays English because the documents are English.
const ALERTS = {
  NOTE: "Note",
  TIP: "Tip",
  IMPORTANT: "Important",
  WARNING: "Warning",
  CAUTION: "Caution",
};
const ALERT_MARKER = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\][ \t]*(?:\n|$)/;

// Small line icons, drawn with the text colour of their box; they repeat what the title says.
const ALERT_ICONS = {
  NOTE: '<circle cx="8" cy="8" r="6.25"/><path d="M8 7.25v4M8 4.75v.5"/>',
  TIP: '<path d="M5.75 12.25h4.5M6.5 14.25h3M8 1.75a4.25 4.25 0 0 0-2.5 7.7c.4.3.75.8.75 1.3v.5h3.5v-.5c0-.5.35-1 .75-1.3A4.25 4.25 0 0 0 8 1.75Z"/>',
  IMPORTANT: '<path d="M2.25 2.75h11.5v8.5h-6.5l-3 2.5v-2.5h-2Z"/><path d="M8 4.75v3.5M8 9.75v.5"/>',
  WARNING: '<path d="M8 1.75 14.5 13.5h-13Z"/><path d="M8 6v3.5M8 11.25v.5"/>',
  CAUTION: '<path d="M5.4 1.75h5.2l3.65 3.65v5.2l-3.65 3.65H5.4L1.75 10.6V5.4Z"/><path d="M8 4.75v4M8 10.75v.5"/>',
};

function alertIcon(kind) {
  return `<svg class="alert-icon" viewBox="0 0 16 16" width="16" height="16" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">${ALERT_ICONS[kind]}</svg>`;
}

// sourceFile is the path from the repository root, for example docs/search/lexical.md.
export function renderDoc(markdown, sourceFile, context) {
  const slugger = createSlugger();
  const headings = [];
  let title = null;

  // On GitHub a link reads "quickstart.md"; on the site it names the page it leads to.
  const linkText = (parser, tokens, href) => {
    const text = decodeEntities(parser.parseInline(tokens, parser.textRenderer));
    const target = href.split("#")[0];
    if (/^[a-z][a-z0-9+.-]*:/i.test(href) || !target.endsWith(".md")) return parser.parseInline(tokens);
    if (text !== target && text !== path.posix.basename(target)) return parser.parseInline(tokens);
    const repoPath = path.posix.normalize(path.posix.join(path.posix.dirname(sourceFile), target));
    const label = context.labelsByRepoPath?.get(repoPath);
    return label ? escapeHtml(label) : parser.parseInline(tokens);
  };

  const marked = new Marked({
    gfm: true,
    renderer: {
      heading({ tokens, depth }) {
        const text = decodeEntities(this.parser.parseInline(tokens, this.parser.textRenderer));
        const id = slugger(text);
        const inner = this.parser.parseInline(tokens);
        if (depth === 1 && title === null) title = text;
        if (depth === 2 || depth === 3) headings.push({ id, text, depth });
        return `<h${depth} id="${escapeHtml(id)}">${inner}<a class="anchor" href="#${escapeHtml(id)}" aria-label="${escapeHtml(context.anchorLabel)}">#</a></h${depth}>\n`;
      },
      link({ href, title: linkTitle, tokens }) {
        const url = rewriteHref(href, sourceFile, context);
        const titleAttr = linkTitle ? ` title="${escapeHtml(linkTitle)}"` : "";
        return `<a href="${escapeHtml(url)}"${titleAttr}>${linkText(this.parser, tokens, href)}</a>`;
      },
      // Paths and URLs in running text break before a dot or a single slash and after "//", never inside a
      // word and never at the first character, so a wrapped line does not start like a root path.
      codespan({ text }) {
        const html = escapeHtml(decodeEntities(text))
          .replace(/(?<=.)\.(?=.)/g, "<wbr>.")
          .replace(/(?<=.)(?<!\/)\/(?!\/)/g, "<wbr>/")
          .replace(/\/\/(?=.)/g, "//<wbr>");
        return `<code>${html}</code>`;
      },
      // The label names the language; the copy button is added in the browser by docs.js.
      code({ text, lang }) {
        const key = (lang ?? "").trim().split(/\s+/)[0].toLowerCase();
        const label = key ? `<div class="code-head"><span class="code-lang">${escapeHtml(LANGUAGES[key] ?? key)}</span></div>` : "";
        return `<div class="code">${label}<pre tabindex="0"><code>${escapeHtml(text)}</code></pre></div>\n`;
      },
      // Ordered lists are procedures. The number is written out at build time, so a list that a
      // code block split in two still counts on from its start value.
      list(token) {
        if (!token.ordered) return false;
        const start = Number(token.start === "" ? 1 : token.start);
        const items = token.items
          .map((item, i) => `<li data-step="${start + i}">${this.parser.parse(item.tokens)}</li>`)
          .join("\n");
        const startAttr = start === 1 ? "" : ` start="${start}"`;
        return `<ol class="procedure" role="list"${startAttr}>\n${items}\n</ol>\n`;
      },
      blockquote({ text, tokens }) {
        const kind = text.match(ALERT_MARKER)?.[1];
        if (!kind) return `<blockquote>\n${this.parser.parse(tokens)}</blockquote>\n`;
        const inner = this.parser.parse(marked.lexer(text.replace(ALERT_MARKER, "")));
        const title = `<p class="alert-title">${alertIcon(kind)}${ALERTS[kind]}</p>`;
        return `<div class="alert alert-${kind.toLowerCase()}" role="note">\n${title}\n${inner}</div>\n`;
      },
      // Docs are prose and code. A stray tag such as <id> shows as text, and no markup can bring
      // a style attribute past the content security policy.
      html({ text }) {
        return escapeHtml(text);
      },
    },
  });

  const body = marked
    .parse(markdown)
    .replaceAll("<table>", `<div class="scroll" tabindex="0" role="region" aria-label="${escapeHtml(context.tableLabel)}"><table>`)
    .replaceAll("</table>", "</table></div>");

  if (title === null) throw new Error(`${sourceFile}: no level 1 heading`);
  return { title, headings, body };
}
