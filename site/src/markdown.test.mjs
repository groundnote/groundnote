import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { renderDoc } from "./markdown.mjs";

const context = {
  repoRoot: path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../.."),
  pagesByRepoPath: new Map([["docs/guide/quickstart.md", "/docs/guide/quickstart/"]]),
  labelsByRepoPath: new Map([["docs/guide/quickstart.md", "Quickstart"]]),
  anchorLabel: "Link to this section",
  tableLabel: "Table",
};

const render = (markdown) => renderDoc(`# Page\n\n${markdown}`, "docs/guide/x.md", context);

test("every GitHub alert kind becomes a titled box and loses its marker", () => {
  for (const [kind, title] of [
    ["NOTE", "Note"],
    ["TIP", "Tip"],
    ["IMPORTANT", "Important"],
    ["WARNING", "Warning"],
    ["CAUTION", "Caution"],
  ]) {
    const { body } = render(`> [!${kind}]\n> Keep the **key** safe.\n`);
    assert.match(body, new RegExp(`<div class="alert alert-${kind.toLowerCase()}" role="note">`));
    assert.match(body, new RegExp(`<p class="alert-title"><svg[^>]*aria-hidden="true"[\\s\\S]*?</svg>${title}</p>`));
    assert.match(body, /<p>Keep the <strong>key<\/strong> safe.<\/p>/);
    assert.doesNotMatch(body, /\[!/);
  }
});

test("a plain quote stays a quote", () => {
  const { body } = render("> Said in March.\n");
  assert.match(body, /<blockquote>\n<p>Said in March.<\/p>\n<\/blockquote>/);
});

test("steps keep their numbers when a code block sits under a step", () => {
  const { body } = render("1. Build.\n\n   ```sh\n   docker build .\n   ```\n\n2. Run.\n");
  assert.match(body, /<ol class="procedure" role="list">/);
  assert.match(body, /<li data-step="1"><p>Build.<\/p>\n<div class="code">/);
  assert.match(body, /<li data-step="2"><p>Run.<\/p>/);
});

test("a list that a code block split in two counts on from its start", () => {
  const { body } = render("1. One.\n\n```sh\nls\n```\n\n2. Two.\n3. Three.\n");
  assert.match(body, /<ol class="procedure" role="list" start="2">\n<li data-step="2">Two.<\/li>\n<li data-step="3">Three.<\/li>/);
});

test("code blocks name their language and escape their text", () => {
  const { body } = render("```jsonc\n{ \"a\": \"<b>\" }\n```\n\n```\nplain\n```\n");
  assert.match(body, /<div class="code"><div class="code-head"><span class="code-lang">JSON with comments<\/span><\/div><pre tabindex="0"><code>\{ &quot;a&quot;: &quot;&lt;b&gt;&quot; \}<\/code><\/pre><\/div>/);
  assert.match(body, /<div class="code"><pre tabindex="0"><code>plain<\/code><\/pre><\/div>/);
});

test("h2 and h3 feed the contents list, each with an anchor link", () => {
  const { headings, body } = render("## Restore\n\n### From a copy\n\n#### Detail\n");
  assert.deepEqual(headings, [
    { id: "restore", text: "Restore", depth: 2 },
    { id: "from-a-copy", text: "From a copy", depth: 3 },
  ]);
  assert.match(body, /<h3 id="from-a-copy">From a copy<a class="anchor" href="#from-a-copy" aria-label="Link to this section">#<\/a><\/h3>/);
});

test("tables sit in a labelled box that scrolls on its own", () => {
  const { body } = render("| a | b |\n|---|---|\n| 1 | 2 |\n");
  assert.match(body, /<div class="scroll" tabindex="0" role="region" aria-label="Table"><table>/);
});

test("a link named after its file shows the title of the page instead", () => {
  const { body } = render("See [quickstart.md](quickstart.md), [`quickstart.md`](quickstart.md#run) and [the quickstart](quickstart.md).\n");
  assert.match(body, /<a href="\/docs\/guide\/quickstart\/">Quickstart<\/a>/);
  assert.match(body, /<a href="\/docs\/guide\/quickstart\/#run">Quickstart<\/a>/);
  assert.match(body, /<a href="\/docs\/guide\/quickstart\/">the quickstart<\/a>/);
});

test("inline code breaks before a dot or a single slash and after //, and stays escaped", () => {
  const { body } = render("Use `https://<team>.example.com/x` and `/v1/*`.\n");
  assert.match(body, /<code>https:\/\/<wbr>&lt;team&gt;<wbr>\.example<wbr>\.com<wbr>\/x<\/code>/);
  assert.match(body, /<code>\/v1<wbr>\/\*<\/code>/);
});

test("raw HTML stays text inside an alert and inside a link label", () => {
  const { body } = render('> [!WARNING]\n> Do not paste <script>alert(1)</script> or <img src=x onerror=y>.\n\nSee [<b onclick="x()">here</b>](quickstart.md).\n');
  assert.doesNotMatch(body, /<script|<img|<b /);
  assert.match(body, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.match(body, /&lt;img src=x onerror=y&gt;/);
  assert.match(body, /<a href="\/docs\/guide\/quickstart\/">&lt;b onclick=&quot;x\(\)&quot;&gt;here&lt;\/b&gt;<\/a>/);
});
