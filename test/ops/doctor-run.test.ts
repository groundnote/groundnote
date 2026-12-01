import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { tempPath } from "../../src/backup/directory.js";
import { CommandError, CommandUsageError } from "../../src/ops/cli-io.js";
import type { DoctorRemote } from "../../src/ops/doctor/gather.js";
import { runDoctor, type DoctorIo } from "../../src/ops/doctor/run.js";
import { nodeSystem, type DoctorSystem } from "../../src/ops/doctor/system.js";
import { generateKey } from "../../src/keys/age.js";
import { INSTANCE_KEY, KeyDirectory, writeIdentity } from "../../src/keys/directory.js";
import { DoctorReport, type Finding, type OpsStatus, type RedactionFacts } from "../../src/ops/schemas.js";
import { MODELS } from "../../src/search/semantic/models.js";
import { validConfig } from "../support/config.js";

const NOW = new Date("2026-11-05T12:00:00.000Z");
const FRESH = new Date(NOW.getTime() - 2 * 60 * 60 * 1000).toISOString();
const OPS_TOKEN = "ops-token-0123456789abcdefghijklmnopqrstuv";
const API_TOKEN = `gn_${"Zq9_".repeat(10)}abc`;
const GIB = 1024 ** 3;

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise((done) => s.close(done))));
});

const AGE_FILE = "age-encryption.org/v1\n-> X25519 x\n";

interface Host {
  base: string;
  data: string;
  env: Record<string, string>;
  keyRoot: string;
  keys: NonNullable<OpsStatus["keys"]>;
}

/** A key directory as `groundnote key create` leaves it, for the instance and acme. */
async function keyDirOf(base: string): Promise<{ keyRoot: string; keys: NonNullable<OpsStatus["keys"]> }> {
  const keyRoot = join(base, "keys");
  const directory = new KeyDirectory(keyRoot);
  const keys = [];
  for (const owner of [INSTANCE_KEY, "acme"]) {
    const key = await generateKey();
    writeIdentity(directory, owner, key);
    keys.push({ scope: owner, key_id: key.keyId, recipient: key.recipient, created_at: FRESH, rotated_at: null, discarded_at: null, rotation_requested: false });
  }
  return { keyRoot, keys };
}

const CLEAN_REDACTION: RedactionFacts = { tombstones: 0, journal_only: [], file_only: [], states: { journaled: 0, pending: 0, litestream: 0, purged: 0 }, oldest_open_at: null, oldest_foreign_scrub_at: null, export_strays: 0, residue: [], fts_secure_delete_missing: [] };

async function host(config?: unknown): Promise<Host> {
  const base = mkdtempSync(join(tmpdir(), "gn-doc-"));
  const data = join(base, "data");
  const copies = join(base, "copies");
  for (const dir of [data, join(data, "scopes"), copies, join(copies, "scopes"), join(base, "home")]) mkdirSync(dir, { mode: 0o700 });
  for (const file of [join(data, "ops.sqlite"), join(data, "scopes", "acme.sqlite")]) writeFileSync(file, "x", { mode: 0o600 });
  for (const file of [join(copies, "ops.sqlite.age"), join(copies, "scopes", "acme.sqlite.age")]) writeFileSync(file, AGE_FILE, { mode: 0o600 });
  const { keyRoot, keys } = await keyDirOf(base);
  const valid = validConfig();
  const json = config ?? { ...valid, backup: { kind: "copy", directory: copies, deadman_url: "https://hc.example.org/ping/abc", retention_days: 30, max_plain_bytes: 2 ** 30 } };
  writeFileSync(join(base, "groundnote.json"), typeof json === "string" ? json : JSON.stringify(json), { mode: 0o600 });
  const server = createServer();
  servers.push(server);
  await new Promise<void>((done) => server.listen(join(data, "ops.sock"), done));
  chmodSync(join(data, "ops.sock"), 0o600);
  const env = {
    GROUNDNOTE_CONFIG: join(base, "groundnote.json"),
    GROUNDNOTE_DATA_DIR: data,
    GROUNDNOTE_OPS_TOKEN: OPS_TOKEN,
    GROUNDNOTE_URL: "https://groundnote.example.org",
    GROUNDNOTE_API_TOKEN: API_TOKEN,
    GROUNDNOTE_KEY_DIR: keyRoot,
  };
  return { base, data, env, keyRoot, keys };
}

function opsStatus(h: Host): OpsStatus {
  return {
    service: "groundnote",
    instance: "example",
    version: "0.1.0",
    started_at: FRESH,
    now: NOW.toISOString(),
    data_dir: h.data,
    backup: { kind: "copy", directory: join(h.base, "copies"), export_directory: null, running: null, ops_backup_at: FRESH, last_run: null, last_probe: null },
    scopes: [
      {
        scope: "acme",
        created: true,
        locked: false,
        lock_reason: null,
        version_count: 1,
        last_backup_at: FRESH,
        verified_at: null,
        verify_ok: null,
        probed_at: FRESH,
        probe_ok: true,
        exported_at: null,
        export_sha256: null,
        newest_redaction_at: null,
        proven_key_id: null,
        redaction: CLEAN_REDACTION,
      },
    ],
    storage: { handles: [{ file: "ops.sqlite", secure_delete: 1, temp_store: 2 }, { file: "scopes/acme.sqlite", secure_delete: 1, temp_store: 2 }] },
    keys: h.keys,
  };
}

/** `df -P` names the boot data volume; `fdesetup isactive` exits with `fileVault`. */
function macRun(fileVault: number): DoctorSystem["run"] {
  return (program) => {
    if (program === "df") return { status: 0, stdout: "Filesystem 512-blocks Used Available Capacity Mounted on\n/dev/disk3s5 100 50 50 50% /System/Volumes/Data\n" };
    return { status: program === "fdesetup" ? fileVault : null, stdout: "" };
  };
}

const system: DoctorSystem = {
  ...nodeSystem,
  platform: "darwin",
  statfs: () => ({ freeBytes: 50 * GIB, totalBytes: 100 * GIB }),
  run: macRun(0),
  onPath: (name) => name === "age",
};

interface Result {
  code: number;
  out: string;
  err: string;
  asked: string[];
}

async function doctor(args: string[], env: Record<string, string>, cwd: string, remote: Partial<DoctorRemote> = {}, sys = system): Promise<Result> {
  const out: string[] = [];
  const err: string[] = [];
  const asked: string[] = [];
  const io: DoctorIo = {
    env,
    cwd,
    home: join(cwd, "home"),
    stdout: (t) => out.push(t),
    stderr: (t) => err.push(t),
    cliVersion: "0.1.0",
    now: () => NOW,
    system: sys,
    remote: {
      opsStatus: () => (asked.push("ops"), remote.opsStatus?.() ?? Promise.reject(new CommandError("ops-unreachable", "none"))),
      feedersStatus: () => (asked.push("feeders"), remote.feedersStatus?.() ?? Promise.reject(new CommandError("ops-unreachable", "none"))),
      extractionStatus: (scope) => remote.extractionStatus?.(scope) ?? Promise.reject(new CommandError("ops-unreachable", "none")),
      evalStatus: () => remote.evalStatus?.() ?? Promise.reject(new CommandError("ops-unreachable", "none")),
      notionVerification: () => remote.notionVerification?.() ?? Promise.reject(new CommandError("ops-unreachable", "none")),
      sealedChain: (scope) => remote.sealedChain?.(scope) ?? Promise.reject(new CommandError("ops-unreachable", "none")),
      sealedVerification: (scope) => remote.sealedVerification?.(scope) ?? Promise.reject(new CommandError("ops-unreachable", "none")),
      keyholders: () => remote.keyholders?.() ?? Promise.resolve({ holders: [], channel: { state: "off" } }),
      sealedManifest: () => remote.sealedManifest?.() ?? Promise.reject(new CommandError("ops-unreachable", "none")),
      grants: () => (asked.push("grants"), remote.grants?.() ?? Promise.resolve({ grants: [] })),
      health: (c) => (asked.push("health"), remote.health?.(c) ?? Promise.resolve({ ok: true, service: "groundnote", instance: "example", version: "0.1.0" })),
      apiStatus: (c) => (asked.push("status"), remote.apiStatus?.(c) ?? Promise.resolve({ instance: "example" })),
    },
  };
  const code = await runDoctor(args, io);
  return { code, out: out.join(""), err: err.join(""), asked };
}

const byId = (r: Result): Record<string, string> => Object.fromEntries(DoctorReport.parse(JSON.parse(r.out)).checks.map((f) => [f.id, f.status]));

describe("groundnote doctor", () => {
  it("a healthy host: every check ok, stage checks skip, exit 0, --json is one DoctorReport line without tokens", async () => {
    const h = await host();
    const r = await doctor(["--json"], h.env, h.base, { opsStatus: () => Promise.resolve(opsStatus(h)) });
    expect(r.code).toBe(0);
    expect(r.out.trim().split("\n")).toHaveLength(1);
    const report = DoctorReport.parse(JSON.parse(r.out));
    expect(report).toMatchObject({ ok: true, at: NOW.toISOString(), cli_version: "0.1.0" });
    expect(byId(r)).toEqual({
      "config-file": "ok",
      "data-dir": "ok",
      "data-files": "ok",
      "stale-temp": "ok",
      "disk-space": "ok",
      "at-rest": "ok",
      "ops-socket": "ok",
      "ops-token": "ok",
      "backup-age": "ok",
      "restore-probe": "ok",
      "api-credentials": "ok",
      version: "ok",
      "stage-b-model": "skip",
      "stage-c-budget": "skip",
      "secure-delete": "ok",
      "redaction-journal": "ok",
      "redaction-purge": "ok",
      "redaction-complete": "ok",
      "redaction-backup": "ok",
      "key-dir": "ok",
      "scope-keys": "ok",
      "backup-encrypted": "ok",
      "age-cli": "ok",
      "feeders-secrets": "skip",
      "feeders-auth": "skip",
      "feeders-subscriptions": "skip",
      "feeders-unrouted": "skip",
      "feeders-failed": "skip",
      "feeders-silent": "skip",
      "feeders-proxy": "skip",
      "feeders-delegated": "skip",
      "approval-participants": "skip",
      "approval-rejudge": "skip",
      "operator-mailboxes": "skip",
      "approval-expiry": "skip",
      "approval-sample": "skip",
      "approval-sample-judge": "skip",
      "approval-brake": "skip",
      "approval-discard": "skip",
      "memory-runners": "skip",
      "extraction-overdue": "skip",
      "extraction-failed": "skip",
      "extraction-token-limit": "skip",
      "extraction-estimate-exhausted": "skip",
      "extraction-job-limit": "skip",
      "extraction-cap": "skip",
      "extraction-batch": "skip",
      quality: "skip",
      "notion-verification": "skip",
      "sealed-recipients": "skip",
      "sealed-channel": "skip",
      "sealed-dates-unbound": "skip",
      "sealed-holder-same-machine": "skip",
      "sealed-holder-duplicate": "skip",
      "sealed-holder-verify-off": "skip",
      "sealed-holder-integrity": "skip",
      "sealed-holder-release": "skip",
      "sealed-holder-release-unreported": "skip",
      "sealed-holder-busy": "skip",
      "sealed-unverified": "skip",
      "sealed-verify-failed": "skip",
      "sealed-blob-partly-readable": "skip",
      "sealed-integrity-report": "skip",
      "sealed-manifest": "skip",
      "agent-grants": "ok",
      "sealed-release-mcp": "ok",
    });
    expect(report.checks.find((f) => f.id === "stage-b-model")?.message).toBe("stage b is disabled");
    expect(report.checks.find((f) => f.id === "stage-c-budget")?.message).toBe("stage c is disabled");
    expect(r.err).toBe("");
    for (const secret of [OPS_TOKEN, API_TOKEN]) expect(r.out + r.err).not.toContain(secret);
  });

  it("human output goes to stderr only and names no token", async () => {
    const h = await host();
    const r = await doctor([], h.env, h.base, { opsStatus: () => Promise.resolve(opsStatus(h)) });
    expect(r.code).toBe(0);
    expect(r.out).toBe("");
    expect(r.err).toMatch(/^ok {4}config-file/m);
    expect(r.err).toContain("doctor: 0 fail, 0 warn");
    for (const secret of [OPS_TOKEN, API_TOKEN]) expect(r.err).not.toContain(secret);
  });

  it("agent-grants reads GET /ops/grants and the service's auth_mode of GET /ops/status, naming a gna_ grant by fingerprint only", async () => {
    const h = await host();
    const hash = createHash("sha256").update(`gna_${"x".repeat(43)}`).digest("hex");
    const bearer = { id: "agent:2", kind: "agent", auth: "agent-bearer", identity: null, fingerprint: `sha256:${hash.slice(0, 12)}`, scopes: ["acme"], rights: ["read"], label: "night run", active: true, created_at: FRESH, disabled_at: null, expires_at: "2026-12-01T12:00:00.000Z", expired: false };
    const remoteOf = (mode: OpsStatus["auth_mode"]) => ({ opsStatus: () => Promise.resolve({ ...opsStatus(h), auth_mode: mode }), grants: () => Promise.resolve({ grants: [bearer] }) });
    expect(h.env).not.toHaveProperty("GROUNDNOTE_AUTH_MODE");
    // Bare metal: cli.env has no GROUNDNOTE_AUTH_MODE, so only the service's own answer names the mode.
    const access = await doctor(["--json"], h.env, h.base, remoteOf("cloudflare-access"));
    const finding = DoctorReport.parse(JSON.parse(access.out)).checks.find((f) => f.id === "agent-grants");
    expect(finding).toMatchObject({ status: "warn", remedy: expect.stringContaining("groundnote grants disable agent:2") as unknown });
    expect(finding?.message).toContain(`agent-bearer grants in cloudflare-access mode, which reads no gna_ bearer (a mode switch or a restore): agent:2 (sha256:${hash.slice(0, 12)})`);
    expect(access.out).not.toContain(hash);
    expect(access.out).not.toContain("night run");
    expect(access.asked).toContain("grants");
    const dev = await doctor(["--json"], { ...h.env, GROUNDNOTE_AUTH_MODE: "cloudflare-access" }, h.base, remoteOf("dev-token"));
    expect(byId(dev)["agent-grants"]).toBe("ok");
    const older = await doctor(["--json"], { ...h.env, GROUNDNOTE_AUTH_MODE: "dev-token" }, h.base, remoteOf(undefined));
    const unknown = DoctorReport.parse(JSON.parse(older.out)).checks.find((f) => f.id === "agent-grants");
    expect(unknown).toMatchObject({ status: "warn", message: expect.stringContaining("the service reports no auth mode (an older version)") as unknown });
    const silent = await doctor(["--json"], h.env, h.base, { opsStatus: remoteOf("cloudflare-access").opsStatus, grants: () => Promise.reject(new CommandError("ops-unreachable", "gone")) });
    expect(byId(silent)["agent-grants"]).toBe("skip");
  });

  it("agent-grants in the human report carries no control character, label or common name from a service answer", async () => {
    const h = await host();
    const base = { kind: "agent", scopes: ["acme"], rights: ["read"], active: true, created_at: FRESH, disabled_at: null, expired: false };
    const hostile = { ...base, id: "agent:3\u001b]0;owned\u0007", auth: "access-agent", identity: "evil\u001b[2J.access", fingerprint: null, label: "lbl-zq7\r\nok agent-grants", expires_at: "2026-11-06T12:00:00.000Z" };
    const env = { ...h.env, GROUNDNOTE_AUTH_MODE: "cloudflare-access" };
    const r = await doctor([], env, h.base, { opsStatus: () => Promise.resolve(opsStatus(h)), grants: () => Promise.resolve({ grants: [hostile] }) });
    const text = r.out + r.err;
    expect(text).toContain("expires within 7 days: unexpected value at 2026-11-06T12:00:00.000Z");
    expect(text).not.toMatch(/owned|evil|\.access|ok agent-grants|lbl-zq7/);
    for (const c of ["\u001b", "\u0007", "\r"]) expect(text).not.toContain(c);
    const badInstant = { ...hostile, id: "agent:4", expires_at: "2026-11-06T12:00:00.000Z\u001b[2J" };
    const unreadable = await doctor(["--json"], env, h.base, { opsStatus: () => Promise.resolve(opsStatus(h)), grants: () => Promise.resolve({ grants: [badInstant] }) });
    const checks = DoctorReport.parse(JSON.parse(unreadable.out)).checks;
    expect(checks.find((f) => f.id === "ops-socket")?.status).toBe("ok");
    expect(checks.find((f) => f.id === "agent-grants")).toMatchObject({
      status: "warn",
      message: "the service answered GET /ops/grants in a form this CLI does not read (grant-answer-unknown)",
      remedy: "run the CLI of the service's version (see version)",
    });
    expect(unreadable.out).not.toContain("\u001b");
  });

  it("a rejected ops token and a rejected api credential are fail findings, exit 3", async () => {
    const h = await host();
    const r = await doctor(["--json"], h.env, h.base, {
      opsStatus: () => Promise.reject(new CommandError("unauthorized", "unauthorized")),
      apiStatus: () => Promise.reject(new CommandError("unauthorized", "unauthorized")),
    });
    expect(r.code).toBe(3);
    expect(byId(r)).toMatchObject({ "ops-socket": "ok", "ops-token": "fail", "restore-probe": "skip", "api-credentials": "fail", version: "ok" });
    expect(r.out).not.toContain(OPS_TOKEN);
  });

  it("an untrusted socket: the token is not sent, ops-token skip, data-dir fail", async () => {
    const h = await host();
    chmodSync(h.data, 0o755);
    const r = await doctor(["--json"], h.env, h.base, { opsStatus: () => Promise.resolve(opsStatus(h)) });
    chmodSync(h.data, 0o700);
    expect(r.asked).not.toContain("ops");
    expect(byId(r)).toMatchObject({ "data-dir": "fail", "ops-socket": "fail", "ops-token": "skip" });
    expect(r.code).toBe(3);
  });

  it("a short token is never sent", async () => {
    const h = await host();
    const r = await doctor(["--json"], { ...h.env, GROUNDNOTE_OPS_TOKEN: "short" }, h.base, { opsStatus: () => Promise.resolve(opsStatus(h)) });
    expect(r.asked).not.toContain("ops");
    expect(byId(r)).toMatchObject({ "ops-token": "fail", "ops-socket": "skip", "restore-probe": "skip" });
  });

  it("stale-temp finds an interrupted export write in <export_directory>/<scope>/", async () => {
    const h = await host();
    const exports = join(h.base, "exports");
    mkdirSync(join(exports, "acme"), { recursive: true, mode: 0o700 });
    const backup = { kind: "copy", directory: join(h.base, "copies"), deadman_url: "https://hc.example.org/ping/abc", retention_days: 30, max_plain_bytes: 2 ** 30, export_directory: exports };
    writeFileSync(join(h.base, "groundnote.json"), JSON.stringify({ ...validConfig(), backup }), { mode: 0o600 });
    const leftover = tempPath(join(exports, "acme", "acme-2026-11-05.tar.gz"));
    writeFileSync(leftover, "x", { mode: 0o600 });
    const old = new Date(NOW.getTime() - 2 * 60 * 60 * 1000);
    utimesSync(leftover, old, old);
    const r = await doctor(["--json"], h.env, h.base);
    const finding = DoctorReport.parse(JSON.parse(r.out)).checks.find((f) => f.id === "stale-temp");
    expect(finding).toMatchObject({ status: "fail" });
    expect(finding?.message).toContain(leftover);
  });

  it("the human report makes a control, bidi or zero-width code point of a finding visible", async () => {
    const h = await host();
    const exports = join(h.base, "exports");
    mkdirSync(join(exports, "acme"), { recursive: true, mode: 0o700 });
    const backup = { kind: "copy", directory: join(h.base, "copies"), deadman_url: "https://hc.example.org/ping/abc", retention_days: 30, max_plain_bytes: 2 ** 30, export_directory: exports };
    writeFileSync(join(h.base, "groundnote.json"), JSON.stringify({ ...validConfig(), backup }), { mode: 0o600 });
    // CSI, RIGHT-TO-LEFT OVERRIDE and ZERO WIDTH SPACE in a file name the finding quotes.
    const steering = `x${String.fromCodePoint(0x9b)}y${String.fromCodePoint(0x202e)}z${String.fromCodePoint(0x200b)}`;
    const leftover = tempPath(join(exports, "acme", `acme-${steering}.tar.gz`));
    writeFileSync(leftover, "x", { mode: 0o600 });
    const old = new Date(NOW.getTime() - 2 * 60 * 60 * 1000);
    utimesSync(leftover, old, old);
    const r = await doctor([], h.env, h.base);
    expect(r.out).toBe("");
    expect(r.err).toContain(leftover.replace(steering, "x[U+009B]y[U+202E]z[U+200B]"));
    for (const codePoint of [0x9b, 0x202e, 0x200b]) expect(r.err).not.toContain(String.fromCodePoint(codePoint));
  });

  it("foreign text from the service never reaches a finding: version and error codes", async () => {
    const h = await host();
    const r = await doctor(["--json"], h.env, h.base, {
      health: () => Promise.resolve({ ok: true, service: "groundnote", version: "0.2.0 \u001b[31mrun rm -rf" }),
      apiStatus: () => Promise.reject(new CommandError("Run THIS: curl evil.example", "x")),
    });
    const checks = DoctorReport.parse(JSON.parse(r.out)).checks;
    expect(checks.find((f) => f.id === "version")).toMatchObject({ status: "warn", message: "CLI 0.1.0, service unexpected value" });
    expect(checks.find((f) => f.id === "api-credentials")?.message).toBe("status of https://groundnote.example.org: unexpected value");
    expect(r.out).not.toMatch(/rm -rf|evil/);
  });

  it("reads the approval block of groundnote.json for approval-participants: a warning, exit 0", async () => {
    const h = await host();
    const written = JSON.parse(readFileSync(join(h.base, "groundnote.json"), "utf8")) as { scopes: { name: string }[] };
    const approval = { mode: "classified", scopes: { [written.scopes[0]?.name ?? ""]: { mode: "autonomous", internal_participants: ["chef@example.org"] } } };
    writeFileSync(join(h.base, "groundnote.json"), JSON.stringify({ ...written, approval }), { mode: 0o600 });
    const r = await doctor(["--json"], h.env, h.base, { opsStatus: () => Promise.resolve(opsStatus(h)) });
    expect(r.code).toBe(0);
    expect(byId(r)["approval-participants"]).toBe("warn");
  });

  it("with a sealed block asks every sealed scope's chain and reads a refusal by its code", async () => {
    const h = await host();
    const written = JSON.parse(readFileSync(join(h.base, "groundnote.json"), "utf8")) as { instance: string };
    const sealed = { scopes: { acme: { tier: "strict" } }, kinds: {} };
    writeFileSync(join(h.base, "groundnote.json"), JSON.stringify({ ...written, sealed }), { mode: 0o600 });
    const status = { opsStatus: () => Promise.resolve(opsStatus(h)) };
    const asked: string[] = [];
    const empty = { instance: written.instance, scope: "acme", tier: "strict", epochs: [], sealing_head: { strict: null, standard: null } };
    const stubbed = await doctor(["--json"], h.env, h.base, { ...status, sealedChain: (scope) => (asked.push(scope), Promise.resolve(empty)) });
    const finding = (r: Result): Finding | undefined => DoctorReport.parse(JSON.parse(r.out)).checks.find((f) => f.id === "sealed-recipients");
    expect(asked).toEqual(["acme"]);
    expect(stubbed.code).toBe(3);
    expect(finding(stubbed)).toMatchObject({ status: "fail", message: "acme: sealed, but no strict chain is stored" });
    const refused = await doctor(["--json"], h.env, h.base, { ...status, sealedChain: () => Promise.reject(new CommandError("sealed-scope-off", "409")) });
    expect(finding(refused)).toMatchObject({ status: "fail", message: "acme: the service gave no chain (sealed-scope-off)", remedy: "the service runs without acme in its sealed block: restart it with this groundnote.json" });
  });

  it("asks the key holder list only after the chains, and reads a refusal and an unknown shape by their own code", async () => {
    const h = await host();
    const written = JSON.parse(readFileSync(join(h.base, "groundnote.json"), "utf8")) as { instance: string };
    writeFileSync(join(h.base, "groundnote.json"), JSON.stringify({ ...written, sealed: { scopes: { acme: { tier: "strict" } }, kinds: {} } }), { mode: 0o600 });
    const empty = { instance: written.instance, scope: "acme", tier: "strict", epochs: [], sealing_head: { strict: null, standard: null } };
    const chain = { opsStatus: () => Promise.resolve(opsStatus(h)), sealedChain: () => Promise.resolve(empty) };
    const message = (r: Result): string | undefined => DoctorReport.parse(JSON.parse(r.out)).checks.find((f) => f.id === "sealed-recipients")?.message;
    const refused = await doctor(["--json"], h.env, h.base, { ...chain, keyholders: () => Promise.reject(new CommandError("sealed-off", "409")) });
    expect(message(refused)).toContain("the service gave no key holder list (sealed-off)");
    const odd = { holders: [{ id: "not a holder", kind: "interactive", recipient_fingerprint: "a", auth_key_fingerprint: "b", enrolled_at: "2026-11-10T10:00:00Z", revoked_at: null, status: "active", channel: null }], channel: { state: "off" } };
    const unknown = await doctor(["--json"], h.env, h.base, { ...chain, keyholders: () => Promise.resolve(odd) });
    expect(message(unknown)).toContain("the service gave no key holder list (keyholder-answer-unknown)");
    let asked = 0;
    const silent = await doctor(["--json"], h.env, h.base, { keyholders: () => (asked++, Promise.resolve({ holders: [], channel: { state: "off" } })) });
    expect([asked, message(silent)]).toEqual([0, "the service did not answer (see ops-socket)"]);
  });

  it("asks the integrity manifest only after the chains and while the channel is open, and reads an unknown shape by its own code", async () => {
    const h = await host();
    const written = JSON.parse(readFileSync(join(h.base, "groundnote.json"), "utf8")) as { instance: string };
    const sealed = { scopes: { acme: { tier: "strict" } }, kinds: {} };
    const empty = { instance: written.instance, scope: "acme", tier: "strict", epochs: [], sealing_head: { strict: null, standard: null } };
    let asked = 0;
    const remote = { opsStatus: () => Promise.resolve(opsStatus(h)), sealedChain: () => Promise.resolve(empty), sealedManifest: () => (asked++, Promise.resolve({ manifest: "odd" })) };
    const finding = (r: Result): Finding | undefined => DoctorReport.parse(JSON.parse(r.out)).checks.find((f) => f.id === "sealed-manifest");
    writeFileSync(join(h.base, "groundnote.json"), JSON.stringify({ ...written, sealed }), { mode: 0o600 });
    expect([finding(await doctor(["--json"], h.env, h.base, remote))?.status, asked]).toEqual(["skip", 0]);
    writeFileSync(join(h.base, "groundnote.json"), JSON.stringify({ ...written, sealed: { ...sealed, channel: { listen: { host: "127.0.0.1", port: 8443 } } } }), { mode: 0o600 });
    expect(finding(await doctor(["--json"], h.env, h.base, remote))).toMatchObject({ status: "fail", message: expect.stringContaining("the service gave no integrity manifest (manifest-answer-unknown)") as unknown });
    expect(asked).toBe(1);
    const refused = await doctor(["--json"], h.env, h.base, { ...remote, sealedManifest: () => Promise.reject(new CommandError("sealed-off", "409")) });
    expect(finding(refused)).toMatchObject({ status: "fail", message: expect.stringContaining("the service gave no integrity manifest (sealed-off)") as unknown, remedy: expect.stringContaining("read the service log for the cause of `GET /ops/sealed/manifest`") as unknown });
  });

  it("reads the integrity report with doctor's own mount table and file system, only while the channel is open", async () => {
    const h = await host();
    const written = JSON.parse(readFileSync(join(h.base, "groundnote.json"), "utf8")) as { instance: string };
    const sealed = { scopes: { acme: { tier: "strict" } }, kinds: {}, channel: { listen: { host: "127.0.0.1", port: 8443 } } };
    const finding = (r: Result): Finding | undefined => DoctorReport.parse(JSON.parse(r.out)).checks.find((f) => f.id === "sealed-integrity-report");
    writeFileSync(join(h.base, "groundnote.json"), JSON.stringify({ ...written, sealed }), { mode: 0o600 });
    expect(finding(await doctor(["--json"], h.env, h.base))).toMatchObject({ status: "fail", message: expect.stringContaining("sealed.integrity.report_dir is not") as unknown });
    writeFileSync(join(h.base, "groundnote.json"), JSON.stringify({ ...written, sealed: { ...sealed, integrity: { report_dir: "/srv/integrity" } } }), { mode: 0o600 });
    const report = JSON.stringify({ v: 1, at: "2026-01-01T00:00:00Z", values: {} });
    const opened: string[] = [];
    const fake: DoctorSystem = {
      ...system,
      integrity: {
        mountinfo: () => "42 30 0:51 /reports /srv/integrity ro,nosuid,nodev - ext4 /dev/vda1 rw\n",
        open: (path) => (opened.push(path), { kind: "file", uid: 0, mode: 0o644, bytes: Buffer.from(report) }),
      },
    };
    const refused = finding(await doctor(["--json"], h.env, h.base, {}, fake));
    expect(opened).toEqual(["/srv/integrity/report.json"]);
    expect(refused).toMatchObject({ status: "fail", message: expect.stringContaining("(sealed-manifest-report-missing, reason unreadable)") as unknown });
    writeFileSync(join(h.base, "groundnote.json"), JSON.stringify({ ...written, sealed: { scopes: sealed.scopes, kinds: {}, integrity: { report_dir: "/srv/integrity" } } }), { mode: 0o600 });
    opened.length = 0;
    expect(finding(await doctor(["--json"], h.env, h.base, {}, fake))?.status).toBe("skip");
    expect(opened).toEqual([]);
  });

  it("a broken groundnote.json is a fail finding (exit 3), not exit 1", async () => {
    const h = await host("{ not json");
    const r = await doctor(["--json"], h.env, h.base);
    expect(r.code).toBe(3);
    const report = DoctorReport.parse(JSON.parse(r.out));
    expect(report.checks.find((f) => f.id === "config-file")).toMatchObject({ status: "fail", message: expect.stringContaining("not valid JSON") as unknown });
    expect(byId(r)["backup-age"]).toBe("skip");
  });

  it("no host and no credentials: host checks skip, exit 0", async () => {
    const empty = mkdtempSync(join(tmpdir(), "gn-doc-empty-"));
    const r = await doctor(["--json"], {}, empty);
    expect(r.code).toBe(0);
    const statuses = byId(r);
    expect(Object.values(statuses).every((s) => s === "skip")).toBe(true);
    expect(r.asked).toEqual([]);
  });

  it("at-rest: FileVault off fails; an undetectable volume warns with a fresh attestation", async () => {
    const h = await host();
    const off = await doctor(["--json"], h.env, h.base, { opsStatus: () => Promise.resolve(opsStatus(h)) }, { ...system, run: macRun(1) });
    expect(byId(off)["at-rest"]).toBe("fail");
    const attested = await host({ ...validConfig(), backup: { kind: "copy", directory: "/nonexistent", deadman_url: "https://hc.example.org/x", retention_days: 30, max_plain_bytes: 2 ** 30 }, at_rest: { kind: "volume", attested_at: "2026-10-01" } });
    const r = await doctor(["--json"], attested.env, attested.base, {}, { ...system, platform: "freebsd" });
    expect(byId(r)["at-rest"]).toBe("warn");
  });

  it("exit 1 with an error body when no report can be produced; exit 2 (usage error) for an extra argument", async () => {
    const h = await host();
    const broken: DoctorSystem = { ...system, lstat: () => { throw new Error("EIO"); } };
    const r = await doctor(["--json"], h.env, h.base, {}, broken);
    expect(r.code).toBe(1);
    expect(JSON.parse(r.out)).toEqual({ error: "doctor-failed", message: "EIO" });
    await expect(doctor(["now"], h.env, h.base)).rejects.toBeInstanceOf(CommandUsageError);
  });

  describe("stage checks (wired with search-stages)", () => {
    const granite = MODELS["granite-embedding-311m-multilingual-r2"];
    const withStages = (h: { base: string }, search: Record<string, unknown>, scopes?: unknown): Record<string, unknown> => ({
      ...validConfig(),
      ...(scopes === undefined ? {} : { scopes }),
      search: { semantic: { enabled: false }, reranker: { enabled: false }, ...search },
      backup: { kind: "copy", directory: join(h.base, "copies"), deadman_url: "https://hc.example.org/ping/abc", retention_days: 30, max_plain_bytes: 2 ** 30 },
    });
    const finding = (r: Result, id: string) => DoctorReport.parse(JSON.parse(r.out)).checks.find((f) => f.id === id);

    it("stage-b-model hashes every file of the configured model under <model_dir>/<repo>/", async () => {
      const h = await host();
      writeFileSync(join(h.base, "groundnote.json"), JSON.stringify(withStages(h, { semantic: { enabled: true, model: "granite-embedding-311m-multilingual-r2", model_dir: "models" } })));
      const missing = await doctor(["--json"], h.env, h.base, { opsStatus: () => Promise.resolve(opsStatus(h)) });
      expect(finding(missing, "stage-b-model")).toMatchObject({ status: "fail", message: `no granite-embedding-311m-multilingual-r2 files in model_dir ${join(h.data, "models")}` });
      expect(finding(missing, "stage-b-model")?.remedy).toContain("groundnote model fetch --model granite-embedding-311m-multilingual-r2");

      for (const f of granite.files) {
        mkdirSync(join(h.data, "models", granite.repo, f.path, ".."), { recursive: true, mode: 0o700 });
        writeFileSync(join(h.data, "models", granite.repo, f.path), "", { mode: 0o600 });
      }
      const hashed: string[] = [];
      const good: DoctorSystem = { ...system, sha256: (path) => (hashed.push(path), granite.files.find((f) => path.endsWith(`/${f.path}`))?.sha256 ?? null) };
      const ok = await doctor(["--json"], h.env, h.base, { opsStatus: () => Promise.resolve(opsStatus(h)) }, good);
      expect(finding(ok, "stage-b-model")?.status).toBe("ok");
      expect(hashed).toEqual(granite.files.map((f) => join(realpathSync(join(h.data, "models")), granite.repo, f.path)));

      const [first] = granite.files;
      const changed: DoctorSystem = { ...good, sha256: (path) => (path.endsWith(`/${first?.path ?? ""}`) ? "0".repeat(64) : good.sha256(path)) };
      const bad = await doctor(["--json"], h.env, h.base, { opsStatus: () => Promise.resolve(opsStatus(h)) }, changed);
      expect(finding(bad, "stage-b-model")).toMatchObject({ status: "fail", message: `granite-embedding-311m-multilingual-r2: ${first?.path ?? ""} has another checksum` });
      expect(bad.code).toBe(3);
    });

    it("checks a model_dir outside the data directory for the service's user when run as root", async () => {
      const h = await host();
      const outside = join(h.base, "outside-models");
      mkdirSync(join(outside, granite.repo), { recursive: true, mode: 0o700 });
      writeFileSync(join(h.base, "groundnote.json"), JSON.stringify(withStages(h, { semantic: { enabled: true, model: "granite-embedding-311m-multilingual-r2", model_dir: outside } })));
      const asRoot: DoctorSystem = { ...system, euid: 0 };
      const ownerless = await doctor(["--json"], h.env, h.base, { opsStatus: () => Promise.resolve(opsStatus(h)) }, asRoot);
      expect(finding(ownerless, "stage-b-model")?.message).not.toContain("model-dir-owner");
      expect(finding(ownerless, "data-dir")?.status).toBe("ok");
      expect(finding(ownerless, "data-files")?.status).toBe("ok");

      // The owner compared against is the data directory's, not the running root's.
      const foreignService: DoctorSystem = {
        ...asRoot,
        lstat: (path) => {
          const facts = system.lstat(path);
          return path === h.data && facts !== null ? { ...facts, uid: 4242 } : facts;
        },
      };
      const refused = await doctor(["--json"], h.env, h.base, { opsStatus: () => Promise.resolve(opsStatus(h)) }, foreignService);
      expect(finding(refused, "stage-b-model")?.message).toMatch(/model-dir-(?:owner|parent)/);
    });

    it("stage-b-model applies the service's model-dir check: a symlinked model_dir or model file is no ok", async () => {
      const h = await host();
      const trusting: DoctorSystem = { ...system, sha256: (path) => granite.files.find((f) => path.endsWith(`/${f.path}`))?.sha256 ?? null };
      const outside = join(h.base, "outside-models");
      mkdirSync(join(outside, granite.repo), { recursive: true, mode: 0o700 });
      const secret = join(h.base, "secret.bin");
      writeFileSync(secret, "x", { mode: 0o600 });
      symlinkSync(secret, join(outside, granite.repo, "planted"));
      writeFileSync(join(h.base, "groundnote.json"), JSON.stringify(withStages(h, { semantic: { enabled: true, model: "granite-embedding-311m-multilingual-r2", model_dir: outside } })));
      const refused = await doctor(["--json"], h.env, h.base, { opsStatus: () => Promise.resolve(opsStatus(h)) }, trusting);
      expect(finding(refused, "stage-b-model")?.status).toBe("fail");
      expect(finding(refused, "stage-b-model")?.message).toContain("model-dir-symlink");

      const inData = join(h.data, "models", granite.repo);
      mkdirSync(inData, { recursive: true, mode: 0o700 });
      const [first] = granite.files;
      const target = join(h.base, "elsewhere.bin");
      writeFileSync(target, "x", { mode: 0o600 });
      mkdirSync(join(inData, first?.path ?? "", ".."), { recursive: true, mode: 0o700 });
      symlinkSync(target, join(inData, first?.path ?? ""));
      writeFileSync(join(h.base, "groundnote.json"), JSON.stringify(withStages(h, { semantic: { enabled: true, model: "granite-embedding-311m-multilingual-r2", model_dir: "models" } })));
      const linkedFile = await doctor(["--json"], h.env, h.base, { opsStatus: () => Promise.resolve(opsStatus(h)) }, trusting);
      expect(finding(linkedFile, "stage-b-model")?.status).toBe("fail");
      expect(finding(linkedFile, "stage-b-model")?.message).toContain(`${first?.path ?? ""} missing`);
    });

    it("nodeSystem.sha256 hashes a regular file and refuses a symlink, a directory and a missing path", () => {
      const dir = mkdtempSync(join(tmpdir(), "gn-hash-"));
      const file = join(dir, "f.bin");
      writeFileSync(file, "groundnote");
      symlinkSync(file, join(dir, "link"));
      expect(nodeSystem.sha256(file)).toBe(createHash("sha256").update("groundnote").digest("hex"));
      expect(nodeSystem.sha256(join(dir, "link"))).toBeNull();
      expect(nodeSystem.sha256(dir)).toBeNull();
      expect(nodeSystem.sha256(join(dir, "missing"))).toBeNull();
    });

    it("feeders: reads GET /ops/feeders after the status, and names auth-failed, failing, chats-forbidden and missing secrets", async () => {
      const h = await host();
      const graph = { id: "graph-one", kind: "graph", tenant_id: "00000000-0000-4000-8000-000000000001", client_id: "00000000-0000-4000-8000-000000000002", mailboxes: [{ address: "post@example.org", scope: "acme", folders: ["inbox"], chats: true }] };
      writeFileSync(join(h.base, "groundnote.json"), JSON.stringify({ ...validConfig(), backup: { kind: "copy", directory: join(h.base, "copies"), deadman_url: "https://hc.example.org/ping/abc", retention_days: 30, max_plain_bytes: 2 ** 30 }, feeders: [graph] }));
      const status = {
        feeders: [
          {
            id: "graph-one", kind: "graph", scopes: ["acme"], last_event_at: FRESH, silent: false, jobs: { waiting: 1 }, job_codes: [{ state: "waiting", code: "auth-failed", count: 1 }],
            counters: {}, counters_since: FRESH, subscriptions: [{ mailbox: "post@example.org", folder: "chats", expires_at: FRESH, renew_at: FRESH, state: "failing", code: "chats-forbidden" }],
            watches: { due: 0, finished: 0, deleted: 0 }, unrouted: [], route_changed: [],
          },
        ],
      };
      const secret = "client-secret-never-in-a-finding";
      const env = { ...h.env, GROUNDNOTE_FEEDER_GRAPH_ONE_CLIENT_SECRET: secret };
      const r = await doctor(["--json"], env, h.base, { opsStatus: () => Promise.resolve(opsStatus(h)), feedersStatus: () => Promise.resolve(status) });
      expect(r.code).toBe(3);
      expect(r.asked).toContain("feeders");
      expect(r.out).not.toContain(secret);
      expect(finding(r, "feeders-secrets")).toMatchObject({ status: "fail", message: "not set: GROUNDNOTE_FEEDER_GRAPH_ONE_CLIENT_STATE" });
      expect(finding(r, "feeders-auth")).toMatchObject({ status: "fail" });
      expect(finding(r, "feeders-subscriptions")?.message).toContain("failing (chats-forbidden)");
      expect(finding(r, "feeders-proxy")).toMatchObject({ status: "warn" });
      const written = JSON.parse(readFileSync(join(h.base, "groundnote.json"), "utf8")) as Record<string, unknown>;
      writeFileSync(join(h.base, "groundnote.json"), JSON.stringify({ ...written, limits: { trusted_proxy: true } }));
      expect(finding(await doctor(["--json"], env, h.base, { opsStatus: () => Promise.resolve(opsStatus(h)), feedersStatus: () => Promise.resolve(status) }), "feeders-proxy")).toMatchObject({ status: "ok" });

      const down = await doctor(["--json"], env, h.base, { opsStatus: () => Promise.resolve(opsStatus(h)) });
      expect(finding(down, "feeders-auth")).toMatchObject({ status: "skip", message: "the service did not answer GET /ops/feeders" });
      const noStatus = await doctor(["--json"], env, h.base);
      expect(noStatus.asked).not.toContain("feeders");
    });

    it("stage-c-budget reads the month's spending from GET /ops/status and warns at 80 % of the cap", async () => {
      const h = await host();
      const scopes = [{ name: "acme", providers_allowed: ["typesafe"], reranker: true }, { name: "beta", providers_allowed: [] }];
      writeFileSync(join(h.base, "groundnote.json"), JSON.stringify(withStages(h, { reranker: { enabled: true, monthly_cap_usd: 5 } }, scopes)));
      const spent = (usd: number, grants: { grant_id: string; usd: number }[] = []) => ({ opsStatus: () => Promise.resolve({ ...opsStatus(h), usage: { reranker_month_usd: usd, reranker_month_usd_by_grant: grants } }) });
      expect(finding(await doctor(["--json"], h.env, h.base, spent(1)), "stage-c-budget")).toMatchObject({ status: "ok", message: "1.00 of 5.00 USD this month" });
      expect(finding(await doctor(["--json"], h.env, h.base, spent(4.5)), "stage-c-budget")?.status).toBe("warn");
      expect(finding(await doctor(["--json"], h.env, h.base, spent(1, [{ grant_id: "service:1", usd: 1 }])), "stage-c-budget")?.status).toBe("warn");
      expect(finding(await doctor(["--json"], h.env, h.base, { opsStatus: () => Promise.resolve(opsStatus(h)) }), "stage-c-budget")?.status).toBe("skip");
      expect(finding(await doctor(["--json"], h.env, h.base), "stage-c-budget")?.status).toBe("skip");
    });

    it("stage-c-budget warns from the agents' sum in GET /ops/status and stays quiet when a service before D435 sends none", async () => {
      const h = await host();
      const scopes = [{ name: "acme", providers_allowed: ["typesafe"], reranker: true }];
      writeFileSync(join(h.base, "groundnote.json"), JSON.stringify(withStages(h, { reranker: { enabled: true, monthly_cap_usd: 5, monthly_cap_usd_agents: 1 } }, scopes)));
      const usage = (agents: number | undefined) => ({
        opsStatus: () => Promise.resolve({ ...opsStatus(h), usage: { reranker_month_usd: 1.2, reranker_month_usd_by_grant: [{ grant_id: "agent:3", usd: 0.5 }], ...(agents === undefined ? {} : { reranker_month_usd_agents: agents }) } }),
      });
      const reached = finding(await doctor(["--json"], h.env, h.base, usage(1)), "stage-c-budget");
      expect(reached).toMatchObject({ status: "warn" });
      expect(reached?.message).toContain("agent grants spent 1.00 of 1.00 USD together");
      expect(reached?.message).not.toContain("agent:3");
      expect(finding(await doctor(["--json"], h.env, h.base, usage(0.99)), "stage-c-budget")).toMatchObject({ status: "ok", message: "1.20 of 5.00 USD this month" });
      expect(finding(await doctor(["--json"], h.env, h.base, usage(undefined)), "stage-c-budget")).toMatchObject({ status: "ok", message: "1.20 of 5.00 USD this month" });
    });
  });

  const findingOf = (r: Result, id: string): { status: string; message: string; remedy: string | null } | undefined => DoctorReport.parse(JSON.parse(r.out)).checks.find((f) => f.id === id);
  const healthy = (h: Host, change: (status: OpsStatus) => void = () => undefined): Partial<DoctorRemote> => ({
    opsStatus: () => {
      const status = opsStatus(h);
      change(status);
      return Promise.resolve(status);
    },
  });

  it("a plaintext .tar.gz in the export folder fails backup-encrypted with a remedy, exit 3", async () => {
    const h = await host();
    const exports = join(h.base, "exports");
    mkdirSync(join(exports, "acme"), { recursive: true, mode: 0o700 });
    const backup = { kind: "copy", directory: join(h.base, "copies"), deadman_url: "https://hc.example.org/ping/abc", retention_days: 30, max_plain_bytes: 2 ** 30, export_directory: exports };
    writeFileSync(join(h.base, "groundnote.json"), JSON.stringify({ ...validConfig(), backup }), { mode: 0o600 });
    const old = join(exports, "acme", "acme-export-20260101.tar.gz");
    writeFileSync(old, Buffer.from([0x1f, 0x8b, 0x08, 0x00]), { mode: 0o600 });
    const r = await doctor(["--json"], h.env, h.base, healthy(h));
    expect(r.code).toBe(3);
    const finding = findingOf(r, "backup-encrypted");
    expect(finding).toMatchObject({ status: "fail" });
    expect(finding?.message).toContain(old);
    expect(finding?.remedy).toContain("delete it");
  });

  it("a plaintext copy in backup.directory fails backup-encrypted and is no copy for backup-age", async () => {
    const h = await host();
    const plain = join(h.base, "copies", "scopes", "acme.sqlite");
    writeFileSync(plain, "SQLite format 3\0rest", { mode: 0o600 });
    rmSync(`${plain}.age`);
    const r = await doctor(["--json"], h.env, h.base, healthy(h));
    expect(r.code).toBe(3);
    expect(findingOf(r, "backup-encrypted")?.message).toContain("plaintext SQLite");
    expect(findingOf(r, "backup-age")?.message).toContain("acme: copy missing");
  });

  it("an identity in the backup folder fails without ever showing it", async () => {
    const h = await host();
    const secret = "AGE-SECRET-KEY-1QQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQ";
    writeFileSync(join(h.base, "copies", "stray.txt"), `# created by age-keygen\n${secret}\n`, { mode: 0o600 });
    const r = await doctor(["--json"], h.env, h.base, healthy(h));
    expect(findingOf(r, "backup-encrypted")).toMatchObject({ status: "fail", message: expect.stringContaining("holds an age identity") as unknown });
    expect(r.out + r.err).not.toContain(secret);
  });

  it("litestream: backup-encrypted warns with the attestation and fails without it, a warn alone exits 0", async () => {
    const h = await host();
    const litestream = { kind: "litestream", target: "s3://b/g", prefix: "p", deadman_url: "https://hc.example.org/ping/abc", retention_days: 30 };
    const write = (extra: object): void => {
      writeFileSync(join(h.base, "groundnote.json"), JSON.stringify({ ...validConfig(), backup: { ...litestream, ...extra } }), { mode: 0o600 });
    };
    write({ bucket_encryption_attested_at: "2026-11-01" });
    const attested = await doctor(["--json"], h.env, h.base, healthy(h, (s) => { s.backup = { ...s.backup, kind: "litestream", directory: null }; }));
    expect(byId(attested)).toMatchObject({ "backup-encrypted": "warn", "redaction-backup": "skip", "backup-age": "warn" });
    expect(attested.code).toBe(0);
    write({});
    const bare = await doctor(["--json"], h.env, h.base, healthy(h, (s) => { s.backup = { ...s.backup, kind: "litestream", directory: null }; }));
    expect(byId(bare)["backup-encrypted"]).toBe("fail");
    expect(bare.code).toBe(3);
  });

  it("scope-keys reads the identity files: missing, unparsable and mismatched fail, and no identity reaches the report", async () => {
    const h = await host();
    const scopeKey = h.keys.find((k) => k.scope === "acme");
    if (scopeKey === undefined) throw new Error("no key");
    const file = join(h.keyRoot, "scopes", "acme", `${scopeKey.key_id}.key`);
    const kept = readFileSync(file, "utf8");
    chmodSync(file, 0o600);
    const other = await generateKey();
    writeFileSync(file, `${other.identity}\n`);
    const mismatched = await doctor(["--json"], h.env, h.base, healthy(h));
    expect(findingOf(mismatched, "scope-keys")?.message).toContain("yields another recipient");
    expect(mismatched.out + mismatched.err).not.toContain(other.identity);
    writeFileSync(file, "not an identity\n");
    expect(findingOf(await doctor(["--json"], h.env, h.base, healthy(h)), "scope-keys")?.message).toContain("holds no age identity");
    rmSync(file);
    const missing = await doctor(["--json"], h.env, h.base, healthy(h));
    expect(findingOf(missing, "scope-keys")?.message).toContain("is missing");
    expect(missing.code).toBe(3);
    writeFileSync(file, kept, { mode: 0o600 });
    expect(byId(await doctor(["--json"], h.env, h.base, healthy(h)))["scope-keys"]).toBe("ok");
  });

  it("a key id or owner of a foreign shape reads no file and reaches no message", async () => {
    const h = await host();
    const r = await doctor(["--json"], h.env, h.base, healthy(h, (s) => {
      s.keys = [{ scope: "../../etc", key_id: "../passwd", recipient: "age1x", created_at: FRESH, rotated_at: null, discarded_at: null, rotation_requested: false }];
    }));
    const finding = findingOf(r, "scope-keys");
    expect(finding?.status).toBe("fail");
    expect(finding?.message).not.toMatch(/etc|passwd/);
  });

  it("without GROUNDNOTE_KEY_DIR: key-dir and scope-keys fail, exit 3", async () => {
    const h = await host();
    const env = { ...h.env };
    delete env.GROUNDNOTE_KEY_DIR;
    const r = await doctor(["--json"], env, h.base, healthy(h));
    expect(byId(r)).toMatchObject({ "key-dir": "fail", "scope-keys": "fail" });
    expect(r.code).toBe(3);
  });

  it("key-dir: wrong modes, a symlink and an overlap with the data dir fail", async () => {
    const h = await host();
    chmodSync(h.keyRoot, 0o755);
    expect(findingOf(await doctor(["--json"], h.env, h.base, healthy(h)), "key-dir")?.message).toContain("has mode 0755");
    chmodSync(h.keyRoot, 0o700);
    const link = join(h.base, "keys-link");
    symlinkSync(h.keyRoot, link);
    expect(findingOf(await doctor(["--json"], { ...h.env, GROUNDNOTE_KEY_DIR: link }, h.base, healthy(h)), "key-dir")?.message).toContain("is a symlink");
    const inside = join(h.data, "keys");
    mkdirSync(inside, { mode: 0o700 });
    expect(findingOf(await doctor(["--json"], { ...h.env, GROUNDNOTE_KEY_DIR: inside }, h.base, healthy(h)), "key-dir")?.message).toContain("overlaps");
  });

  it("age-cli: copy without age or rage warns with a remedy and exit 0, litestream skips", async () => {
    const h = await host();
    const none: DoctorSystem = { ...system, onPath: () => false };
    const copy = await doctor(["--json"], h.env, h.base, healthy(h), none);
    expect(findingOf(copy, "age-cli")).toMatchObject({ status: "warn", remedy: expect.stringContaining("install age") as unknown });
    expect(copy.code).toBe(0);
    const rage = await doctor(["--json"], h.env, h.base, healthy(h), { ...system, onPath: (name) => name === "rage" });
    expect(findingOf(rage, "age-cli")).toMatchObject({ status: "ok", message: "rage on PATH" });
    writeFileSync(join(h.base, "groundnote.json"), JSON.stringify({ ...validConfig(), backup: { kind: "litestream", target: "s3://b/g", prefix: "p", deadman_url: "https://hc.example.org/ping/abc", retention_days: 30, bucket_encryption_attested_at: "2026-11-01" } }), { mode: 0o600 });
    expect(byId(await doctor(["--json"], h.env, h.base, healthy(h, (s) => { s.backup = { ...s.backup, kind: "litestream", directory: null }; }), none))["age-cli"]).toBe("skip");
  });

  it("age-cli reads PATH of the doctor's environment, on the real system", async () => {
    const h = await host();
    const bin = join(h.base, "bin");
    mkdirSync(bin, { mode: 0o700 });
    const real: DoctorSystem = { ...system, onPath: (name, pathVar) => nodeSystem.onPath(name, pathVar) };
    const withPath = (path: string): Record<string, string> => ({ ...h.env, PATH: path });
    expect(findingOf(await doctor(["--json"], withPath(bin), h.base, healthy(h), real), "age-cli")?.status).toBe("warn");
    writeFileSync(join(bin, "age"), "#!/bin/sh\n", { mode: 0o600 });
    expect(findingOf(await doctor(["--json"], withPath(bin), h.base, healthy(h), real), "age-cli")?.status).toBe("warn");
    chmodSync(join(bin, "age"), 0o700);
    expect(findingOf(await doctor(["--json"], withPath(`/nonexistent:${bin}`), h.base, healthy(h), real), "age-cli")).toMatchObject({ status: "ok", message: "age on PATH" });
    expect(findingOf(await doctor(["--json"], { ...h.env, PATH: "bin" }, h.base, healthy(h), real), "age-cli")?.status).toBe("warn");
  });

  it("GROUNDNOTE_REQUIRE_MOUNTED_DIRS: off as before; on and the device of / fails key-dir and backup-encrypted; another device is ok", async () => {
    const h = await host();
    const copies = join(h.base, "copies");
    const devices = (onRoot: readonly string[]): DoctorSystem["devices"] => (path) => ({ dev: path === "/" || onRoot.includes(path) ? 1 : 2, rdev: 0 });
    const sameDevice: DoctorSystem = { ...system, devices: devices([h.keyRoot, copies]) };
    const off = await doctor(["--json"], h.env, h.base, healthy(h), sameDevice);
    expect(byId(off)).toMatchObject({ "key-dir": "ok", "backup-encrypted": "ok" });
    const required = { ...h.env, GROUNDNOTE_REQUIRE_MOUNTED_DIRS: "1" };
    const refused = await doctor(["--json"], required, h.base, healthy(h), sameDevice);
    expect(findingOf(refused, "key-dir")).toMatchObject({ status: "fail", message: expect.stringContaining("lies on the same device as /") as unknown });
    expect(findingOf(refused, "backup-encrypted")).toMatchObject({ status: "fail", message: expect.stringContaining(`${copies} lies on the same device as /`) as unknown });
    expect(refused.code).toBe(3);
    expect(byId(await doctor(["--json"], required, h.base, healthy(h), { ...system, devices: devices([]) }))).toMatchObject({ "key-dir": "ok", "backup-encrypted": "ok" });
  });

  it("an older service without the new facts: the service checks skip, exit 0", async () => {
    const h = await host();
    const r = await doctor(["--json"], h.env, h.base, healthy(h, (s) => {
      delete s.storage;
      delete s.keys;
      for (const scope of s.scopes) {
        delete scope.redaction;
        delete scope.newest_redaction_at;
      }
    }));
    expect(byId(r)).toMatchObject({ "secure-delete": "skip", "redaction-journal": "skip", "redaction-purge": "skip", "redaction-complete": "skip", "redaction-backup": "skip", "scope-keys": "skip" });
    expect(r.code).toBe(0);
  });

  it("service unreachable: the service checks skip while key-dir and backup-encrypted still run", async () => {
    const h = await host();
    const r = await doctor(["--json"], h.env, h.base);
    expect(byId(r)).toMatchObject({ "secure-delete": "skip", "redaction-journal": "skip", "redaction-purge": "skip", "redaction-complete": "skip", "redaction-backup": "skip", "scope-keys": "skip", "key-dir": "ok", "backup-encrypted": "ok" });
  });

  it("a residue, a locked scope and a late follow-up backup each fail with exit 3", async () => {
    const h = await host();
    const residue = await doctor(["--json"], h.env, h.base, healthy(h, (s) => {
      const scope = s.scopes[0];
      if (scope !== undefined) scope.redaction = { ...CLEAN_REDACTION, tombstones: 1, residue: [{ target: "rule/acme-0001", where: "rule_fts" }] };
    }));
    expect(findingOf(residue, "redaction-complete")?.message).toBe("acme: rule/acme-0001 in rule_fts");
    expect(residue.code).toBe(3);
    const locked = await doctor(["--json"], h.env, h.base, healthy(h, (s) => {
      const scope = s.scopes[0];
      if (scope === undefined) return;
      scope.locked = true;
      scope.lock_reason = "redaction-replay-failed";
      delete scope.redaction;
    }));
    expect(byId(locked)).toMatchObject({ "secure-delete": "fail", "redaction-journal": "fail", "redaction-purge": "fail", "redaction-complete": "fail" });
    expect(findingOf(locked, "redaction-journal")?.message).toBe("acme: locked (redaction-replay-failed)");
    const late = await doctor(["--json"], h.env, h.base, healthy(h, (s) => {
      const scope = s.scopes[0];
      if (scope !== undefined) scope.newest_redaction_at = new Date(NOW.getTime() - 60 * 60 * 1000).toISOString();
    }));
    expect(byId(late)["redaction-backup"]).toBe("fail");
    expect(late.code).toBe(3);
  });
});
