import { describe, expect, it } from "vitest";
import type { VectorIndexOps } from "../../src/ops/app.js";
import type { CommandIo, OpsCall } from "../../src/ops/cli-io.js";
import { runCommand } from "../../src/ops/cli-run.js";
import { tempDir } from "../support/db.js";
import { opsFixture } from "../support/ops.js";

function fakeIndex(available: boolean): VectorIndexOps & { rebuilt: string[] } {
  const rebuilt: string[] = [];
  return {
    rebuilt,
    model: "granite-embedding-311m-multilingual-r2",
    scopes: ["acme"],
    available: () => available,
    indexer: {
      notify: () => undefined,
      rebuild: (scope) => {
        rebuilt.push(scope);
        return { queued: 3 };
      },
      status: () => ({ total: 3, embedded: 2, otherModel: 1, passages: { total: 0, embedded: 0 }, running: true, lastError: null }),
      stop: () => Promise.resolve(),
    },
  };
}

describe("ops routes of the vector index (stages-b-c.md §10)", () => {
  it("rebuild: 202 for an available scope, 400 unknown, 409 when stage b cannot run there", async () => {
    const index = fakeIndex(true);
    const f = opsFixture({ vectorIndex: index });
    f.stores.scopes.create("acme");
    f.stores.scopes.create("beta");
    const ok = await f.post("/ops/vector-index/acme/rebuild");
    expect(ok.status).toBe(202);
    expect(await ok.json()).toEqual({ scope: "acme", model: "granite-embedding-311m-multilingual-r2", queued: 3 });
    expect(index.rebuilt).toEqual(["acme"]);
    expect((await f.post("/ops/vector-index/nowhere/rebuild")).status).toBe(400);
    const notLocal = await f.post("/ops/vector-index/beta/rebuild");
    expect(notLocal.status).toBe(409);
    expect(await notLocal.json()).toEqual({ error: "semantic-unavailable" });
    const loading = opsFixture({ vectorIndex: fakeIndex(false) });
    loading.stores.scopes.create("acme");
    expect((await loading.post("/ops/vector-index/acme/rebuild")).status).toBe(409);
    const off = opsFixture();
    off.stores.scopes.create("acme");
    expect((await off.post("/ops/vector-index/acme/rebuild")).status).toBe(409);
  });

  it("status lists the created scopes of stage b; empty when it is off; needs the token", async () => {
    const f = opsFixture({ vectorIndex: fakeIndex(true) });
    f.stores.scopes.create("acme");
    const get = (fixture: typeof f, token = fixture.token) => fixture.app.request("/ops/vector-index", { headers: { authorization: `Bearer ${token}` } });
    const res = await get(f);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual([{ scope: "acme", model: "granite-embedding-311m-multilingual-r2", total: 3, embedded: 2, other_model: 1, passages: { total: 0, embedded: 0 }, running: true, last_error: null }]);
    expect(await (await get(opsFixture())).json()).toEqual([]);
    expect((await get(f, "wrong")).status).toBe(401);
  });
});

describe("groundnote vector-index", () => {
  function io(): { io: CommandIo; out: string[]; err: string[] } {
    const out: string[] = [];
    const err: string[] = [];
    return {
      out,
      err,
      io: {
        env: {},
        stdout: (t) => out.push(t),
        stderr: (t) => err.push(t),
        fetch: () => Promise.reject(new Error("not used")),
        runner: () => ({ status: 127, stderr: "not used" }),
        cwd: tempDir("groundnote-cwd-"),
        home: tempDir("groundnote-home-"),
        stdin: { isTTY: false, readAll: () => Promise.resolve(""), readSecret: () => Promise.resolve(""), readLine: () => Promise.resolve("") },
      },
    };
  }

  it("rebuild posts to the scope's route and prints the answer", async () => {
    const calls: [string, unknown, string][] = [];
    const ops: OpsCall = (method, path, body) => {
      calls.push([path, body, method]);
      return Promise.resolve({ status: 202, body: { scope: "acme", model: "granite-embedding-311m-multilingual-r2", queued: 3 } });
    };
    const c = io();
    expect(await runCommand(["vector-index", "rebuild", "--scope", "acme", "--json"], c.io, () => ops)).toBe(0);
    expect(calls).toEqual([["/ops/vector-index/acme/rebuild", {}, "POST"]]);
    expect(JSON.parse(c.out.join(""))).toEqual({ scope: "acme", model: "granite-embedding-311m-multilingual-r2", queued: 3 });
    const refused = io();
    expect(await runCommand(["vector-index", "rebuild", "--scope", "acme"], refused.io, () => () => Promise.resolve({ status: 409, body: { error: "semantic-unavailable" } }))).toBe(1);
    expect(refused.err.join("")).toContain("semantic-unavailable");
  });

  it("status reads with GET and prints one line per scope", async () => {
    const calls: [string, string | undefined][] = [];
    const ops: OpsCall = (method, path) => {
      calls.push([path, method]);
      return Promise.resolve({ status: 200, body: [{ scope: "acme", model: "granite-embedding-311m-multilingual-r2", total: 3, embedded: 2, other_model: 1, running: false, last_error: null }] });
    };
    const c = io();
    expect(await runCommand(["vector-index", "status"], c.io, () => ops)).toBe(0);
    expect(calls).toEqual([["/ops/vector-index", "GET"]]);
    expect(c.err.join("")).toBe("acme granite-embedding-311m-multilingual-r2: 2 of 3 embedded, 1 of another model\n");
  });
});
