import assert from "node:assert/strict";
import { test } from "node:test";

import { plainText, searchSections } from "./search-index.mjs";

test("plain text joins inline tags without a space and decodes entities", () => {
  const html = '<p>Run <code>backup<wbr>.<wbr>nightly</code>, see <a href="/x/">cli.md</a>.</p><pre><code>a &lt;b&gt; &amp; &quot;c&quot;</code></pre>';
  assert.equal(plainText(html), 'Run backup.nightly, see cli.md. a <b> & "c"');
});

test("plain text drops anchors, icons and code labels", () => {
  const html = '<h2 id="x">Restore<a class="anchor" href="#x">#</a></h2><p class="alert-title"><svg viewBox="0 0 16 16"><path d="M1 1"/></svg>Note</p><div class="code"><div class="code-head"><span class="code-lang">Shell</span></div><pre><code>ls</code></pre></div>';
  assert.equal(plainText(html), "Restore Note ls");
});

test("each h2 and h3 is one entry with an anchor; the start of the page is its own", () => {
  const body = '<h1 id="backup">Backup</h1>\n<p>Intro.</p>\n<h2 id="restore">Restore</h2>\n<p>Restore from <code>/backups</code>.</p>\n<h3 id="drill">Drill</h3>\n<p>Daily.</p>\n';
  const entries = searchSections({ file: "guide/backup.md" }, { title: "Backup", body });
  assert.deepEqual(entries, [
    { u: "guide/backup/", p: "Backup", h: "Backup", x: "Intro.", w: "" },
    { u: "guide/backup/#restore", p: "Backup", h: "Restore", x: "Restore from /backups.", w: "" },
    { u: "guide/backup/#drill", p: "Backup", h: "Drill", x: "Daily.", w: "" },
  ]);
});

test("a long section keeps its start as the snippet and the rest as distinct words", () => {
  const long = `${"word ".repeat(60)}tail Tail litestream`;
  const [entry] = searchSections({ file: "x.md" }, { title: "X", body: `<h1 id="x">X</h1><p>${long}</p>` });
  assert.ok(entry.x.length <= 240);
  assert.doesNotMatch(entry.x, /\s$/);
  assert.equal(entry.w, "word tail litestream");
});
