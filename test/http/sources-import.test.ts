import { afterEach, describe, expect, it } from "vitest";
import { accessApp, type AppFixture } from "./fixture.js";
import { serviceBearer } from "./proposal-fixtures.js";

/** docs/feeders.md §16.3: what `sources import` sends. A file names its own message id, so it may add a source or repeat one, never change one. */

const ID = "mail:<echt@example.org>";
const fixtures: AppFixture[] = [];
afterEach(() => {
  for (const f of fixtures.splice(0)) f.close();
});

const mail = (text: string): Record<string, unknown> => ({
  scope: "acme",
  source: { kind: "mail", id: ID, title: "Echt", occurred_at: "2026-03-12T09:00:00Z", sender: "x@example.com", link: null, thread: null },
  text,
  attachments: [],
});

async function setup(): Promise<{ f: AppFixture; post: (token: string, body: unknown, query?: string) => Promise<Response>; owner: string; foreign: string }> {
  const f = await accessApp(["acme"]);
  fixtures.push(f);
  const post = (token: string, body: unknown, query = "?new_version=refuse"): Promise<Response> =>
    Promise.resolve(f.app.request(`/v1/sources${query}`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(body) }));
  return { f, post, owner: serviceBearer(f).token, foreign: serviceBearer(f).token };
}

const versions = (f: AppFixture): unknown => f.stores.scopes.open("acme").prepare("SELECT count(*) AS n FROM source_version").get();

describe("POST /v1/sources?new_version=refuse", () => {
  it("adds a source, skips an identical repeat, and a differing mail under the same id is a collision, not a version 2", async () => {
    const { f, post, owner } = await setup();
    expect((await post(owner, mail("Die echte Mail."))).status).toBe(201);
    const same = await post(owner, mail("Die echte Mail."));
    expect(same.status).toBe(200);
    expect(await same.json()).toMatchObject({ created: false, version: 1 });
    const other = await post(owner, mail("Eine fremde Mail mit derselben Message-ID."));
    expect(other.status).toBe(409);
    expect(await other.json()).toMatchObject({ error: "source-conflict" });
    expect(versions(f)).toEqual({ n: 0 });
    expect(f.logs.some((line) => line.includes('"reason":"new-version-refused"'))).toBe(true);
  });

  it("on a foreign id: the answers of an unknown id, from its own lane", async () => {
    const { f, post, owner, foreign } = await setup();
    await post(owner, mail("Die echte Mail."));
    expect((await post(foreign, mail("Eine Kopie."))).status).toBe(201);
    expect((await post(foreign, mail("Eine Kopie."))).status).toBe(200);
    expect((await post(foreign, mail("Eine andere Kopie."))).status).toBe(409);
    expect(f.stores.scopes.open("acme").prepare("SELECT count(*) AS n FROM source_lane").get()).toEqual({ n: 1 });
  });

  it("without the parameter a changed repeat stays a new version; another value is refused", async () => {
    const { f, post, owner } = await setup();
    await post(owner, mail("Die echte Mail."));
    expect((await post(owner, mail("Korrigiert."), "")).status).toBe(201);
    expect(versions(f)).toEqual({ n: 1 });
    expect((await post(owner, mail("Nochmal."), "?new_version=keep")).status).toBe(400);
  });
});
