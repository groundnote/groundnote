// What the content security policy would block anyway, caught at build time instead of in a browser.
// A script may only be an empty element that loads a file from this site: "/x.js", not "//host/x.js".
const INLINE_SCRIPT = /<script(?![^>]*\ssrc="\/(?!\/)[^"]*")[\s>]|<script[^>]*>[^<]/i;
const INLINE_STYLE = /\sstyle="|<style[\s>]|\son[a-z]+="/i;

export function hasInlineStyleOrScript(html) {
  return INLINE_STYLE.test(html) || INLINE_SCRIPT.test(html);
}
