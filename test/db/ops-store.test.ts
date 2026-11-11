import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { UnknownSchemaVersionError } from "../../src/db/migrate.js";
import { bearerIdentity, OpsStore, type NewGrant } from "../../src/db/ops-store.js";
import { generateKey } from "../../src/keys/age.js";
import { NOW, tempDir } from "../support/db.js";

const opened: OpsStore[] = [];

function open(dir = tempDir()): OpsStore {
  const ops = OpsStore.open(dir, () => NOW);
  opened.push(ops);
  return ops;
}

afterEach(() => {
  for (const ops of opened.splice(0)) ops.close();
});

const person = {
  kind: "person" as const,
  auth: "email" as const,
  identity: "p@example.org",
  scopes: ["beta", "acme", "acme"],
  rights: ["decide" as const, "read" as const, "read" as const],
  label: null,
};

describe("OpsStore grants", () => {
  it("assigns <kind>:<seq> ids and stores canonical scopes and rights", () => {
    const ops = open();
    const p = ops.createGrant(person);
    expect(p).toMatchObject({ id: "person:1", scopes: ["acme", "beta"], rights: ["read", "decide"], active: true });
    const s = ops.createGrant({
      kind: "service",
      auth: "bearer",
      identity: bearerIdentity("gn_example"),
      scopes: ["acme"],
      rights: ["propose", "read"],
      label: "feeder",
    });
    expect(s).toMatchObject({ id: "service:2", rights: ["read", "propose"], label: "feeder" });
    expect(ops.findActiveGrant("bearer", bearerIdentity("gn_example"))?.id).toBe("service:2");
  });

  it("aborts decide on a service grant", () => {
    const ops = open();
    expect(() =>
      ops.createGrant({ kind: "service", auth: "access-service", identity: "cn", scopes: ["acme"], rights: ["decide"], label: null }),
    ).toThrow(/CHECK constraint/);
  });

  it("aborts a person grant with a non-email auth", () => {
    const ops = open();
    expect(() =>
      ops.db
        .prepare(
          `INSERT INTO grant (seq, id, kind, auth, identity, scopes, rights, label, active, created_at)
           VALUES (1, 'person:1', 'person', 'bearer', 'x', '["acme"]', '["read"]', NULL, 1, 'now')`,
        )
        .run(),
    ).toThrow(/CHECK constraint/);
  });

  it("allows one active grant per identity", () => {
    const ops = open();
    ops.createGrant(person);
    expect(() => ops.createGrant(person)).toThrow(/UNIQUE constraint/);
    ops.disableGrant("person:1");
    expect(ops.createGrant(person).id).toBe("person:2");
  });

  it("aborts every grant update other than disable, and deletes", () => {
    const ops = open();
    ops.createGrant(person);
    for (const change of ["scopes = '[\"acme\",\"gamma\"]'", "rights = '[\"read\"]'", "label = 'x'", "identity = 'q@example.org'"]) {
      expect(() => ops.db.prepare(`UPDATE grant SET ${change} WHERE id = 'person:1'`).run()).toThrow(/grant-disable-only/);
    }
    expect(() =>
      ops.db.prepare("UPDATE grant SET active = 0, disabled_at = 'now', label = 'x' WHERE id = 'person:1'").run(),
    ).toThrow(/grant-disable-only/);
    expect(() => ops.db.prepare("DELETE FROM grant").run()).toThrow(/append-only/);
  });

  it("makes disable final", () => {
    const ops = open();
    ops.createGrant(person);
    const disabled = ops.disableGrant("person:1");
    expect(disabled).toMatchObject({ active: false, disabledAt: NOW.toISOString() });
    expect(ops.disableGrant("person:1")).toEqual(disabled);
    expect(ops.findActiveGrant("email", "p@example.org")).toBeUndefined();
    expect(() =>
      ops.db.prepare("UPDATE grant SET active = 1, disabled_at = NULL WHERE id = 'person:1'").run(),
    ).toThrow(/grant-disable-only/);
    expect(ops.disableGrant("person:9")).toBeUndefined();
  });
});

const DAY = 86_400_000;
const after = (ms: number): string => new Date(NOW.getTime() + ms).toISOString();

const agent = {
  kind: "agent" as const,
  auth: "access-agent" as const,
  identity: "runner.example",
  scopes: ["beta", "acme"],
  rights: ["read"] as ["read"],
  label: "nightly",
  expiresInDays: 30,
};

describe("OpsStore agent grants (D433)", () => {
  it("creates, finds, lists and disables an agent grant, and keeps its expiry", () => {
    const ops = open();
    ops.createGrant(person);
    const created = ops.createGrant(agent);
    expect(created).toEqual({
      id: "agent:2", kind: "agent", auth: "access-agent", identity: "runner.example", scopes: ["acme", "beta"], rights: ["read"],
      label: "nightly", active: true, createdAt: NOW.toISOString(), disabledAt: null, expiresAt: after(30 * DAY),
    });
    expect(ops.getGrant("person:1")?.expiresAt).toBeNull();
    expect(ops.findActiveGrant("access-agent", "runner.example")).toEqual(created);
    expect(ops.findActiveGrant("access-service", "runner.example")).toBeUndefined();
    expect(ops.listGrants({ scope: "beta" }).map((g) => g.id)).toEqual(["person:1", "agent:2"]);
    expect(ops.disableGrant("agent:2")).toMatchObject({ active: false, disabledAt: NOW.toISOString(), expiresAt: after(30 * DAY) });
    expect(ops.findActiveGrant("access-agent", "runner.example")).toBeUndefined();
  });

  it("stores an agent bearer by its hash, like a service bearer", () => {
    const ops = open();
    const identity = bearerIdentity("gna_example");
    expect(ops.createGrant({ ...agent, auth: "agent-bearer", identity }).id).toBe("agent:1");
    expect(ops.findActiveGrant("agent-bearer", identity)?.kind).toBe("agent");
    expect(ops.findActiveGrant("bearer", identity)).toBeUndefined();
  });

  it("refuses a second active agent grant for one common name until the first is disabled; a service grant may share it", () => {
    const ops = open();
    ops.createGrant({ kind: "service", auth: "access-service", identity: "runner.example", scopes: ["acme"], rights: ["read"], label: null });
    expect(ops.createGrant(agent).id).toBe("agent:2");
    expect(() => ops.createGrant(agent)).toThrow(expect.objectContaining({ code: "SQLITE_CONSTRAINT_UNIQUE" }));
    ops.disableGrant("agent:2");
    expect(ops.createGrant(agent).id).toBe("agent:3");
    expect(ops.listGrants().map((g) => g.id)).toEqual(["service:1", "agent:3"]);
  });

  it("sets expires_at to exactly n × 24 h after created_at, for n = 1 and n = 90", () => {
    const ops = open();
    expect(ops.createGrant({ ...agent, identity: "a.example", expiresInDays: 1 })).toMatchObject({ createdAt: NOW.toISOString(), expiresAt: after(DAY) });
    expect(ops.createGrant({ ...agent, identity: "b.example", expiresInDays: 90 })).toMatchObject({ createdAt: NOW.toISOString(), expiresAt: after(90 * DAY) });
  });

  it("reads its clock once, so created_at and expires_at cannot drift apart", () => {
    let ticks = 0;
    const ops = OpsStore.open(tempDir(), () => new Date(NOW.getTime() + 7 * ticks++));
    opened.push(ops);
    ops.createGrant(person);
    const created = ops.createGrant({ ...agent, expiresInDays: 2 });
    expect(Date.parse(created.expiresAt ?? "") - Date.parse(created.createdAt)).toBe(2 * DAY);
  });

  it.each([0, 91, 1.5, -1, Number.NaN])("refuses expiresInDays %s and stores nothing", (expiresInDays) => {
    const ops = open();
    expect(() => ops.createGrant({ ...agent, expiresInDays })).toThrow(RangeError);
    expect(ops.listGrants({ all: true })).toEqual([]);
  });

  it.each([
    ["rights other than read", { rights: ["read", "propose"] }],
    ["the service auth bearer", { auth: "bearer" }],
    ["the service auth access-service", { auth: "access-service" }],
  ])("refuses an agent grant with %s through the schema and stores nothing", (_name, change) => {
    const ops = open();
    const input = { ...agent, ...change } as unknown as NewGrant;
    expect(() => ops.createGrant(input)).toThrow(expect.objectContaining({ code: "SQLITE_CONSTRAINT_CHECK" }));
    expect(ops.listGrants({ all: true })).toEqual([]);
  });

  it("finds an expired agent grant as active, with the expiry that marks it expired", () => {
    let at = NOW;
    const ops = OpsStore.open(tempDir(), () => at);
    opened.push(ops);
    ops.createGrant({ ...agent, expiresInDays: 1 });
    at = new Date(NOW.getTime() + 2 * DAY);
    const found = ops.findActiveGrant("access-agent", "runner.example");
    expect(found).toMatchObject({ id: "agent:1", active: true, expiresAt: after(DAY) });
    expect(Date.parse(found?.expiresAt ?? "")).toBeLessThanOrEqual(at.getTime());
  });
});

describe("OpsStore backup_state", () => {
  it("never lowers the remembered version count", () => {
    const ops = open();
    ops.insertBackupState("acme");
    ops.raiseVersionCount("acme", 3);
    ops.raiseVersionCount("acme", 2);
    expect(ops.getBackupState("acme")?.versionCount).toBe(3);
    expect(() => ops.db.prepare("UPDATE backup_state SET version_count = 1").run()).toThrow(/count-decreased/);
    expect(() => ops.db.prepare("DELETE FROM backup_state").run()).toThrow(/append-only/);
  });
});

describe("OpsStore migrations", () => {
  it("reopens without reapplying and refuses an unknown schema_version", () => {
    const dir = tempDir();
    open(dir).createGrant(person);
    expect(open(dir).getGrant("person:1")?.identity).toBe("p@example.org");
    for (const ops of opened.splice(0)) ops.close();

    const raw = new Database(`${dir}/ops.sqlite`);
    raw.prepare("UPDATE meta SET schema_version = 99").run();
    raw.close();
    expect(() => OpsStore.open(dir, () => NOW)).toThrow(UnknownSchemaVersionError);
  });
});

describe("OpsStore backup verification state (0002)", () => {
  it("records each verification and moves the count floor only on success", () => {
    const ops = OpsStore.open(tempDir(), () => NOW);
    ops.insertBackupState("acme");
    expect(ops.getBackupState("acme")).toMatchObject({ verifiedAt: null, verifyOk: null, verifiedCounts: null });
    ops.recordVerify("acme", { ok: true, result: { ok: true }, counts: { rule_version: 3 } });
    ops.recordVerify("acme", { ok: false, result: { ok: false }, counts: null });
    expect(ops.getBackupState("acme")).toMatchObject({ verifiedAt: NOW.toISOString(), verifyOk: false, verifiedCounts: { rule_version: 3 } });
    expect(() => {
      ops.recordVerify("beta", { ok: true, result: {}, counts: {} });
    }).toThrow("no backup_state row");
    ops.close();
  });
});

describe("OpsStore backup run and probe (0003)", () => {
  const run = {
    kind: "run" as const,
    backupKind: "copy" as const,
    startedAt: "2026-11-05T02:30:00.000Z",
    finishedAt: "2026-11-05T02:31:00.000Z",
    ok: true,
    result: { ok: true, ops: { ok: true } },
  };

  it("appends backup_run rows, reads the newest per kind and the last ops copy", () => {
    const ops = open();
    expect(ops.lastBackupRun("run")).toBeUndefined();
    expect(ops.opsBackupAt()).toBeNull();
    const first = ops.appendBackupRun(run);
    const second = ops.appendBackupRun({ ...run, finishedAt: "2026-11-05T03:00:00.000Z", ok: false, result: { ok: false, ops: { ok: false } } });
    ops.appendBackupRun({ ...run, kind: "probe", result: { ok: true } });
    expect(second.seq).toBe(first.seq + 1);
    expect(ops.lastBackupRun("run")).toMatchObject({ seq: second.seq, ok: false });
    expect(ops.lastBackupRun("probe")).toMatchObject({ kind: "probe", ok: true, result: { ok: true } });
    expect(ops.opsBackupAt()).toBe(run.finishedAt);
  });

  it("keeps backup_run append-only and enforces its CHECKs", () => {
    const ops = open();
    ops.appendBackupRun(run);
    expect(() => ops.db.prepare("UPDATE backup_run SET ok = 0").run()).toThrow(/append-only/);
    expect(() => ops.db.prepare("DELETE FROM backup_run").run()).toThrow(/append-only/);
    expect(() => ops.appendBackupRun({ ...run, finishedAt: "2026-11-05T02:00:00.000Z" })).toThrow(/CHECK/);
    expect(() => ops.appendBackupRun({ ...run, startedAt: "2026-11-05 02:30" })).toThrow(/CHECK/);
    const insert = ops.db.prepare("INSERT INTO backup_run (kind, backup_kind, started_at, finished_at, ok, result) VALUES (?, ?, ?, ?, ?, ?)");
    expect(() => insert.run("verify", "copy", run.startedAt, run.finishedAt, 1, "{}")).toThrow(/CHECK/);
    expect(() => insert.run("run", "tape", run.startedAt, run.finishedAt, 1, "{}")).toThrow(/CHECK/);
    expect(() => insert.run("run", "copy", run.startedAt, run.finishedAt, 2, "{}")).toThrow(/CHECK/);
    expect(() => insert.run("run", "copy", run.startedAt, run.finishedAt, 1, "{not json")).toThrow(/CHECK/);
  });

  it("records copies and probes; floor and export move only on a passed probe", () => {
    const ops = open();
    ops.insertBackupState("acme");
    ops.recordBackup("acme", "2026-11-05T02:31:00.000Z", { keyId: "k0123456789ab", sha256: "0".repeat(64) });
    const sha = "a".repeat(64);
    ops.recordProbe("acme", { ok: true, result: { ok: true }, counts: { rule: 3 }, exported: { sha256: sha } });
    expect(ops.getBackupState("acme")).toMatchObject({
      lastBackupAt: "2026-11-05T02:31:00.000Z",
      probedAt: NOW.toISOString(),
      probeOk: true,
      verifiedCounts: { rule: 3 },
      exportedAt: NOW.toISOString(),
      exportSha256: sha,
    });
    ops.recordProbe("acme", { ok: false, result: { ok: false }, counts: { rule: 1 }, exported: { sha256: "b".repeat(64) } });
    expect(ops.getBackupState("acme")).toMatchObject({ probeOk: false, verifiedCounts: { rule: 3 }, exportSha256: sha });
    ops.recordProbe("acme", { ok: true, result: {}, counts: { rule: 4 }, exported: null });
    expect(ops.getBackupState("acme")).toMatchObject({ probeOk: true, verifiedCounts: { rule: 4 }, exportSha256: sha });
    expect(() => {
      ops.recordBackup("gamma", NOW.toISOString(), { keyId: "k0123456789ab", sha256: "0".repeat(64) });
    }).toThrow(/no backup_state/);
    expect(() => {
      ops.recordProbe("gamma", { ok: true, result: {}, counts: null, exported: null });
    }).toThrow(/no backup_state/);
  });

  it("checks the new backup_state columns", () => {
    const ops = open();
    ops.insertBackupState("acme");
    const set = (sql: string, value: unknown) => (): void => {
      ops.db.prepare(`UPDATE backup_state SET ${sql} = ?`).run(value);
    };
    expect(set("last_backup_at", "yesterday")).toThrow(/CHECK/);
    expect(set("probed_at", "2026-11-05T02:00:00+01:00")).toThrow(/CHECK/);
    expect(set("probe_ok", 2)).toThrow(/CHECK/);
    expect(set("probe_result", "{")).toThrow(/CHECK/);
    expect(set("exported_at", "2026-11-05")).toThrow(/CHECK/);
    expect(set("export_sha256", "A".repeat(64))).toThrow(/CHECK/);
    expect(set("export_sha256", "a".repeat(63))).toThrow(/CHECK/);
  });

  it("lists grants in seq order, active by default, filtered by scope", () => {
    const ops = open();
    ops.createGrant(person);
    ops.createGrant({ ...person, identity: "q@example.org", scopes: ["beta"] });
    ops.createGrant({ kind: "service", auth: "bearer", identity: bearerIdentity("gn_x"), scopes: ["acme"], rights: ["read"], label: "feeder" });
    ops.disableGrant("person:1");
    expect(ops.listGrants().map((g) => g.id)).toEqual(["person:2", "service:3"]);
    expect(ops.listGrants({ all: true }).map((g) => g.id)).toEqual(["person:1", "person:2", "service:3"]);
    expect(ops.listGrants({ scope: "acme", all: true }).map((g) => g.id)).toEqual(["person:1", "service:3"]);
    expect(ops.listGrants({ scope: "acme" }).map((g) => g.id)).toEqual(["service:3"]);
    expect(ops.listGrants({ scope: "gamma" })).toEqual([]);
  });
});

describe("scope_key recipient", () => {
  const key = (recipient: string) => ({ scope: "acme", keyId: "k000000000000", recipient });

  it("takes an X25519 recipient that merely begins with the letters of a tag recipient", () => {
    expect(open().createKey(key(`age1tag${"q".repeat(55)}`)).recipient).toMatch(/^age1tagq/);
  });

  it("takes what the generator of this repo writes", async () => {
    const generated = await Promise.all(Array.from({ length: 32 }, () => generateKey()));
    for (const { recipient } of generated) {
      expect(recipient).toMatch(/^age1[02-9ac-hj-np-z]{58}$/);
      expect(open().createKey(key(recipient)).recipient).toBe(recipient);
    }
  });

  it.each([
    ["tagged", `age1tag1${"q".repeat(54)}`],
    ["post-quantum", `age1pq1${"q".repeat(55)}`],
    ["tagged post-quantum", `age1tagpq1${"q".repeat(52)}`],
    ["short tagged", "age1tag1qqqqqqqqqqqqqqqq"],
    ["short post-quantum", "age1pq1qqqqqqqqqqqqqqqq"],
    ["one character short", `age1${"q".repeat(57)}`],
    ["one character long", `age1${"q".repeat(59)}`],
    ["outside the bech32 set", `age1${"b".repeat(58)}`],
    ["upper case", `age1${"Q".repeat(58)}`],
    ["without the prefix", `age2${"q".repeat(58)}`],
  ])("refuses the recipient: %s", (_name, recipient) => {
    expect(() => open().createKey(key(recipient))).toThrow(/CHECK/);
  });
});
