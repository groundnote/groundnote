import { DEFAULT_OPTIONS } from "../../src/search/lexical/options.js";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type Driver from "better-sqlite3";
import { describe, expect, it, vi } from "vitest";
import { openUntrusted } from "../../src/db/connection.js";
import { macLine, macPath } from "../../src/keys/mac.js";
import { restoreScope } from "../../src/backup/restore.js";
import { encryptFile, generateKey } from "../../src/keys/age.js";
import { openConnection } from "../../src/db/connection.js";
import { closeStores, seededScope, tempDir } from "../support/db.js";
import { richScope } from "../backup/seed.js";

// Every handle type of docs/redaction.md 4.1, read on the real handle just before it closes. The
// worker body runs in this thread with its two inputs mocked, because a thread reports nothing back.

interface SeenHandle {
  path: string;
  readonly: boolean;
  secureDelete: unknown;
  tempStore: unknown;
}

const seen = vi.hoisted(() => ({
  handles: [] as SeenHandle[],
  workerData: { source: "", target: "" },
}));

vi.mock("node:worker_threads", () => ({ parentPort: { postMessage: vi.fn() }, workerData: seen.workerData }));

vi.mock("better-sqlite3", async (importOriginal) => {
  const real = await importOriginal<{ default: typeof Driver }>();
  const Real = real.default;
  const Recording = function (path: string, options?: object) {
    const db = new Real(path, options);
    const close = db.close.bind(db);
    db.close = () => {
      seen.handles.push({
        path,
        readonly: db.readonly,
        secureDelete: db.pragma("secure_delete", { simple: true }),
        tempStore: db.pragma("temp_store", { simple: true }),
      });
      return close();
    };
    return db;
  };
  return { default: Object.assign(Recording, { SqliteError: Real.SqliteError }) };
});

const HARDENED = { secureDelete: 1, tempStore: 2 };

function handlesOf(path: string): SeenHandle[] {
  return seen.handles.filter((h) => h.path === path);
}

describe("storage pragmas on every handle type", () => {
  it("openConnection: scope and ops files", () => {
    const { stores } = richScope();
    const scope = stores.scopes.path("acme");
    const ops = join(stores.dataDir, "ops.sqlite");
    closeStores(stores);
    expect(handlesOf(scope).at(-1)).toMatchObject({ ...HARDENED, readonly: false });
    expect(handlesOf(ops).at(-1)).toMatchObject({ ...HARDENED, readonly: false });

    const direct = join(tempDir(), "direct.sqlite");
    openConnection(direct, { mustExist: false }).close();
    expect(handlesOf(direct)).toMatchObject([{ ...HARDENED, readonly: false }]);
  });

  it("openUntrusted: read-only copies", () => {
    const { stores } = seededScope();
    const path = stores.scopes.path("acme");
    closeStores(stores);
    seen.handles.length = 0;
    openUntrusted(path).close();
    expect(handlesOf(path)).toMatchObject([{ ...HARDENED, readonly: true }]);
  });

  it("readOpsFacts in restore: the read-only ops file", async () => {
    const { stores } = seededScope();
    const { dataDir } = stores;
    const ops = join(dataDir, "ops.sqlite");
    const live = stores.scopes.path("acme");
    closeStores(stores);
    const backup = { kind: "copy" as const, directory: tempDir(), deadman_url: "https://hc.example.org/x", retention_days: 30, max_plain_bytes: 2 ** 30 };
    mkdirSync(join(backup.directory, "scopes"));
    const key = await generateKey();
    const copy = join(backup.directory, "scopes", "acme.sqlite.age");
    await encryptFile(live, copy, key.recipient);
    writeFileSync(macPath(copy), `${await macLine(copy, key)}\n`, { mode: 0o600 });
    seen.handles.length = 0;
    const to = join(tempDir(), "restored.sqlite");
    await restoreScope({ dataDir, scope: "acme", from: "copy", to, backup, runner: () => ({ status: 1, stderr: "" }), lexical: DEFAULT_OPTIONS, identities: { ok: true, identities: [key] } });
    expect(handlesOf(ops)).toMatchObject([{ ...HARDENED, readonly: true }, { ...HARDENED, readonly: true }]);
  });

  it("snapshot-worker: the read-only connection that writes VACUUM INTO", async () => {
    const { stores } = seededScope();
    const source = stores.scopes.path("acme");
    closeStores(stores);
    seen.handles.length = 0;
    seen.workerData.source = source;
    seen.workerData.target = join(tempDir(), "snapshot.sqlite");
    await import("../../src/backup/snapshot-worker.js");
    expect(handlesOf(source)).toMatchObject([{ ...HARDENED, readonly: true }]);
  });

  it("the driver is constructed in exactly the three files that apply them", () => {
    const root = join(import.meta.dirname, "..", "..", "src");
    const files = readdirSync(root, { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".ts"));
    const constructing = files.filter((f) => readFileSync(join(root, f), "utf8").includes("new Database("));
    expect(constructing.sort()).toEqual(["backup/restore.ts", "backup/snapshot-worker.ts", "db/connection.ts"]);
    for (const file of constructing) expect(readFileSync(join(root, file), "utf8")).toContain("applyStoragePragmas(db)");
  });
});
