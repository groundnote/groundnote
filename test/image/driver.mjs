// Runs inside the groundnote container of test/image/stages-bc.image.test.ts (`docker exec … node
// /test/driver.mjs`), so no port of the dev-token instance leaves the container. Talks to the service
// on loopback the way docs/guide/quickstart.md does with curl: the approval token comes from the
// container's environment, the service token from GN_TOKEN, neither is printed.
//
//   node driver.mjs health
//   node driver.mjs approve <rule-id>=<keyword>=<valid-from> ...   one sign-in, one decision per rule
//   node driver.mjs search <scope> <text>                          prints the SearchResponse
const BASE = "http://127.0.0.1:8794";

async function health() {
  try {
    const res = await fetch(`${BASE}/health`);
    return res.ok ? 0 : 1;
  } catch {
    return 1;
  }
}

async function approve(items) {
  const login = await fetch(`${BASE}/approval/login`, {
    method: "POST",
    redirect: "manual",
    body: new URLSearchParams({ token: process.env.GROUNDNOTE_DEV_APPROVAL_TOKEN ?? "" }),
  });
  const cookie = (login.headers.getSetCookie()[0] ?? "").split(";")[0];
  const results = [{ step: "login", status: login.status }];
  for (const item of items) {
    const [id, keyword, validFrom] = item.split("=");
    const page = await fetch(`${BASE}/approval/rules/${id}`, { headers: { cookie } });
    const csrf = /name="csrf" value="([^"]*)"/.exec(await page.text())?.[1] ?? "";
    const decision = await fetch(`${BASE}/v1/rules/${id}/decision`, {
      method: "POST",
      redirect: "manual",
      headers: { cookie, origin: BASE },
      body: new URLSearchParams({ decision: "confirm", version: "1", csrf, "change.keywords": keyword, "change.valid_from": validFrom }),
    });
    results.push({ step: id, page: page.status, status: decision.status });
  }
  process.stdout.write(`${JSON.stringify(results)}\n`);
  return results.every((r) => r.status === 303) ? 0 : 1;
}

async function search(scope, text) {
  const res = await fetch(`${BASE}/v1/search`, {
    method: "POST",
    headers: { authorization: `Bearer ${process.env.GN_TOKEN ?? ""}`, "content-type": "application/json" },
    body: JSON.stringify({ scopes: [scope], text }),
  });
  process.stdout.write(`${await res.text()}\n`);
  return res.status === 200 ? 0 : 1;
}

const [command, ...args] = process.argv.slice(2);
const run = { health: () => health(), approve: () => approve(args), search: () => search(args[0], args[1]) }[command];
process.exitCode = run === undefined ? 2 : await run();
