import assert from "node:assert/strict";
import { test } from "node:test";

import { hasInlineStyleOrScript } from "./page-rules.mjs";

test("an empty script that loads a file from this site is allowed", () => {
  assert.equal(hasInlineStyleOrScript('<script src="/docs.js" defer></script>'), false);
});

test("scripts from another host, inline scripts and inline styles are caught", () => {
  for (const html of [
    '<script src="//cdn.example.org/x.js"></script>',
    '<script src="https://cdn.example.org/x.js"></script>',
    "<script>alert(1)</script>",
    '<script src="/docs.js">alert(1)</script>',
    '<p style="color:red">x</p>',
    "<style>p{}</style>",
    '<a onclick="x()">x</a>',
  ]) {
    assert.equal(hasInlineStyleOrScript(html), true, html);
  }
});
