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

// sourceFile is the path from the repository root, for example docs/search/lexical.md.
export function renderDoc(markdown, sourceFile, context) {
  const slugger = createSlugger();
  const headings = [];
  let title = null;

  const marked = new Marked({
    gfm: true,
    renderer: {
      heading({ tokens, depth }) {
        const text = decodeEntities(this.parser.parseInline(tokens, this.parser.textRenderer));
        const id = slugger(text);
        const inner = this.parser.parseInline(tokens);
        if (depth === 1 && title === null) title = text;
        if (depth === 2) headings.push({ id, text });
        return `<h${depth} id="${escapeHtml(id)}">${inner}<a class="anchor" href="#${escapeHtml(id)}" aria-label="${escapeHtml(context.anchorLabel)}">#</a></h${depth}>\n`;
      },
      link({ href, title: linkTitle, tokens }) {
        const url = rewriteHref(href, sourceFile, context);
        const titleAttr = linkTitle ? ` title="${escapeHtml(linkTitle)}"` : "";
        return `<a href="${escapeHtml(url)}"${titleAttr}>${this.parser.parseInline(tokens)}</a>`;
      },
      code({ text }) {
        return `<pre tabindex="0"><code>${escapeHtml(text)}</code></pre>\n`;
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
