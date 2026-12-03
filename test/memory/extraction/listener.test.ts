import { afterEach, describe, expect, it } from "vitest";
import type { SourceVersionStored, WriteConnection } from "../../../src/contracts/ports.js";
import type { Db } from "../../../src/db/connection.js";
import { ExtractionListener } from "../../../src/extraction/listener.js";
import { sourceVersionListenerContract } from "../../fixtures/contracts/conformance.js";
import { insert, jamieSource } from "../../support/db.js";
import { settingsWith, world, type World } from "./setup.js";

const worlds: World[] = [];
afterEach(() => {
  for (const w of worlds.splice(0)) w.close();
});

/** Each scope is its own file; the contract hands one connection, so this one routes by the scope parameter. */
function routed(dbs: Readonly<Record<string, Db>>): WriteConnection {
  return {
    prepare: (sql) => ({
      run: (...params) => {
        const db = dbs[String(params[0])];
        if (db === undefined) throw new Error("unknown scope");
        return db.prepare(sql).run(...params);
      },
    }),
  };
}

function jobsOf(dbs: Readonly<Record<string, Db>>): SourceVersionStored[] {
  return Object.entries(dbs).flatMap(([scope, db]) =>
    (db.prepare("SELECT source_id, source_version, outcome FROM extraction_job ORDER BY seq").all() as { source_id: string; source_version: number; outcome: string | null }[]).map((r) => ({
      scope,
      source_id: r.source_id,
      version: r.source_version,
      extract: !(r.outcome?.includes("connector-extract-off") ?? false),
    })),
  );
}

sourceVersionListenerContract(() => {
  const w = world(settingsWith({}, ["anthropic"]));
  worlds.push(w);
  const dbs = { acme: w.db, beta: w.stores.scopes.open("beta") };
  for (const db of Object.values(dbs)) {
    insert(db, "source", jamieSource({ id: "mail:<m1@example.org>", kind: "mail", excerpt: "Hallo", thread: "mail:<m1@example.org>" }));
    insert(db, "source", jamieSource({ id: "mail:<m2@example.org>", kind: "mail", excerpt: "Hallo", thread: "mail:<m2@example.org>" }));
  }
  return { listener: new ExtractionListener(w.settings, () => w.now.at), tx: routed(dbs), jobs: () => jobsOf(dbs) };
});

describe("ExtractionListener", () => {
  it("numbers jobs per scope and writes nothing but the job", () => {
    const w = world();
    worlds.push(w);
    insert(w.db, "source", jamieSource());
    const listener = new ExtractionListener(w.settings, () => w.now.at);
    listener.stored(w.db, { scope: "acme", source_id: "jamie:m1", version: 1, extract: true });
    expect(w.db.prepare("SELECT id, state, attempts FROM extraction_job").all()).toEqual([{ id: "acme-j0001", state: "queued", attempts: 0 }]);
  });

  it("reports no queued job where the scope does not allow the provider or no profile exists", () => {
    const refused = world(settingsWith({}, []));
    const off = world(settingsWith({ extraction: { enabled: false } }));
    worlds.push(refused, off);
    for (const w of [refused, off]) insert(w.db, "source", jamieSource());
    const event = { scope: "acme", source_id: "jamie:m1", version: 1, extract: true };
    expect(new ExtractionListener(refused.settings, () => refused.now.at).stored(refused.db, event)).toBe(false);
    expect(refused.db.prepare("SELECT state FROM extraction_job").all()).toEqual([{ state: "skipped" }]);
    expect(new ExtractionListener(off.settings, () => off.now.at).stored(off.db, event)).toBe(false);
    expect(off.db.prepare("SELECT count(*) AS n FROM extraction_job").get()).toEqual({ n: 0 });
  });

  it("rolls back with the writer's transaction: a version and its job exist together or not at all", () => {
    const w = world();
    worlds.push(w);
    const listener = new ExtractionListener(w.settings, () => w.now.at);
    expect(() =>
      w.db.transaction(() => {
        insert(w.db, "source", jamieSource());
        listener.stored(w.db, { scope: "acme", source_id: "jamie:m1", version: 1, extract: true });
        throw new Error("writer failed");
      })(),
    ).toThrow("writer failed");
    expect(w.db.prepare("SELECT count(*) AS n FROM extraction_job").get()).toEqual({ n: 0 });
  });
});
