import { mkdirSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { bearerIdentity } from "../../src/db/ops-store.js";
import { newServiceToken } from "../../src/ops/app.js";
import { NOW, tempDir } from "../support/db.js";
import { accessApp, type AppFixture } from "./fixture.js";

const fixtures: AppFixture[] = [];
afterEach(() => {
  for (const f of fixtures.splice(0)) f.close();
});

const HOUR = 60 * 60 * 1000;

function copyFile(directory: string, file: string, ageHours: number): void {
  const path = join(directory, file);
  writeFileSync(path, "x");
  const at = new Date(NOW.getTime() - ageHours * HOUR);
  utimesSync(path, at, at);
}

async function statusOf(created: string[], prepare: (f: AppFixture, directory: string) => void): Promise<{ text: string; directory: string }> {
  const directory = tempDir("groundnote-copies-");
  mkdirSync(join(directory, "scopes"));
  const f = await accessApp(created, { config: { backup: { kind: "copy", directory, deadman_url: "https://hc.example.org/ping/abc", retention_days: 30, max_plain_bytes: 2 ** 30 } } });
  fixtures.push(f);
  const token = newServiceToken();
  f.stores.ops.createGrant({ kind: "service", auth: "bearer", identity: bearerIdentity(token), scopes: ["acme"], rights: ["read"], label: null });
  prepare(f, directory);
  const response = await f.app.request("/v1/status", { headers: { authorization: `Bearer ${token}` } });
  expect(response.status).toBe(200);
  return { text: await response.text(), directory };
}

function recordRun(f: AppFixture, hoursAgo: number): void {
  const at = new Date(NOW.getTime() - hoursAgo * HOUR).toISOString();
  f.stores.ops.appendBackupRun({ kind: "run", backupKind: "copy", startedAt: at, finishedAt: at, ok: true, result: { ops: { ok: true } } });
  f.stores.ops.recordBackup("acme", at, { keyId: "k0123456789ab", sha256: "0".repeat(64) });
}

describe("GET /v1/status checks (D99)", () => {
  it("is ok for fresh copies and a passed probe, and names no path", async () => {
    const { text, directory } = await statusOf(["acme", "beta"], (f, dir) => {
      recordRun(f, 2);
      copyFile(dir, "ops.sqlite.age", 2);
      copyFile(dir, "scopes/acme.sqlite.age", 2);
      f.stores.ops.recordProbe("acme", { ok: true, result: {}, counts: {}, exported: null });
    });
    expect((JSON.parse(text) as { checks: unknown }).checks).toEqual([
      { id: "backup-age", status: "ok" },
      { id: "restore-probe", status: "ok" },
    ]);
    expect(text).not.toContain(directory);
    expect(text).not.toContain("beta");
    expect((JSON.parse(text) as { quality: unknown }).quality).toEqual([{ scope: "acme", red: [], adoption_paused: false, proactive_paused: false }]);
  });

  it("fails a copy older than 26 h, a missing copy and a never-run probe", async () => {
    const old = await statusOf(["acme"], (f, dir) => {
      recordRun(f, 30);
      copyFile(dir, "ops.sqlite.age", 30);
      copyFile(dir, "scopes/acme.sqlite.age", 30);
    });
    expect((JSON.parse(old.text) as { checks: unknown }).checks).toEqual([
      { id: "backup-age", status: "fail" },
      { id: "restore-probe", status: "fail" },
    ]);
    const missing = await statusOf(["acme"], (f, dir) => {
      recordRun(f, 1);
      copyFile(dir, "ops.sqlite.age", 1);
    });
    expect((JSON.parse(missing.text) as { checks: { status: string }[] }).checks[0]).toEqual({ id: "backup-age", status: "fail" });
  });

  it("counts only the grant's scopes for backup-age, not ops.sqlite (D99)", async () => {
    const { text } = await statusOf(["acme"], (f, dir) => {
      const opsAt = new Date(NOW.getTime() - 50 * HOUR).toISOString();
      f.stores.ops.appendBackupRun({ kind: "run", backupKind: "copy", startedAt: opsAt, finishedAt: opsAt, ok: true, result: { ops: { ok: true } } });
      f.stores.ops.recordBackup("acme", new Date(NOW.getTime() - 2 * HOUR).toISOString(), { keyId: "k0123456789ab", sha256: "0".repeat(64) });
      copyFile(dir, "scopes/acme.sqlite.age", 2);
      f.stores.ops.recordProbe("acme", { ok: true, result: {}, counts: {}, exported: null });
    });
    expect((JSON.parse(text) as { checks: unknown }).checks).toEqual([
      { id: "backup-age", status: "ok" },
      { id: "restore-probe", status: "ok" },
    ]);
  });

  it("fails a failed probe and takes the older of record and copy time", async () => {
    const { text } = await statusOf(["acme"], (f, dir) => {
      recordRun(f, 1);
      copyFile(dir, "ops.sqlite.age", 1);
      copyFile(dir, "scopes/acme.sqlite.age", 40);
      f.stores.ops.recordProbe("acme", { ok: false, result: {}, counts: null, exported: null });
    });
    expect((JSON.parse(text) as { checks: unknown }).checks).toEqual([
      { id: "backup-age", status: "fail" },
      { id: "restore-probe", status: "fail" },
    ]);
  });

  it("looks at the .age copy: a plaintext copy at the old path is no copy", async () => {
    const { text } = await statusOf(["acme"], (f, dir) => {
      recordRun(f, 2);
      f.stores.ops.recordProbe("acme", { ok: true, result: {}, counts: {}, exported: null });
      copyFile(dir, "scopes/acme.sqlite", 2);
    });
    expect(JSON.parse(text)).toMatchObject({ checks: [{ id: "backup-age", status: "fail" }, { id: "restore-probe", status: "ok" }] });
  });

  it("fails a probe that rests on a discarded key, and still names no key and no redaction check", async () => {
    const { text } = await statusOf(["acme"], (f, dir) => {
      recordRun(f, 2);
      copyFile(dir, "scopes/acme.sqlite.age", 2);
      const at = new Date(NOW.getTime() - 3 * HOUR).toISOString();
      f.stores.ops.recordProbe("acme", { ok: true, result: {}, counts: {}, exported: null });
      f.stores.ops.createKey({ scope: "acme", keyId: "k0123456789ab", recipient: `age1${"q".repeat(58)}` });
      f.stores.ops.rotateKey({ scope: "acme", keyId: "k0123456789cd", recipient: `age1${"p".repeat(58)}` });
      f.stores.ops.recordProven("acme", { keyId: "k0123456789ab", at });
      f.stores.ops.discardKey("acme", "k0123456789ab");
    });
    const body = JSON.parse(text) as { checks: { id: string; status: string }[] };
    expect(body.checks).toEqual([{ id: "backup-age", status: "ok" }, { id: "restore-probe", status: "fail" }]);
    expect(text).not.toMatch(/k0123456789|redaction|scope-keys|age1/);
  });
});
