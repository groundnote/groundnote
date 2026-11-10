import { docUrl } from "./markdown.mjs";

const SNIPPET = 240;

export function plainText(html) {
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
export function searchSections(item, rendered) {
  const page = docUrl(item.file, "");
  const parts = rendered.body.split(/(?=<h[23] id=")/);
  return parts.map((part, i) => {
    const heading = i === 0 ? null : part.match(/^<h[23] id="([^"]+)">([\s\S]*?)<\/h[23]>/);
    const text = plainText(heading ? part.slice(heading[0].length) : part.replace(/^[\s\S]*?<\/h1>/, ""));
    // The start of a section is kept as the snippet; the rest only as its distinct words, which
    // keeps the index a fifth of the full text.
    const snippet = text.length <= SNIPPET ? text : text.slice(0, SNIPPET).replace(/\s\S*$/, "");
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
