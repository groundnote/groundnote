# Spike S7: documents through MCP

The measurement behind 5g in [`docs/architecture.md`](../../docs/architecture.md) §16.15 (the open spike point S7 of
§16.12: "document round trip and MCP blobs (cap in 16.10)"). The question S7 left open is how large a document may be
that travels through MCP, in both directions, `sealed_create` with a document and a `caller` document as an embedded
resource, and whether it arrives byte for byte. Invented data only: random bytes and a marker text; nothing of a real
document, scope or instance.

Run on 2026-11-17 on the MacBook (macOS 27.2, Node 24.21.0), Groundnote `main` at `93685a4`, `@modelcontextprotocol/sdk`
1.32.2, Hono 4.13.16, Claude Code 2.1.326 with `claude-sonnet-5-5`.

## Parts A–C and E: the transport (`run.ts`)

```sh
pnpm exec tsx eval/s7-documents-mcp/run.ts
```

`run.ts` puts the SDK's stateless transport (`WebStandardStreamableHTTPServerTransport`, `enableJsonResponse`, as
`src/mcp/server.ts`) behind Hono's `bodyLimit` with `BODY_LIMIT` imported from `src/http/app.ts`, as `POST /mcp` runs
today, and talks to it with the SDK client. Output of the run (one JSON line each):

```text
{"part":"A","body_limit":262144,"max_document_bytes":196500,"request_bytes":262142,"exact":true,"next_size_fits":false}
{"part":"B","document_bytes":65536,"answer_bytes":87610,"ratio":1.337,"ms":6,"host_rss_over_baseline":1212416,"host_rss_per_document_byte":18.5,"peak_rss_over_baseline":1818624,"rss_per_document_byte":27.8,"exact":true}
{"part":"B","document_bytes":1048576,"answer_bytes":1398330,"ratio":1.334,"ms":15,"host_rss_over_baseline":8749056,"host_rss_per_document_byte":8.3,"peak_rss_over_baseline":23953408,"rss_per_document_byte":22.8,"exact":true}
{"part":"B","document_bytes":8388608,"answer_bytes":11185038,"ratio":1.333,"ms":104,"host_rss_over_baseline":83378176,"host_rss_per_document_byte":9.9,"peak_rss_over_baseline":167460864,"rss_per_document_byte":20,"exact":true}
{"part":"B","document_bytes":20971520,"answer_bytes":27962254,"ratio":1.333,"ms":249,"host_rss_over_baseline":165249024,"host_rss_per_document_byte":7.9,"peak_rss_over_baseline":275890176,"rss_per_document_byte":13.2,"exact":true}
{"part":"C","variant":"canonical","same_bytes":true,"atob_accepts":true,"canonical_regex":true,"reencodes_equal":true}
{"part":"C","variant":"newline_inside","same_bytes":true,"atob_accepts":true,"canonical_regex":false,"reencodes_equal":false}
{"part":"C","variant":"padding_dropped","same_bytes":true,"atob_accepts":true,"canonical_regex":false,"reencodes_equal":false}
{"part":"C","variant":"one_char_wrong_alphabet","same_bytes":false,"atob_accepts":false,"canonical_regex":false,"reencodes_equal":false}
{"part":"C","variant":"one_char_dropped","same_bytes":false,"atob_accepts":false,"canonical_regex":false,"reencodes_equal":false}
{"part":"C","variant":"url_alphabet","same_bytes":true,"atob_accepts":false,"canonical_regex":false,"reencodes_equal":false}
{"part":"C","variant":"trailing_garbage","same_bytes":true,"atob_accepts":false,"canonical_regex":false,"reencodes_equal":false}
{"part":"E","holder_answer_bytes":8388608,"max_document_bytes":4620288,"blob_bound":6243840}
```

- **A, inbound.** The largest document a `tools/call` carries as base64 through the 256 KiB body limit is **196 500
  bytes** (request 262 142 bytes); 196 503 bytes are refused with 413 (the harness checks the status and stops on any other failure). The bytes arrive unchanged. `max_document_bytes`
  is 20 MiB, so through MCP at most 0.94 % of it.
- **B, outbound.** One `BlobResourceContents` arrives byte for byte up to 20 MiB; the answer is 1.333 times the document.
  The host side (tool, JSON, `Response` body, and the harness's own `arrayBuffer()` copy of the answer) raises the peak
  RSS by about 8–10 bytes per document byte (165–186 MB at 20 MiB over three runs; RSS includes the garbage collector's
  room, so this is a bound on memory, not a count of copies), against `release` holding a `caller` value as one zeroed
  `Buffer` (16.14 4g); none of the base64, JSON or body copies can be zeroed. With the client in the same process,
  13–21 bytes per byte. (At 64 KiB the baseline noise dominates the ratio.)
- **C, decoding.** `Buffer.from(text, "base64")` never throws. A character outside the alphabet is skipped and a dropped
  character shifts the rest: different bytes, no error. Whitespace, missing padding, the URL alphabet and trailing
  garbage decode to the same bytes. A canonical-form check (strict regex, re-encoding equal) refuses every variant but
  the canonical one, but no form check finds a copy that is cut short at a group boundary (part D).
- **E, host to holder** (computed from the code's bounds, not measured; outside MCP, found on the way). A channel answer
  carries the blob as base64 (`VerifyTask.blob`, and the blob of a release request of 4g), and the holder reads at most
  8 MiB of an answer (`MAX_ANSWER_BYTES`, `src/holder/client.ts`). With the blob bound of `clientBlobLimit` and 10 KiB
  for the other fields, the largest document that still fits is **4 620 288 bytes (4.4 MiB)**; `max_document_bytes`
  admits 20 MiB. A larger document can be sealed but, near the bound, never verified or released by a holder.

## Part D: a real MCP client (`stub-server.ts`, `claude -p`)

`stub-server.ts` is a stdio MCP server with `release_document` (a framing text plus one embedded resource, as a
`caller` release would answer) and `create_document` (takes base64 and compares its SHA-256 with `S7_EXPECT_SHA256`);
every call appends one line to `$S7_LOG`, so no result rests on the model's word. Config in a scratch directory:

```json
{"mcpServers":{"s7":{"command":"<repo>/node_modules/.bin/tsx","args":["<repo>/eval/s7-documents-mcp/stub-server.ts"],"env":{"S7_LOG":"<scratch>/s7.log","S7_EXPECT_SHA256":"<sha256 of the document>"}}}}
```

```sh
claude -p --model sonnet --strict-mcp-config --mcp-config mcp.json --allowedTools "mcp__s7__release_document" \
  --output-format json "Call the tool release_document once with media_type text/plain and bytes 2048. …"
claude -p --model sonnet --strict-mcp-config --mcp-config mcp-<n>.json --allowedTools "mcp__s7__create_document" \
  --disallowedTools "Read,Bash,Glob,Grep,Write,Edit" --output-format json \
  "Call the tool create_document once … document_b64 set to exactly the following base64 string …: <base64>"
```

Runs between 12:46 and 12:51 UTC = 13:46 and 13:51 CET:

D1–D3 ran before `markerText` produced exact lengths, hence 2 039 and 1 048 567 bytes for 2 048 and 1 MiB asked; D3 is
marker text sent as `application/octet-stream`.

| Run | Sent | What happened (from `s7.log`, the files and the transcript) |
|---|---|---|
| D1 | `release_document` `text/plain`, 2 039 bytes; Read allowed | the blob did not reach the model; Claude Code wrote it byte for byte to `~/.claude/projects/<cwd>/<session>/tool-results/mcp-s7-blob-<n>.txt` and gave the model `Binary content (text/plain, 2KB) saved to <path>`; the model opened the file with Read, so the content then also stood in the session transcript `<session>.jsonl` |
| D2 | `application/pdf`, 608 bytes (a valid one-page PDF); file tools off | the same placeholder and a `.pdf` file; the model could not read the document |
| D3 | `application/octet-stream`, 1 048 567 bytes; file tools off | the same placeholder and a `.bin` file, byte for byte; no error, no size warning |
| D4 | `create_document`, 1 024 bytes (1 368 base64 characters) | exact (1 462 output tokens) |
| D5 | 12 288 bytes (16 384 characters) | exact (15 797 output tokens) |
| D6 | 40 960 bytes (54 616 characters) | the model sent 272 characters: canonical base64 of 204 bytes, `reencodes_equal: true`; only the hash showed the difference; the model said so afterwards |

Every blob file has mode **0644** in a 0755 directory below `~/.claude/projects` (0700), so other local users cannot
read it, and was still there after the session ended (the D1–D3 files
were checked with `shasum -a 256` against `s7.log`: equal). The `handling: "do-not-store"` of 16.10 and the
`Cache-Control: no-store` of 4g do not reach that client's decision; it stores every blob it receives.

## What follows

The recommendation and the cut of 5g stand in `docs/architecture.md` §16.15 under "5g Documents through MCP".
