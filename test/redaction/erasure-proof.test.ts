import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { probeBackups, type ProbeDeps } from "../../src/backup/probe.js";
import { restoreScope } from "../../src/backup/restore.js";
import { runBackup, type RunDeps } from "../../src/backup/run.js";
import type { RunAnswer } from "../../src/backup/schemas.js";
import { vacuumInto } from "../../src/backup/snapshot.js";
import { openConnection, type Db } from "../../src/db/connection.js";
import { REDACTED_TEXT } from "../../src/db/redaction-columns.js";
import { buildExport } from "../../src/export/export.js";
import { writeEntityFts } from "../../src/graph/fts.js";
import { normalize } from "../../src/graph/normalize.js";
import { findCandidates } from "../../src/graph/resolve.js";
import { csrfToken } from "../../src/auth/csrf.js";
import { decryptBuffer, hasAgeHeader } from "../../src/keys/age.js";
import { INSTANCE_KEY, type KeyDirectory } from "../../src/keys/directory.js";
import { residue } from "../../src/redaction/residue.js";
import { resolveOptions } from "../../src/search/lexical/options.js";
import { AT, CANARY_TARGETS, canaryWord, CITING, ENTITY, filesHolding, fts5Tables, MAIL, RULE, seedCanary, vocabularyHits } from "../support/canary.js";
import { fileSha256 } from "../../src/backup/fetch.js";
import { insert, NOW, tempDir } from "../support/db.js";
import { seal, unseal } from "../support/keys.js";
import { AUD, keyedAccessApp, type AppFixture } from "../http/fixture.js";
import { serviceBearer } from "../http/proposal-fixtures.js";

const ANNA = "anna@example.org";
const PUBLIC_URL = "https://groundnote.example.org";
const SECRET = "AGE-SECRET-KEY-1";
/** Trigrams are off by default; on here, so `lex_tri` holds the canary before and the check after it means something. */
const LEXICAL = resolveOptions({ features: { trigram: true } });

type Fixture = AppFixture & { keyDir: KeyDirectory };

const fixtures: Fixture[] = [];
afterEach(() => {
  for (const f of fixtures.splice(0)) f.close();
});

interface Proof {
  f: Fixture;
  word: string;
  jwt: string;
  directory: string;
  exportDir: string;
  runDeps: RunDeps;
  probeDeps: ProbeDeps;
  redact(target: string): Promise<Response>;
  exported(): Promise<string>;
}

/** The real public app with real backup paths: a copy directory, an export directory and registered keys. */
async function proof(): Promise<Proof> {
  const directory = realpathSync(tempDir("groundnote-copy-"));
  const exportDir = realpathSync(tempDir("groundnote-export-"));
  const backup = { kind: "copy", directory, export_directory: exportDir, deadman_url: "https://hc.example.org/x", retention_days: 30, max_plain_bytes: 2 ** 30 } as const;
  const holder: { deps?: RunDeps } = {};
  const run = (): Promise<RunAnswer> => {
    if (holder.deps === undefined) throw new Error("no deps yet");
    return runBackup(holder.deps);
  };
  const f = await keyedAccessApp(["acme", "beta"], { config: { backup, public_url: PUBLIC_URL, search: { lexical: { features: { trigram: true } } } }, backupRun: run });
  fixtures.push(f);
  const base = { dataDir: f.stores.dataDir, backup, scopes: f.stores.scopes, ops: f.stores.ops, snapshot: vacuumInto, now: () => NOW, keyDir: f.keyDir };
  const runDeps: RunDeps = { ...base, configured: ["acme", "beta"] };
  holder.deps = runDeps;
  const probeDeps: ProbeDeps = { ...base, zone: "Europe/Berlin", runner: () => ({ status: 127, stderr: "not used" }), lexical: LEXICAL };
  f.person(ANNA, ["acme"], ["read", "decide", "redact"]);
  const db = f.stores.scopes.open("acme");
  const word = canaryWord();
  seedCanary(db, word, LEXICAL);
  f.stores.scopes.recordWrite("acme");
  const jwt = await f.sign({ email: ANNA }, { aud: AUD.approval });
  const csrf = csrfToken(String(f.env.GROUNDNOTE_SESSION_SECRET), ANNA);
  const redact = async (target: string): Promise<Response> => {
    const shown = await f.app.request(`/v1/redactions/preview?scope=acme&target=${encodeURIComponent(target)}`, { headers: { "cf-access-jwt-assertion": jwt } });
    expect(shown.status).toBe(200);
    const { preview } = (await shown.json()) as { preview: string };
    return f.app.request("/v1/redactions", {
      method: "POST",
      headers: { "cf-access-jwt-assertion": jwt, "content-type": "application/json", origin: PUBLIC_URL, csrf },
      body: JSON.stringify({ preview, targets: [target], category: "erasure-request", confirm: target }),
    });
  };
  /** `groundnote export`'s route, decrypted with the scope key and untarred by the system tar: the folder. */
  const exported = async (): Promise<string> => {
    const response = await f.app.request("/v1/export/acme", { headers: { "cf-access-jwt-assertion": jwt } });
    expect(response.status).toBe(200);
    const cipher = Buffer.from(await response.arrayBuffer());
    expect(hasAgeHeader(cipher)).toBe(true);
    return untarred(cipher, f.keyDir);
  };
  return { f, word, jwt, directory, exportDir, runDeps, probeDeps, redact, exported };
}

async function untarred(cipher: Buffer, keyDir: KeyDirectory): Promise<string> {
  const loaded = await keyDir.load("acme");
  if (!loaded.ok) throw new Error(loaded.detail);
  const { plain } = await decryptBuffer(cipher, loaded.identities);
  const dir = tempDir("groundnote-untar-");
  writeFileSync(join(dir, "a.tar.gz"), plain);
  mkdirSync(join(dir, "out"));
  execFileSync("tar", ["xzf", join(dir, "a.tar.gz"), "-C", join(dir, "out")]);
  return join(dir, "out");
}

async function redactEverything(p: Proof): Promise<void> {
  for (const target of CANARY_TARGETS) {
    await p.f.lock.idle();
    expect((await p.redact(target)).status).toBe(200);
  }
  await p.f.lock.idle();
}

describe("the required proof (docs/redaction.md section 13)", () => {
  it("before, the canary is everywhere it should be; after, nowhere; an older copy ends without it before it is linked or compared", async () => {
    const p = await proof();
    const { f, word, directory, exportDir } = p;
    const db = f.stores.scopes.open("acme");
    const service = serviceBearer(f, ["acme"]);
    const searched = await f.app.request("/v1/search", { method: "POST", headers: { authorization: `Bearer ${service.token}`, "content-type": "application/json" }, body: JSON.stringify({ scopes: ["acme"], text: word }) });
    expect(searched.status).toBe(200);

    // 1. Before: the positive controls, so a clean scan below means something.
    expect(filesHolding(join(f.stores.dataDir, "scopes"), word).filter((file) => /[/\\]acme\.sqlite(?:-wal)?$/.test(file)).length).toBeGreaterThan(0);
    expect(JSON.stringify(db.prepare("SELECT terms FROM search_log").all())).toContain(word);
    expect(fts5Tables(db).filter((table) => vocabularyHits(db, table, word).length === 0)).toEqual([]);
    expect(fts5Tables(db)).toContain("lex_tri");
    const vectorsOfRule = db.prepare("SELECT count(*) FROM vec_rule WHERE seq = 1").pluck();
    expect(vectorsOfRule.get()).toBe(1);
    expect((await runBackup(p.runDeps)).ok).toBe(true);
    const sealedOlder = join(realpathSync(tempDir("groundnote-older-")), "acme.sqlite.age");
    copyFileSync(join(directory, "scopes", "acme.sqlite.age"), sealedOlder);
    copyFileSync(join(directory, "scopes", "acme.sqlite.age.mac"), `${sealedOlder}.mac`);
    expect(filesHolding(dirname(await unseal(sealedOlder, f.keyDir, "acme")), word).length).toBeGreaterThan(0);
    expect(filesHolding(directory, word)).toEqual([]);
    expect(filesHolding(await p.exported(), word).length).toBeGreaterThan(0);
    const nightlyBefore = await probeBackups(p.probeDeps, ["acme"]);
    expect(nightlyBefore.ok).toBe(true);
    const archiveBefore = nightlyBefore.scopes[0]?.export?.file ?? "";
    expect(filesHolding(await untarred(readFileSync(archiveBefore), f.keyDir), word).length).toBeGreaterThan(0);

    // 2. Redact every target that holds it, through the route.
    await redactEverything(p);

    // 3. After.
    expect(filesHolding(f.stores.dataDir, word)).toEqual([]);
    for (const table of fts5Tables(db)) expect(vocabularyHits(db, table, word), table).toEqual([]);
    expect(vectorsOfRule.get()).toBe(0);
    expect(residue(db)).toEqual([]);
    expect(JSON.stringify(db.prepare("SELECT terms, variants, stages FROM search_log").all())).not.toContain(word);
    expect(f.logs.join("")).not.toContain(word);

    const exported = await p.exported();
    expect(filesHolding(exported, word)).toEqual([]);
    const history = readFileSync(join(exported, "acme", "history.jsonl"), "utf8").split("\n").filter((l) => l !== "");
    expect(history.filter((l) => l.startsWith('{"table":"redaction",'))).toHaveLength(CANARY_TARGETS.length);
    expect(history.some((l) => l.startsWith('{"table":"redaction_seal",'))).toBe(true);

    const fresh = await runBackup(p.runDeps);
    expect(fresh.ok).toBe(true);
    const copy = await unseal(join(directory, "scopes", "acme.sqlite.age"), f.keyDir, "acme");
    expect(filesHolding(dirname(copy), word)).toEqual([]);

    // A redaction deleted every archive, the plaintext-free next one comes with the next probe.
    expect(readdirSync(join(exportDir, "acme"))).toEqual([]);
    const nightly = await probeBackups(p.probeDeps, ["acme"]);
    expect(nightly.ok).toBe(true);
    const archive = nightly.scopes[0]?.export?.file ?? "";
    expect(filesHolding(await untarred(readFileSync(archive), f.keyDir), word)).toEqual([]);

    // 4. An older backup still holds it, and every path that uses it removes it first.
    expect(filesHolding(dirname(await unseal(sealedOlder, f.keyDir, "acme")), word).length).toBeGreaterThan(0);
    const olderDir = realpathSync(tempDir("groundnote-copy-older-"));
    mkdirSync(join(olderDir, "scopes"), { mode: 0o700 });
    copyFileSync(sealedOlder, join(olderDir, "scopes", "acme.sqlite.age"));
    copyFileSync(`${sealedOlder}.mac`, join(olderDir, "scopes", "acme.sqlite.age.mac"));
    const opsPlain = join(olderDir, "ops.sqlite");
    copyFileSync(await unseal(join(directory, "ops.sqlite.age"), f.keyDir, INSTANCE_KEY), opsPlain);
    await seal(opsPlain, f.stores.ops, INSTANCE_KEY);
    const olderExports = realpathSync(tempDir("groundnote-export-older-"));
    const backupOlder = { kind: "copy", directory: olderDir, export_directory: olderExports, deadman_url: "https://hc.example.org/x", retention_days: 30, max_plain_bytes: 2 ** 30 } as const;
    const to = join(tempDir("groundnote-restored-"), "acme.sqlite");
    const report = await restoreScope({ dataDir: f.stores.dataDir, scope: "acme", from: "copy", to, backup: backupOlder, runner: () => ({ status: 127, stderr: "" }), lexical: LEXICAL, identities: await f.keyDir.load("acme"), opsIdentities: await f.keyDir.load(INSTANCE_KEY) });
    expect(report.checks.filter((c) => !c.ok)).toEqual([]);
    expect(report.ok).toBe(true);
    expect(filesHolding(dirname(to), word)).toEqual([]);
    const restored = openConnection(to, { mustExist: true });
    expect(restored.prepare("SELECT count(*) AS n FROM redaction").get()).toEqual({ n: CANARY_TARGETS.length });
    expect(residue(restored)).toEqual([]);
    restored.close();
    // The run after the redaction failed, so this older copy is still the one `backup run` recorded.
    f.stores.ops.recordBackup("acme", NOW.toISOString(), { keyId: f.stores.ops.currentKeyId("acme") ?? "", sha256: await fileSha256(sealedOlder) });
    // The probe removes its restored file: its snapshot of the live file comes right after the restore, so the scan goes there.
    let restoredByProbe: string[] | undefined;
    const scanningSnapshot: typeof vacuumInto = async (source, out) => {
      if (out.endsWith(".live.sqlite")) {
        expect(readdirSync(dirname(out))).toContain("acme.sqlite");
        restoredByProbe = filesHolding(dirname(out), word);
      }
      await vacuumInto(source, out);
    };
    const probed = await probeBackups({ ...p.probeDeps, backup: backupOlder, snapshot: scanningSnapshot }, ["acme"]);
    expect(probed.scopes[0]?.checks.filter((c) => !c.ok)).toEqual([]);
    expect(restoredByProbe).toEqual([]);
    const probeArchive = probed.scopes[0]?.export?.file ?? "";
    expect(probeArchive).not.toBe("");
    expect(filesHolding(await untarred(readFileSync(probeArchive), f.keyDir), word)).toEqual([]);
    expect(probed.scopes[0]?.checks.find((c) => c.check === "tombstones-replayed")?.detail).toBe(`${String(CANARY_TARGETS.length)} replayed`);
    expect(readdirSync(f.stores.dataDir).filter((n) => n.startsWith(".probe-") || n.startsWith(".backup-"))).toEqual([]);

    expect(f.logs.join("")).not.toContain(SECRET);
  }, 60_000);

  it("AC-6: the newest copy holds the canary before the redaction and not after the follow-up run", async () => {
    const p = await proof();
    expect((await runBackup(p.runDeps)).ok).toBe(true);
    const before = await unseal(join(p.directory, "scopes", "acme.sqlite.age"), p.f.keyDir, "acme");
    expect(filesHolding(dirname(before), p.word).length).toBeGreaterThan(0);
    await redactEverything(p);
    expect((await runBackup(p.runDeps)).ok).toBe(true);
    const after = await unseal(join(p.directory, "scopes", "acme.sqlite.age"), p.f.keyDir, "acme");
    expect(filesHolding(dirname(after), p.word)).toEqual([]);
  }, 60_000);

  it("a nightly archive deleted by a redaction: the next one holds no canary", async () => {
    const p = await proof();
    await runBackup(p.runDeps);
    const first = (await probeBackups(p.probeDeps, ["acme"])).scopes[0]?.export?.file ?? "";
    expect(filesHolding(await untarred(readFileSync(first), p.f.keyDir), p.word).length).toBeGreaterThan(0);
    expect((await p.redact(`rule/${RULE}`)).status).toBe(200);
    await p.f.lock.idle();
    expect(readdirSync(join(p.exportDir, "acme"))).toEqual([]);
    await redactEverything({ ...p, redact: (target) => (target === `rule/${RULE}` ? Promise.resolve(new Response(null)) : p.redact(target)) });
    const next = await probeBackups(p.probeDeps, ["acme"]);
    expect(next.ok).toBe(true);
    expect(filesHolding(await untarred(readFileSync(next.scopes[0]?.export?.file ?? ""), p.f.keyDir), p.word)).toEqual([]);
  }, 60_000);
});

describe("a chain of merged duplicates (docs/redaction.md section 2)", () => {
  const entity = (db: Db, seq: number, id: string, name: string): void => {
    insert(db, "entity", { seq, id, scope: "acme", created_at: AT, created_by: "agent" });
    insert(db, "entity_version", { id, version: 1, type: "department", name, aliases: "[]", parent_id: null, status: "unconfirmed", valid_from: "2026-03-12", valid_to: null, evidence: null, change: "create", channel: "mcp", changed_by: "service:1", changed_at: AT, reason: "angelegt" });
    insert(db, "entity_closure", { ancestor_id: id, descendant_id: id, depth: 0 });
    writeEntityFts(db, seq, name, []);
  };
  const merged = (db: Db, seq: number, from: string, to: string, reason: string): void => {
    const id = `acme-l${String(seq).padStart(4, "0")}`;
    insert(db, "link", { follows_proposal: 0, seq, id, from_ref: `entity/${from}`, to_ref: `entity/${to}`, type: "same_as", origin: "proposed", confidence: 0.9, reason, evidence: null, valid_from: AT, valid_to: null, created_at: AT, created_by: "service:1" });
    insert(db, "review", { via: "single", seq: seq + 10, id: `acme-r${String(seq + 10).padStart(4, "0")}`, target: `link/${id}`, verdict: "confirm", decided_by: "person:1", decided_by_identity: "anna@example.org", decided_at: AT, reason: null, new_version: null });
  };

  /** Letters `canaryWord()` never uses, so no trigram is shared with the canary seeded beside it. */
  const chainWord = (): string => Array.from(canaryWord(), (c) => "bdfgmnpbdfgmnpbd"["qzxvjkwy".indexOf(c) + 1] ?? "b").join("");

  it("a tombstone on the survivor with its preselected dependents leaves no name of the chain: byte scan, index, resolve, export", async () => {
    const p = await proof();
    const { f, jwt } = p;
    const db = f.stores.scopes.open("acme");
    const name = chainWord();
    const [a, b] = ["acme-e0002", "acme-e0003"] as const;
    entity(db, 2, a, `Abteilung ${name}`);
    entity(db, 3, b, `Bereich ${name}`);
    merged(db, 2, a, b, `Gleich wie ${name}`);
    merged(db, 3, b, ENTITY, "Gleiche Stelle");
    f.stores.scopes.recordWrite("acme");
    expect(findCandidates(db, normalize(`Abteilung ${name}`)).map((c) => c.id)).toContain(ENTITY);
    expect(vocabularyHits(db, "entity_fts", name).length).toBeGreaterThan(0);
    expect(fts5Tables(db).filter((table) => table !== "entity_fts").flatMap((table) => vocabularyHits(db, table, name))).toEqual([]);
    expect(filesHolding(f.stores.dataDir, name).length).toBeGreaterThan(0);

    const target = `entity/${ENTITY}`;
    const shown = await f.app.request(`/v1/redactions/preview?scope=acme&target=${encodeURIComponent(target)}`, { headers: { "cf-access-jwt-assertion": jwt } });
    expect(shown.status).toBe(200);
    const { preview, dependents } = (await shown.json()) as { preview: string; dependents: { ref: string; preselected: boolean }[] };
    expect(dependents).toEqual(expect.arrayContaining([{ ref: `entity/${a}`, kind: "entity", preselected: true, required: false }, { ref: `entity/${b}`, kind: "entity", preselected: true, required: false }]));
    const targets = [target, ...dependents.filter((d) => d.preselected).map((d) => d.ref)];
    const csrf = csrfToken(String(f.env.GROUNDNOTE_SESSION_SECRET), ANNA);
    const answer = await f.app.request("/v1/redactions", {
      method: "POST",
      headers: { "cf-access-jwt-assertion": jwt, "content-type": "application/json", origin: PUBLIC_URL, csrf },
      body: JSON.stringify({ preview, targets, category: "erasure-request", confirm: target }),
    });
    expect(answer.status).toBe(200);
    await f.lock.idle();

    expect(filesHolding(f.stores.dataDir, name)).toEqual([]);
    for (const table of fts5Tables(db)) expect(vocabularyHits(db, table, name), table).toEqual([]);
    expect(residue(db)).toEqual([]);
    expect(findCandidates(db, normalize(`Abteilung ${name}`))).toEqual([]);
    expect(filesHolding(await p.exported(), name)).toEqual([]);
  }, 60_000);

  it("a merge confirmed between preview and POST makes the preview outdated, so the new duplicate cannot escape", async () => {
    const p = await proof();
    const { f, jwt } = p;
    const db = f.stores.scopes.open("acme");
    entity(db, 2, "acme-e0002", "Spaeter Zusammengefuehrt");
    f.stores.scopes.recordWrite("acme");
    const target = `entity/${ENTITY}`;
    const shown = await f.app.request(`/v1/redactions/preview?scope=acme&target=${encodeURIComponent(target)}`, { headers: { "cf-access-jwt-assertion": jwt } });
    expect(shown.status).toBe(200);
    const { preview, dependents } = (await shown.json()) as { preview: string; dependents: { ref: string; preselected: boolean }[] };
    merged(db, 2, "acme-e0002", ENTITY, "Gleiche Stelle");
    const csrf = csrfToken(String(f.env.GROUNDNOTE_SESSION_SECRET), ANNA);
    const answer = await f.app.request("/v1/redactions", {
      method: "POST",
      headers: { "cf-access-jwt-assertion": jwt, "content-type": "application/json", origin: PUBLIC_URL, csrf },
      body: JSON.stringify({ preview, targets: [target, ...dependents.filter((d) => d.preselected).map((d) => d.ref)], category: "erasure-request", confirm: target }),
    });
    expect(answer.status).toBe(409);
    expect(await answer.json()).toMatchObject({ error: "preview-outdated" });
  }, 60_000);
});

describe("work folders a killed process left in the data dir (docs/redaction.md 4.4)", () => {
  it("a plaintext snapshot in .backup-*, .verify-*, .probe-* and .eval-* is gone after the redaction: byte scan clean", async () => {
    const p = await proof();
    const db = p.f.stores.scopes.open("acme");
    const leftovers = [".backup-killed", ".verify-killed", ".probe-killed", ".eval-killed"].map((name) => join(p.f.stores.dataDir, name));
    for (const [i, dir] of leftovers.entries()) {
      mkdirSync(dir, { mode: 0o700 });
      db.prepare("VACUUM INTO ?").run(join(dir, `${String(i)}.sqlite`));
      expect(filesHolding(dir, p.word).length, dir).toBeGreaterThan(0);
    }
    await redactEverything(p);
    expect(filesHolding(p.f.stores.dataDir, p.word)).toEqual([]);
    expect(readdirSync(p.f.stores.dataDir).filter((n) => /^\.(?:backup|verify|probe|eval)-/.test(n))).toEqual([]);
  }, 60_000);
});

describe("how an export shows redacted content (docs/redaction.md section 8)", () => {
  it("a redacted rule: front matter only, INDEX names date and category; a rule that lost its source keeps the marker as quote", async () => {
    const p = await proof();
    const db = p.f.stores.scopes.open("acme");
    expect((await p.redact(`source/${MAIL}`)).status).toBe(200);
    await p.f.lock.idle();
    expect((await p.redact(`rule/${RULE}`)).status).toBe(200);
    await p.f.lock.idle();
    const result = buildExport(db, { zone: "Europe/Berlin", now: NOW });
    const file = (name: string): string => result.files.find((f) => f.name === name)?.content.toString("utf8") ?? "";
    const redacted = file(`${RULE}.md`);
    expect(redacted.startsWith("---\n")).toBe(true);
    expect(redacted).toMatch(/^id: /m);
    expect(redacted).toMatch(/^version: /m);
    expect(redacted).toMatch(/^status: /m);
    expect(redacted).toMatch(/^redacted: .*erasure-request/m);
    expect(redacted).not.toContain("## ");
    expect(redacted).not.toContain(REDACTED_TEXT);
    expect(redacted.trimEnd().endsWith("---")).toBe(true);
    const lostSource = file(`${CITING}.md`);
    expect(lostSource).toContain("## Statement");
    expect(lostSource).toMatch(/## Quote\n\n> \\?\[redacted, see tombstone\\?\]/);
    expect(lostSource).not.toMatch(/^redacted:/m);
    const index = file("INDEX.md");
    const row = index.split("\n").find((line) => line.startsWith(`| [${RULE}](${RULE}.md) |`));
    expect(row).toContain("| redacted (2026-11-05, erasure-request) |");
    expect(row).not.toContain(p.word);
  });
});
