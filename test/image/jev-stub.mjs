// Stand-in for api.typesafe.ai in test/image/stages-bc.image.test.ts. It runs in a second container
// from the image under test (`--entrypoint node`), reachable as api.typesafe.ai on the test's Docker
// network, with a certificate of a CA made for the run. It answers POST /v1/systemone in the format
// src/search/rerank/jev-client.ts reads and prints one JSON line per request on stdout for the test.
// The relevance question gets scores rising with the position, so the reranked order is the reverse
// of the order the candidates arrived in. The Authorization header is compared, never printed.
import { readFileSync } from "node:fs";
import { createServer } from "node:https";

const [certFile, keyFile] = process.argv.slice(2);
const expected = `Bearer ${process.env.STUB_EXPECTED_KEY ?? ""}`;
/** Tokens the stub reports per request, so the test can check what was booked. */
const USAGE = { input_tokens: 1000, output_tokens: 3 };

function scores(questions) {
  const ids = Object.keys(questions);
  const relevance = ids.filter((id) => typeof questions[id]?.instructions?.rule === "string");
  const answers = {};
  for (const id of ids) {
    const position = relevance.indexOf(id);
    const noul = position < 0 ? 0.9 : 0.4 + (0.5 * (position + 1)) / relevance.length;
    answers[id] = { noul: Math.min(1, noul) };
  }
  return answers;
}

const server = createServer({ cert: readFileSync(certFile), key: readFileSync(keyFile) }, (req, res) => {
  const chunks = [];
  req.on("data", (chunk) => chunks.push(chunk));
  req.on("end", () => {
    const authorized = req.headers.authorization === expected;
    let body;
    try {
      body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
      body = null;
    }
    const questions = body?.questions ?? {};
    const rules = Object.values(questions).map((q) => q?.instructions?.rule ?? null);
    process.stdout.write(`${JSON.stringify({ stub: "jev", method: req.method, path: req.url, authorized, model: body?.model ?? null, rules })}\n`);
    if (req.method !== "POST" || req.url !== "/v1/systemone") {
      res.writeHead(404).end();
      return;
    }
    if (!authorized) {
      res.writeHead(401).end();
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ answers: scores(questions), usage: USAGE }));
  });
});

server.listen(443, "0.0.0.0", () => {
  process.stdout.write(`${JSON.stringify({ stub: "jev", listening: 443 })}\n`);
});
