import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { listen } from "../../src/http/listen.js";
import { buildExport, EXPORTED_TABLES, exportArchive, exportedTables, NOT_EXPORTED_TABLES, ordinaryTables, sha256Hex } from "../../src/export/export.js";
import { appendOnlyTables } from "../../src/backup/inspect.js";
import { formatInZone, inlineCell, quoteBlock, yamlValue } from "../../src/export/format.js";
import { closeStores, insert, jamieSource, NOW, openStores, ruleRow, tempDir, version } from "../support/db.js";
import { richScope } from "../backup/seed.js";
import { decryptBuffer, hasAgeHeader } from "../../src/keys/age.js";
import { accessApp, AUD, keyedAccessApp, type AppFixture } from "../http/fixture.js";
import { serviceBearer } from "../http/proposal-fixtures.js";

function file(result: ReturnType<typeof buildExport>, name: string): string {
  const found = result.files.find((f) => f.name === name);
  if (found === undefined) throw new Error(`no ${name}`);
  return found.content.toString("utf8");
}

describe("buildExport", () => {
  it("writes INDEX, one file per rule, history.jsonl and a manifest with hashes", () => {
    const { stores, db } = richScope();
    const result = buildExport(db, { zone: "Europe/Berlin", now: NOW });
    expect(result.files.map((f) => f.name)).toEqual(["INDEX.md", "acme-0001.md", "acme-0002.md", "acme-0003.md", "history.jsonl", "manifest.json"]);
    const manifest = JSON.parse(file(result, "manifest.json")) as typeof result.manifest;
    expect(manifest.exported_at).toBe(NOW.toISOString());
    for (const entry of manifest.files) {
      const content = result.files.find((f) => f.name === entry.name)?.content;
      expect(content && sha256Hex(content)).toBe(entry.sha256);
    }
    expect(manifest.files.map((f) => f.name)).not.toContain("manifest.json");
    closeStores(stores);
  });

  it("puts every row of every non-log table into history.jsonl, also tables of later migrations", () => {
    const { stores, db } = richScope();
    const tables = exportedTables(db);
    expect(tables).toEqual(expect.arrayContaining(["meta", "rule", "rule_version", "decision", "source", "source_segment", "source_attachment"]));
    expect(tables.some((t) => NOT_EXPORTED_TABLES.includes(t) || t.includes("_fts"))).toBe(false);
    const all = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map((t) => t.name);
    for (const later of ["entity", "entity_version", "link", "review"]) if (all.includes(later)) expect(tables).toContain(later);
    const result = buildExport(db, { zone: "Europe/Berlin", now: NOW });
    const lines = file(result, "history.jsonl").trim().split("\n").map((l) => JSON.parse(l) as { table: string; row: Record<string, unknown> });
    for (const table of tables) {
      const n = (db.prepare(`SELECT count(*) AS n FROM "${table}"`).get() as { n: number }).n;
      expect(lines.filter((l) => l.table === table)).toHaveLength(n);
      expect(result.manifest.counts[table]).toBe(n);
    }
    expect(lines.filter((l) => l.table === "rule_version").map((l) => [l.row.rule_id, l.row.version])).toEqual([
      ["acme-0001", 1], ["acme-0001", 2], ["acme-0002", 1], ["acme-0002", 2], ["acme-0003", 1],
    ]);
    closeStores(stores);
  });

  it("renders UTC in the frontmatter, the instance zone in the body and rejected rules apart", () => {
    const { stores, db } = richScope();
    const result = buildExport(db, { zone: "Europe/Berlin", now: NOW });
    const rule = file(result, "acme-0001.md");
    expect(rule).toContain('changed_at: "2026-03-14T16:02:11Z"');
    expect(rule).toContain('confirmed_by: "person:2"');
    expect(rule).toContain('source: {"kind":"jamie","id":"jamie:m1","timestamp":"2:00","link":null}');
    expect(rule).toContain("2026-03-14 17:02 CET");
    expect(file(result, "acme-0002.md")).toContain("2026-07-02 10:00 CEST");
    const index = file(result, "INDEX.md");
    const [rules, rejected] = index.split("## Rejected");
    expect(rules).toContain("acme-0001");
    expect(rules).not.toContain("acme-0002");
    expect(rejected).toContain("[acme-0002](acme-0002.md)");
    const injected = file(result, "acme-0003.md");
    expect(injected.split("\n").filter((l) => l === "## History")).toHaveLength(1);
    expect(injected).toContain("> ## History");
    expect(file(result, "acme-0002.md")).toContain("Reason: wrong \\| line ## History");
    closeStores(stores);
  });

  it("produces a tar.gz the system tar extracts to the same files", () => {
    const { stores, db } = richScope();
    const result = buildExport(db, { zone: "Europe/Berlin", now: NOW });
    const dir = tempDir("groundnote-tar-");
    const archive = join(dir, "export.tar.gz");
    execFileSync("sh", ["-c", 'cat > "$1"', "sh", archive], { input: exportArchive(result) });
    mkdirSync(join(dir, "out"));
    execFileSync("tar", ["-xzf", archive, "-C", join(dir, "out")]);
    expect(readdirSync(join(dir, "out", "acme")).sort()).toEqual(result.files.map((f) => f.name).sort());
    for (const f of result.files) expect(readFileSync(join(dir, "out", "acme", f.name))).toEqual(f.content);
    closeStores(stores);
  });

  it("formats instants across the DST change", () => {
    expect(formatInZone("2026-10-25T00:30:00Z", "Europe/Berlin")).toBe("2026-10-25 02:30 CEST");
    expect(formatInZone("2026-10-25T01:30:00Z", "Europe/Berlin")).toBe("2026-10-25 02:30 CET");
  });
});

describe("GET /v1/export/:scope", () => {
  const get = (f: AppFixture, path: string, headers: Record<string, string>): Promise<Response> => Promise.resolve(f.app.request(path, { headers }));

  it("answers an archive encrypted to the scope's key to a person with decide on the approval channel and logs it without content", async () => {
    const f = await keyedAccessApp();
    insert(f.stores.scopes.open("acme"), "source", jamieSource());
    insert(f.stores.scopes.open("acme"), "rule", ruleRow(1));
    insert(f.stores.scopes.open("acme"), "rule_version", version());
    const grant = f.person("anna@example.org", ["acme"], ["read", "decide"]);
    const jwt = await f.sign({ email: "anna@example.org" }, { aud: AUD.approval });
    const response = await get(f, "/v1/export/acme", { "cf-access-jwt-assertion": jwt });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/octet-stream");
    expect(response.headers.get("content-disposition")).toBe('attachment; filename="acme-export-20261105T120000Z.tar.gz.age"');
    const bytes = Buffer.from(await response.arrayBuffer());
    expect(hasAgeHeader(bytes)).toBe(true);
    const loaded = await f.keyDir.load("acme");
    const { plain, keyId } = await decryptBuffer(bytes, loaded.ok ? loaded.identities : []);
    expect(keyId).toBe(f.stores.ops.currentKeyId("acme"));
    expect([plain[0], plain[1]]).toEqual([0x1f, 0x8b]);
    const line = f.logs.map((l) => JSON.parse(l) as Record<string, unknown>).find((l) => l.event === "export");
    expect(line).toMatchObject({ grant: grant.id, scope: "acme", channel: "approval", rules: 1 });
    const rows = f.stores.scopes.open("acme").prepare("SELECT at, grant_id, channel, operation, outcome, cross_scope, refs, terms FROM search_log").all();
    expect(rows).toEqual([
      { at: "2026-11-05T12:00:00.000Z", grant_id: grant.id, channel: "approval", operation: "export", outcome: 200, cross_scope: 0, refs: "[]", terms: null },
    ]);
    f.close();
  });

  it.each([
    ["without GROUNDNOTE_KEY_DIR", async () => {
      const f = await accessApp();
      f.stores.ops.createKey({ scope: "acme", keyId: "k0123456789ab", recipient: "age1ql3z7hjy54pw3hyww5ayyfg7zqgvc7w3j2elw8zmrj2kg5sfn9aqmcac8p" });
      return f;
    }],
    ["without a registered key", async () => {
      const empty = realpathSync(tempDir("groundnote-keys-"));
      return accessApp(["acme"], { keyDir: empty });
    }],
  ])("is 409 key-missing %s, and writes no search_log row", async (_label, make) => {
    const f = await make();
    f.person("anna@example.org", ["acme"], ["read", "decide"]);
    const jwt = await f.sign({ email: "anna@example.org" }, { aud: AUD.approval });
    const response = await get(f, "/v1/export/acme", { "cf-access-jwt-assertion": jwt });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: "key-missing" });
    expect(f.stores.scopes.open("acme").prepare("SELECT count(*) AS n FROM search_log").get()).toEqual({ n: 0 });
    f.close();
  });

  it("is 409 backup-too-large above backup.max_plain_bytes", async () => {
    const backup = { kind: "copy", directory: "/nonexistent", deadman_url: "https://hc.example.org/x", retention_days: 30, max_plain_bytes: 1 };
    const f = await keyedAccessApp(["acme", "beta"], { config: { backup } });
    f.person("anna@example.org", ["acme"], ["read", "decide"]);
    const jwt = await f.sign({ email: "anna@example.org" }, { aud: AUD.approval });
    const response = await get(f, "/v1/export/acme", { "cf-access-jwt-assertion": jwt });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: "backup-too-large" });
    f.close();
  });

  it("writes no search_log row when the export is refused", async () => {
    const f = await accessApp();
    f.person("rita@example.org", ["acme"], ["read"]);
    const jwt = await f.sign({ email: "rita@example.org" }, { aud: AUD.approval });
    expect((await get(f, "/v1/export/acme", { "cf-access-jwt-assertion": jwt })).status).toBe(403);
    expect(f.stores.scopes.open("acme").prepare("SELECT count(*) AS n FROM search_log WHERE operation = 'export'").get()).toEqual({ n: 0 });
    f.close();
  });

  it("refuses services, read-only persons, the api audience, foreign scopes and invalid names", async () => {
    const f = await accessApp();
    serviceBearer(f, ["acme"], ["read"]);
    const service = serviceBearer(f, ["acme"], ["read", "propose"]);
    f.service("robot", ["acme"], ["read"]);
    f.person("rita@example.org", ["acme"], ["read"]);
    f.person("anna@example.org", ["acme"], ["read", "decide"]);
    const as = async (email: string, aud: string = AUD.approval): Promise<Record<string, string>> => ({
      "cf-access-jwt-assertion": await f.sign({ email }, { aud }),
    });
    expect((await get(f, "/v1/export/acme", { authorization: `Bearer ${service.token}` })).status).toBe(401);
    expect((await get(f, "/v1/export/acme", { "cf-access-jwt-assertion": await f.sign({ common_name: "robot" }, { aud: AUD.approval }) })).status).toBe(403);
    expect((await get(f, "/v1/export/acme", await as("rita@example.org"))).status).toBe(403);
    expect((await get(f, "/v1/export/acme", await as("anna@example.org", AUD.api))).status).toBe(401);
    expect((await get(f, "/v1/export/beta", await as("anna@example.org"))).status).toBe(403);
    expect((await get(f, "/v1/export/NOPE", await as("anna@example.org"))).status).toBe(400);
    expect((await f.app.request("/v1/export/acme")).status).toBe(401);
    f.close();
  });
});

describe("GET /v1/export/:scope through the listener's idle timeout (D430)", () => {
  it("answers when building the archive takes longer than the idle timeout", { timeout: 15_000 }, async () => {
    const IDLE_MS = 200;
    const f = await keyedAccessApp();
    onTestFinished(() => {
      f.close();
    });
    const db = f.stores.scopes.open("acme");
    f.person("anna@example.org", ["acme"], ["read", "decide"]);
    const jwt = await f.sign({ email: "anna@example.org" }, { aud: AUD.approval });
    const prepare = db.prepare.bind(db);
    let blocked = false;
    // Stands for a large scope: the first statement of the request blocks longer than the idle time, and the
    // encryption that follows gives the event loop a turn before the first byte.
    vi.spyOn(db, "prepare").mockImplementation((sql: string) => {
      if (!blocked) {
        blocked = true;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, IDLE_MS + 100);
      }
      return prepare(sql);
    });
    const listener = await listen(f.app.fetch, "127.0.0.1", 0, IDLE_MS);
    onTestFinished(() => listener.close());

    const response = await fetch(`http://127.0.0.1:${String(listener.port)}/v1/export/acme`, { headers: { "cf-access-jwt-assertion": jwt } });

    expect(blocked).toBe(true);
    expect(response.status).toBe(200);
    expect(hasAgeHeader(Buffer.from(await response.arrayBuffer()))).toBe(true);
  });
});

describe("export table allowlist", () => {
  it("covers every ordinary table (allow- or deny-listed) and exports only append-only source tables", () => {
    const stores = openStores(tempDir());
    stores.scopes.create("acme");
    const db = stores.scopes.open("acme");
    const unlisted = ordinaryTables(db).filter((t) => !EXPORTED_TABLES.includes(t) && !NOT_EXPORTED_TABLES.includes(t));
    expect(unlisted).toEqual([]);
    expect(EXPORTED_TABLES.filter((t) => NOT_EXPORTED_TABLES.includes(t))).toEqual([]);
    for (const graph of ["entity", "entity_version", "link", "review"]) expect(exportedTables(db)).toContain(graph);
    // D480: a person's attestation and every rejection made in its name must survive an export.
    for (const standing of ["standing_discard_policy", "standing_discard_revocation", "standing_discard_rejection"]) {
      expect(exportedTables(db)).toContain(standing);
    }
    const exported = exportedTables(db);
    expect(exported.filter((t) => !appendOnlyTables(db).includes(t))).toEqual([]);
    expect(exported.filter((t) => /^lex_|_fts|closure/.test(t))).toEqual([]);
    const shadows = (db.prepare("PRAGMA table_list").all() as { name: string; type: string }[]).filter((t) => t.type !== "table");
    expect(shadows.length).toBeGreaterThan(0);
    expect(exported.filter((t) => shadows.some((sh) => sh.name === t))).toEqual([]);
    closeStores(stores);
  });
});

describe("markdown hardening", () => {
  it("normalizes every line terminator and escapes links, tags and cells", () => {
    const hostile = "one\rtwo\u2028## three\u2029four\u0085five ](http://x) <script>alert(1)</script> `code` | cell";
    const block = quoteBlock(hostile);
    expect(block.split("\n")).toHaveLength(5);
    expect(block).not.toMatch(/[\r\u0085\u2028\u2029]/);
    expect(block.split("\n").every((l) => l.startsWith("> "))).toBe(true);
    expect(block).toContain("\\](http://x)");
    expect(block).toContain("\\<script\\>");
    const cell = inlineCell(hostile);
    expect(cell).not.toMatch(/[\n\r\u0085\u2028\u2029]/);
    expect(cell).toContain("\\| cell");
    expect(cell).toContain("\\`code\\`");
    expect(inlineCell("a [b](http://x)")).toBe("a \\[b\\](http://x)");
    expect(yamlValue("x\u2028y")).toBe('"x\\u2028y"');
  });
});
