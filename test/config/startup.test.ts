import { chmodSync, mkdirSync, mkdtempSync, realpathSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { RawEnv } from "../../src/config/env.js";
import { StartupError, type StartupRefusal } from "../../src/config/errors.js";
import { parseConfig } from "../../src/config/file.js";
import { loadStartup, modelDirPermissionProblem } from "../../src/config/startup.js";
import { OpsStore } from "../../src/db/ops-store.js";
import { validConfig } from "../support/config.js";
import { randomSecret } from "../support/secrets.js";

function setup(config: Record<string, unknown>, extra: RawEnv = {}): RawEnv {
  const dir = mkdtempSync(join(tmpdir(), "groundnote-startup-"));
  const configPath = join(dir, "groundnote.json");
  writeFileSync(configPath, JSON.stringify(config));
  return {
    GROUNDNOTE_AUTH_MODE: "cloudflare-access",
    GROUNDNOTE_CONFIG: configPath,
    GROUNDNOTE_DATA_DIR: join(dir, "data"),
    GROUNDNOTE_OPS_TOKEN: randomSecret(),
    GROUNDNOTE_SESSION_SECRET: randomSecret(),
    ...extra,
  };
}

function refusal(raw: RawEnv): StartupRefusal {
  try {
    loadStartup(raw);
  } catch (error) {
    if (error instanceof StartupError) {
      expect(error.message).not.toContain(raw.GROUNDNOTE_OPS_TOKEN);
      expect(error.message).not.toContain(raw.GROUNDNOTE_SESSION_SECRET);
      return error.reason;
    }
    throw error;
  }
  throw new Error("expected loadStartup to refuse");
}

describe("GROUNDNOTE_KEY_DIR (docs/redaction.md section 9)", () => {
  it("is optional: without it the service starts, and only what lets data leave fails closed", () => {
    expect(loadStartup(setup(validConfig())).env.keyDir).toBeUndefined();
  });

  it("must be absolute", () => {
    expect(refusal(setup(validConfig(), { GROUNDNOTE_KEY_DIR: "keys" }))).toBe("key-dir-invalid");
  });

  it("refuses an overlap with the data dir, in either direction, and with backup and export folders", () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), "groundnote-keydir-")));
    const config = (backup: Record<string, unknown>): Record<string, unknown> => ({
      ...validConfig(),
      backup: { kind: "copy", deadman_url: "https://hc.example.org/x", retention_days: 30, directory: join(base, "copies"), ...backup },
    });
    const keys = join(base, "keys");
    const data = { GROUNDNOTE_DATA_DIR: join(base, "data") };
    expect(loadStartup(setup(config({}), { ...data, GROUNDNOTE_KEY_DIR: keys })).env.keyDir).toBe(keys);
    expect(refusal(setup(config({}), { ...data, GROUNDNOTE_KEY_DIR: join(base, "data", "keys") }))).toBe("key-dir-invalid");
    expect(refusal(setup(config({}), { GROUNDNOTE_DATA_DIR: join(keys, "data"), GROUNDNOTE_KEY_DIR: keys }))).toBe("key-dir-invalid");
    expect(refusal(setup(config({ directory: join(keys, "copies") }), { ...data, GROUNDNOTE_KEY_DIR: keys }))).toBe("key-dir-invalid");
    expect(refusal(setup(config({ export_directory: keys }), { ...data, GROUNDNOTE_KEY_DIR: keys }))).toBe("key-dir-invalid");
  });
});

describe("loadStartup", () => {
  it("starts in cloudflare-access mode and creates the data dir", () => {
    const startup = loadStartup(setup(validConfig()));
    expect(startup.config.instance).toBe("example");
    expect(startup.env.authMode).toBe("cloudflare-access");
  });

  it("refuses a configured feeder without its secrets, and hands them over with them", () => {
    const config = { ...validConfig(), feeders: [{ id: "jamie-one", kind: "jamie", key_scope: "me", default_scope: "acme" }] };
    expect(refusal(setup(config))).toBe("feeder-secret-missing");
    const startup = loadStartup({ ...setup(config), GROUNDNOTE_FEEDER_JAMIE_ONE_API_KEY: "key-value", GROUNDNOTE_FEEDER_JAMIE_ONE_WEBHOOK_SECRET: "webhook-secret-value" });
    expect(startup.feederSecrets.get("jamie-one")?.kind).toBe("jamie");
    expect(loadStartup(setup(validConfig())).feederSecrets.size).toBe(0);
  });

  it("refuses a data dir whose ops.sock does not fit sun_path, naming length, limit and the fix", () => {
    const raw = setup(validConfig());
    const dataDir = join(mkdtempSync(join(tmpdir(), "groundnote-startup-")), "d".repeat(120));
    let caught: unknown;
    try {
      loadStartup({ ...raw, GROUNDNOTE_DATA_DIR: dataDir });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(StartupError);
    expect((caught as StartupError).reason).toBe("ops-socket-path-too-long");
    expect((caught as StartupError).message).toMatch(/ops\.sock is \d+ bytes with the terminating null byte, over the 10[48]-byte Unix socket limit on \w+; choose a shorter GROUNDNOTE_DATA_DIR$/);
  });

  it("refuses cloudflare-access mode without access", () => {
    const config = validConfig();
    delete config.access;
    expect(refusal(setup(config))).toBe("access-missing");
  });

  it("refuses cloudflare-access mode with an http public_url", () => {
    expect(refusal(setup({ ...validConfig(), public_url: "http://localhost:8794" }))).toBe(
      "public-url-not-https",
    );
  });

  it("refuses cloudflare-access mode with an http access.team_domain", () => {
    const config = validConfig();
    const access = { ...(config.access as Record<string, unknown>), team_domain: "http://example.cloudflareaccess.com" };
    expect(refusal(setup({ ...config, access }))).toBe("team-domain-not-https");
  });

  it("starts dev-token mode without access and with an http public_url", () => {
    const config: Record<string, unknown> = { ...validConfig(), public_url: "http://127.0.0.1:8794" };
    delete config.access;
    const raw = setup(config, {
      GROUNDNOTE_AUTH_MODE: "dev-token",
      GROUNDNOTE_DEV_MCP_TOKEN: randomSecret(),
      GROUNDNOTE_DEV_APPROVAL_TOKEN: randomSecret(),
      GROUNDNOTE_DEV_IDENTITY: "dev@example.org",
    });
    expect(loadStartup(raw).env.authMode).toBe("dev-token");
  });

  it("refuses a missing config file", () => {
    expect(refusal(setup(validConfig(), { GROUNDNOTE_CONFIG: "/nonexistent/groundnote.json" }))).toBe(
      "config-unreadable",
    );
  });

  it("refuses a data dir that is not writable", () => {
    const raw = setup(validConfig());
    const readOnly = mkdtempSync(join(tmpdir(), "groundnote-ro-"));
    mkdirSync(join(readOnly, "data"));
    chmodSync(join(readOnly, "data"), 0o500);
    expect(refusal({ ...raw, GROUNDNOTE_DATA_DIR: join(readOnly, "data") })).toBe(
      "data-dir-not-writable",
    );
  });

  it("refuses a data dir path that is a file", () => {
    const raw = setup(validConfig());
    expect(refusal({ ...raw, GROUNDNOTE_DATA_DIR: raw.GROUNDNOTE_CONFIG })).toBe("data-dir-not-writable");
  });
});

describe("data dir permissions (threat model F2)", () => {
  function message(raw: RawEnv): string {
    try {
      loadStartup(raw);
    } catch (error) {
      if (error instanceof StartupError) return error.message;
      throw error;
    }
    throw new Error("expected loadStartup to refuse");
  }

  it("creates the data dir 0700 and its SQLite files 0600", () => {
    const raw = setup(validConfig());
    const { env } = loadStartup(raw);
    expect(statSync(env.dataDir).mode & 0o777).toBe(0o700);
    const ops = OpsStore.open(env.dataDir, () => new Date());
    ops.close();
    expect(statSync(join(env.dataDir, "ops.sqlite")).mode & 0o777).toBe(0o600);
  });

  it.each([0o750, 0o705, 0o755, 0o777])("refuses a data dir with mode %o and names path and fix", (mode) => {
    const raw = setup(validConfig());
    const dir = raw.GROUNDNOTE_DATA_DIR ?? "";
    mkdirSync(dir);
    chmodSync(dir, mode);
    expect(refusal(raw)).toBe("data-dir-permissions");
    expect(message(raw)).toContain(`chmod 700 ${dir}`);
  });

  it.each(["ops.sqlite", "ops.sqlite-wal", "scopes/acme.sqlite"])("refuses %s readable by group or others", (name) => {
    const raw = setup(validConfig());
    const dir = raw.GROUNDNOTE_DATA_DIR ?? "";
    mkdirSync(join(dir, "scopes"), { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
    writeFileSync(join(dir, name), "");
    chmodSync(join(dir, name), 0o644);
    expect(refusal(raw)).toBe("data-dir-permissions");
    expect(message(raw)).toContain(`chmod 600 ${join(dir, name)}`);
  });

  it("refuses a scopes dir open to others and ignores non-SQLite files", () => {
    const raw = setup(validConfig());
    const dir = raw.GROUNDNOTE_DATA_DIR ?? "";
    mkdirSync(join(dir, "scopes"), { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
    writeFileSync(join(dir, "notes.txt"), "");
    chmodSync(join(dir, "notes.txt"), 0o644);
    expect(() => loadStartup(raw)).not.toThrow();
    chmodSync(join(dir, "scopes"), 0o755);
    expect(message(raw)).toContain(`chmod 700 ${join(dir, "scopes")}`);
  });
});

describe("loadStartup: stages b and c", () => {
  const typesafe = (reranker: boolean, scopeReranker: boolean, providers: string[]): Record<string, unknown> => ({
    ...validConfig(),
    scopes: [
      { name: "acme", providers_allowed: providers, reranker: scopeReranker },
      { name: "beta", providers_allowed: [] },
    ],
    search: { reranker: { enabled: reranker } },
  });

  it("refuses the start without TYPESAFE_API_KEY when a scope can run c", () => {
    expect(refusal(setup(typesafe(true, true, ["typesafe"])))).toBe("reranker-key-missing");
    expect(refusal(setup(typesafe(true, true, ["typesafe"]), { TYPESAFE_API_KEY: "" }))).toBe("reranker-key-missing");
  });

  it("refuses a TYPESAFE_API_KEY equal to another secret and never prints it", () => {
    const raw = setup(typesafe(true, true, ["typesafe"]));
    const key = raw.GROUNDNOTE_SESSION_SECRET;
    try {
      loadStartup({ ...raw, TYPESAFE_API_KEY: key });
      throw new Error("expected a refusal");
    } catch (error) {
      expect(error).toBeInstanceOf(StartupError);
      expect((error as StartupError).reason).toBe("secrets-equal");
      expect((error as StartupError).message).not.toContain(key);
    }
  });

  it("passes the key on when c can run and ignores it when no scope can", () => {
    expect(loadStartup(setup(typesafe(true, true, ["typesafe"]), { TYPESAFE_API_KEY: "ts-key" })).typesafeApiKey).toBe("ts-key");
    expect(loadStartup(setup(typesafe(false, true, ["typesafe"]), { TYPESAFE_API_KEY: "ts-key" })).typesafeApiKey).toBeNull();
    expect(loadStartup(setup(typesafe(true, false, ["typesafe"]))).typesafeApiKey).toBeNull();
  });

  it("warns, without refusing, when a scope switches the reranker on without allowing typesafe", () => {
    const startup = loadStartup(setup(typesafe(true, true, ["local"])));
    expect(startup.typesafeApiKey).toBeNull();
    expect(startup.warnings).toEqual([{ code: "reranker-not-allowed", message: expect.stringContaining("acme") as unknown }]);
    expect(loadStartup(setup(validConfig())).warnings).toEqual([]);
  });

  it("refuses a model_dir inside the scopes directory", () => {
    const semantic = (dir: string): Record<string, unknown> => ({ ...validConfig(), search: { semantic: { enabled: true, model_dir: dir } } });
    expect(refusal(setup(semantic("scopes/models")))).toBe("config-invalid");
    expect(refusal(setup(semantic("scopes")))).toBe("config-invalid");
    expect(loadStartup(setup(semantic("models"))).config.search.semantic).toMatchObject({ enabled: true });
    expect(loadStartup(setup(semantic("scopes-models"))).config.search.semantic).toMatchObject({ enabled: true });
  });
});

describe("modelDirPermissionProblem (stages-b-c.md §8, threat model F2)", () => {
  function models(): { data: string; dir: string; file: string; config: (dir: string) => ReturnType<typeof parseConfig> } {
    const root = mkdtempSync(join(tmpdir(), "groundnote-models-"));
    const data = join(root, "data");
    mkdirSync(data, { mode: 0o700 });
    const dir = join(root, "models");
    mkdirSync(join(dir, "ibm-granite"), { recursive: true, mode: 0o755 });
    const file = join(dir, "ibm-granite", "model.onnx");
    writeFileSync(file, "x", { mode: 0o644 });
    const config = (modelDir: string) => parseConfig({ ...validConfig(), search: { semantic: { enabled: true, model_dir: modelDir } } });
    return { data, dir, file, config };
  }

  it("accepts a model dir outside the data dir that only its owner can write (readable is fine)", () => {
    const { data, dir, config } = models();
    expect(modelDirPermissionProblem(config(dir), data).problem).toBeNull();
  });

  it("names a group- or world-writable model dir or file below it, without refusing the start", () => {
    const { data, dir, file, config } = models();
    chmodSync(file, 0o666);
    const real = realpathSync(file);
    expect(modelDirPermissionProblem(config(dir), data).problem).toEqual({ reason: "model-dir-writable", detail: `${real} is group- or world-writable; run \`chmod go-w ${real}\`` });
    chmodSync(file, 0o644);
    chmodSync(dir, 0o775);
    expect(modelDirPermissionProblem(config(dir), data).problem?.detail).toMatch(/models is group- or world-writable/);
  });

  it("refuses symlinks inside the model dir and resolves a symlinked model dir to its real path", () => {
    const { data, dir, file, config } = models();
    const outside = join(dir, "..", "elsewhere.onnx");
    writeFileSync(outside, "y", { mode: 0o644 });
    const link = join(dir, "ibm-granite", "tokenizer.json");
    symlinkSync(outside, link);
    const linked = join(realpathSync(dir), "ibm-granite", "tokenizer.json");
    expect(modelDirPermissionProblem(config(dir), data).problem).toEqual({ reason: "model-dir-symlink", detail: `${linked} is a symlink; model files must be real files in the model directory` });
    unlinkSync(link);
    const alias = join(dir, "..", "models-alias");
    symlinkSync(dir, alias);
    expect(modelDirPermissionProblem(config(alias), data)).toEqual({ dir: realpathSync(dir), problem: null });
    chmodSync(file, 0o666);
    expect(modelDirPermissionProblem(config(alias), data).problem?.detail).toBe(`${realpathSync(file)} is group- or world-writable; run \`chmod go-w ${realpathSync(file)}\``);
  });

  it("refuses a parent that other users can write (not sticky)", () => {
    const { data, config } = models();
    const shared = join(data, "..", "shared");
    mkdirSync(join(shared, "models"), { recursive: true, mode: 0o755 });
    chmodSync(shared, 0o777);
    expect(modelDirPermissionProblem(config(join(shared, "models")), data).problem).toEqual({ reason: "model-dir-parent", detail: `parent ${realpathSync(shared)} is writable by other users` });
    chmodSync(shared, 0o1777);
    expect(modelDirPermissionProblem(config(join(shared, "models")), data).problem).toBeNull();
  });

  it.skipIf(process.getuid?.() === 0)("names a model dir owned by another user (root) with its own reason", () => {
    const { data, config } = models();
    expect(modelDirPermissionProblem(config("/usr/share"), data).problem).toEqual({ reason: "model-dir-owner", detail: `${realpathSync("/usr/share")} is not owned by this user` });
  });

  it.skipIf(process.getuid?.() === 0)("reports a directory the walk cannot read (EACCES) as a problem instead of throwing", () => {
    const { data, dir, config } = models();
    const locked = join(dir, "ibm-granite");
    chmodSync(locked, 0o000);
    try {
      expect(modelDirPermissionProblem(config(dir), data).problem).toEqual({ reason: "model-dir-unreadable", detail: `cannot check ${join(realpathSync(dir), "ibm-granite")}: EACCES` });
    } finally {
      chmodSync(locked, 0o755);
    }
  });

  it("leaves a model dir inside the data dir, a missing one and a disabled stage b to the other checks", () => {
    const { data, dir, config } = models();
    const inside = join(data, "models");
    mkdirSync(inside, { mode: 0o777 });
    chmodSync(inside, 0o777);
    expect(modelDirPermissionProblem(config(inside), data).problem).toBeNull();
    expect(modelDirPermissionProblem(config(join(dir, "absent")), data).problem).toBeNull();
    chmodSync(dir, 0o777);
    expect(modelDirPermissionProblem(parseConfig(validConfig()), data).problem).toBeNull();
  });
});
