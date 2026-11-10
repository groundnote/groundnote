import assert from "node:assert/strict";
import { test } from "node:test";

import worker from "./index.js";

const CONTENT_SECURITY_POLICY =
  "default-src 'none'; script-src 'self'; connect-src 'self'; style-src 'self'; img-src 'self'; font-src 'self'; manifest-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

function assets(response) {
  const calls = [];
  return {
    calls,
    env: {
      ASSETS: {
        fetch: async (request) => {
          calls.push(request);
          return response();
        },
      },
    },
  };
}

function assertBaseHeaders(response) {
  assert.equal(
    response.headers.get("strict-transport-security"),
    "max-age=31536000; includeSubDomains",
  );
  assert.equal(response.headers.get("referrer-policy"), "strict-origin-when-cross-origin");
  assert.equal(response.headers.get("x-content-type-options"), "nosniff");
  assert.equal(
    response.headers.get("permissions-policy"),
    "camera=(), geolocation=(), microphone=()",
  );
}

const html = () => new Response("<h1>x</h1>", { headers: { "content-type": "text/html; charset=utf-8" } });

test("www redirects to the apex with path and query, without touching the assets", async () => {
  const { env, calls } = assets(html);
  const response = await worker.fetch(
    new Request("https://www.groundnote.dev/docs/cli/?a=1&b=2#ignored"),
    env,
  );
  assert.equal(response.status, 301);
  assert.equal(response.headers.get("location"), "https://groundnote.dev/docs/cli/?a=1&b=2");
  assert.equal(calls.length, 0);
  assertBaseHeaders(response);
  assert.equal(response.headers.get("content-security-policy"), null);
});

test("plain http on www also ends on https without a port", async () => {
  const { env } = assets(html);
  const response = await worker.fetch(new Request("http://www.groundnote.dev:8080/"), env);
  assert.equal(response.headers.get("location"), "https://groundnote.dev/");
});

test("the apex is answered from the assets, body and status unchanged", async () => {
  const { env, calls } = assets(html);
  const response = await worker.fetch(new Request("https://groundnote.dev/de/"), env);
  assert.equal(calls.length, 1);
  assert.equal(response.status, 200);
  assert.equal(await response.text(), "<h1>x</h1>");
  assertBaseHeaders(response);
});

test("html gets the content security policy", async () => {
  const { env } = assets(html);
  const response = await worker.fetch(new Request("https://groundnote.dev/"), env);
  assert.equal(response.headers.get("content-security-policy"), CONTENT_SECURITY_POLICY);
});

test("the 404 page keeps its status and gets every header", async () => {
  const { env } = assets(
    () => new Response("gone", { status: 404, headers: { "content-type": "text/html" } }),
  );
  const response = await worker.fetch(new Request("https://groundnote.dev/nope"), env);
  assert.equal(response.status, 404);
  assertBaseHeaders(response);
  assert.equal(response.headers.get("content-security-policy"), CONTENT_SECURITY_POLICY);
});

test("non-html assets get the base headers but no content security policy", async () => {
  const { env } = assets(
    () => new Response("<svg/>", { headers: { "content-type": "image/svg+xml" } }),
  );
  const response = await worker.fetch(new Request("https://groundnote.dev/img/x.svg"), env);
  assertBaseHeaders(response);
  assert.equal(response.headers.get("content-security-policy"), null);
  assert.equal(response.headers.get("content-type"), "image/svg+xml");
});

test("a 304 from the assets stays a body-less 304 with its validators", async () => {
  const { env } = assets(() => new Response(null, { status: 304, headers: { etag: '"a"' } }));
  const response = await worker.fetch(new Request("https://groundnote.dev/site.css"), env);
  assert.equal(response.status, 304);
  assert.equal(response.body, null);
  assert.equal(response.headers.get("etag"), '"a"');
  assertBaseHeaders(response);
});

test("redirects from the assets keep their location", async () => {
  const { env } = assets(
    () => new Response(null, { status: 307, headers: { location: "/docs/cli/" } }),
  );
  const response = await worker.fetch(new Request("https://groundnote.dev/docs/cli"), env);
  assert.equal(response.status, 307);
  assert.equal(response.headers.get("location"), "/docs/cli/");
  assertBaseHeaders(response);
});
