import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync, type Stats } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { HolderError } from "../../src/holder/config.js";
import { SPOOL_FILE } from "../../src/holder/event-schema.js";
import { bootId, localHostId, localIdPath, readMachineId, type Host } from "../../src/holder/lock.js";
import { CORE_FILES, openState, readSpool, SerialWriter, STOP_DIR, type OpenStateInput } from "../../src/holder/state.js";
import { addStop, liftStops, readStops, resetState, resume, StopWatch, type ResumeInput } from "../../src/holder/stop.js";
import { KEYGEN } from "../helpers/sealed-keys.js";
import { tempDir } from "../support/db.js";

// The durable state of the always-on holder (architecture.md §16.14 4d-2). Every directory is a fresh tmpdir; nothing real.

const UID = process.getuid?.() ?? -1;
const NOW = new Date("2026-11-12T10:00:00.000Z");

const LOCAL = "a".repeat(64);

function input(dir: string, overrides: Partial<OpenStateInput> = {}): ResumeInput {
  return { dir, instance: "inst-a", holder: "h-abcd1234", now: NOW, uid: UID, host: { machine: "machine-a", boot: "boot-now", local: LOCAL }, keygen: () => KEYGEN, ...overrides };
}

function spooledCodes(dir: string): string[] {
  return readSpool(dir, SPOOL_FILE).map((line) => (JSON.parse(line) as { code: string }).code);
}

describe("the event of a fresh state is spooled where the state is made (S3)", () => {
  it("a fresh start, a resume that finds an empty state_dir and reset-state each spool sealed-holder-fresh", async () => {
    const dir = stateDir();
    openState(input(dir)).release();
    expect(spooledCodes(dir)).toEqual(["sealed-holder-fresh"]);
    openState(input(dir)).release();
    expect(spooledCodes(dir)).toEqual(["sealed-holder-fresh"]);
    await resetState(input(dir));
    expect(spooledCodes(dir)).toEqual(["sealed-holder-fresh", "sealed-holder-fresh"]);
    const other = stateDir();
    await resume(input(other));
    expect(spooledCodes(other)).toEqual(["sealed-holder-fresh"]);
  });
});

describe("the lock names its process and boot (coordinator 2026-11-12, variant B)", () => {
  function lockOf(dir: string, content: string): void {
    openState(input(dir)).release();
    writeFileSync(join(dir, "lock"), content, { mode: 0o600 });
  }

  const now = (machine: string | null = "machine-a", boot: string | null = "boot-now", local: string | null = LOCAL): Host => ({ machine, boot, local });
  const lockText = (machine: string | null, boot: string, local: string | null = LOCAL): string => `${JSON.stringify({ v: 1, pid: 4242, machine, boot, local })}\n`;
  const stale = lockText("machine-a", "boot-before");

  it("a lock of this machine's earlier boot is cleared at the start and reported as sealed-holder-lock-cleared", () => {
    const dir = stateDir();
    lockOf(dir, stale);
    const state = openState(input(dir, { host: now() }));
    expect(state.lockCleared).toEqual({ v: 1, pid: 4242, machine: "machine-a", boot: "boot-before", local: LOCAL });
    expect(JSON.parse(readFileSync(join(dir, "lock"), "utf8"))).toEqual({ v: 1, pid: process.pid, machine: "machine-a", boot: "boot-now", local: LOCAL });
    state.release();
    expect(spooledCodes(dir)).toEqual(["sealed-holder-fresh", "sealed-holder-lock-cleared"]);
    expect(readdirSync(dir).filter((name) => name.startsWith("lock") || name.startsWith(".lock"))).toEqual([]);
  });

  it("after a crash that cut the event spool's last line, sealed-holder-lock-cleared is a line of its own (R7 of the #413 review)", () => {
    const dir = stateDir();
    lockOf(dir, stale);
    const cut = '{"v":1,"code":"sealed-holder-alarms","cut by an invented cra';
    writeFileSync(join(dir, "spool", SPOOL_FILE), `${readFileSync(join(dir, "spool", SPOOL_FILE), "utf8")}${cut}`, { mode: 0o600 });
    openState(input(dir, { host: now() })).release();
    const lines = readSpool(dir, SPOOL_FILE);
    expect(lines).toHaveLength(3);
    expect(lines[1]).toBe(cut);
    expect((JSON.parse(lines[2] ?? "{}") as { code: string }).code).toBe("sealed-holder-lock-cleared");
  });

  it("a lock of the same boot stays busy (a crash in this boot needs a person)", () => {
    const dir = stateDir();
    lockOf(dir, lockText("machine-a", "boot-now"));
    expect(codeOf(() => openState(input(dir, { host: now() })))).toBe("sealed-holder-state-busy");
    expect(readFileSync(join(dir, "lock"), "utf8")).toContain("4242");
  });

  it("a lock of another or an unknown machine stays busy, also with another boot (S7)", () => {
    const dir = stateDir();
    lockOf(dir, lockText("machine-b", "boot-before"));
    expect(codeOf(() => openState(input(dir, { host: now() })))).toBe("sealed-holder-state-busy");
    writeFileSync(join(dir, "lock"), lockText(null, "boot-before"), { mode: 0o600 });
    expect(codeOf(() => openState(input(dir, { host: now() })))).toBe("sealed-holder-state-busy");
    writeFileSync(join(dir, "lock"), stale, { mode: 0o600 });
    expect(codeOf(() => openState(input(dir, { host: now(null) })))).toBe("sealed-holder-state-busy");
    expect(readFileSync(join(dir, "lock"), "utf8")).toBe(stale);
  });

  it("a placeholder machine id names no machine: the lock stays busy (commit review)", () => {
    for (const placeholder of ["uninitialized", "00000000000000000000000000000000", "00000000-0000-0000-0000-000000000000", "ffffffffffffffffffffffffffffffff"]) {
      const dir = stateDir();
      lockOf(dir, lockText(placeholder, "boot-before"));
      expect(codeOf(() => openState(input(dir, { host: now(placeholder) })))).toBe("sealed-holder-state-busy");
    }
  });

  it("a lock with the same machine id but another or no local id stays busy, as on a cloned machine (commit review)", () => {
    const dir = stateDir();
    lockOf(dir, lockText("machine-a", "boot-before", "b".repeat(64)));
    expect(codeOf(() => openState(input(dir, { host: now() })))).toBe("sealed-holder-state-busy");
    writeFileSync(join(dir, "lock"), lockText("machine-a", "boot-before", null), { mode: 0o600 });
    expect(codeOf(() => openState(input(dir, { host: now() })))).toBe("sealed-holder-state-busy");
    writeFileSync(join(dir, "lock"), stale, { mode: 0o600 });
    expect(codeOf(() => openState(input(dir, { host: now("machine-a", "boot-now", null) })))).toBe("sealed-holder-state-busy");
    expect(readFileSync(join(dir, "lock"), "utf8")).toBe(stale);
  });

  it("a lock that names no process, machine and boot, or any lock while the own boot is unknown, stays busy", () => {
    const dir = stateDir();
    lockOf(dir, "");
    expect(codeOf(() => openState(input(dir, { host: now() })))).toBe("sealed-holder-state-busy");
    writeFileSync(join(dir, "lock"), stale, { mode: 0o600 });
    expect(codeOf(() => openState(input(dir, { host: now("machine-a", null) })))).toBe("sealed-holder-state-busy");
    expect(readFileSync(join(dir, "lock"), "utf8")).toBe(stale);
  });

  it("while another start clears (lock.clear), a start does not touch the lock (S6)", () => {
    const dir = stateDir();
    lockOf(dir, stale);
    writeFileSync(join(dir, "lock.clear"), lockText("machine-a", "boot-now"), { mode: 0o600 });
    expect(codeOf(() => openState(input(dir, { host: now() })))).toBe("sealed-holder-state-busy");
    expect(readFileSync(join(dir, "lock"), "utf8")).toBe(stale);
  });

  it("the holder's local id is made once, 0600 in a directory 0700 of the holder user, and refused with wider rights", () => {
    const home = tempDir("holder-home-");
    const first = localHostId(home, UID);
    expect(first).toMatch(/^[0-9a-f]{64}$/);
    expect(localHostId(home, UID)).toBe(first);
    expect(statSync(localIdPath(home)).mode & 0o777).toBe(0o600);
    expect(statSync(dirname(localIdPath(home))).mode & 0o777).toBe(0o700);
    chmodSync(localIdPath(home), 0o644);
    expect(localHostId(home, UID)).toBeNull();
    expect(localHostId(home, UID + 1000)).toBeNull();
  });

  it("this machine's boot id and machine id are readable here", () => {
    expect(bootId()).toMatch(/^[0-9A-Za-z-]{1,128}$/);
    expect(readMachineId()).toMatch(/^[0-9A-Za-z-]{1,128}$/);
  });
});

describe("the parent of state_dir (review of 4d-2)", () => {
  it("refuses a parent writable by others without the sticky bit, or owned by another user; takes one with the sticky bit", () => {
    const parent = tempDir("holder-parent-");
    chmodSync(parent, 0o777);
    expect(codeOf(() => openState(input(join(parent, "state"))))).toBe("sealed-holder-state-permissions");
    expect(existsSync(join(parent, "state"))).toBe(false);
    chmodSync(parent, 0o1777);
    openState(input(join(parent, "state"))).release();
    chmodSync(parent, 0o700);
    const foreign = (path: string): Stats => Object.assign(Object.create(Object.getPrototypeOf(lstatSync(path)) as object) as Stats, lstatSync(path), { uid: UID + 1000 });
    expect(codeOf(() => openState(input(join(parent, "state"), { parentStatOf: foreign })))).toBe("sealed-holder-state-permissions");
  });

  it("checks every level up to the root: a grandparent writable by others refuses, a symlink of another user refuses (S8)", () => {
    const top = tempDir("holder-levels-");
    mkdirSync(join(top, "middle"), { mode: 0o700 });
    chmodSync(top, 0o777);
    expect(codeOf(() => openState(input(join(top, "middle", "state"))))).toBe("sealed-holder-state-permissions");
    chmodSync(top, 0o700);
    openState(input(join(top, "middle", "state"))).release();
    symlinkSync(join(top, "middle"), join(top, "link"));
    openState(input(join(top, "link", "state"))).release();
    const link = join(top, "link");
    const foreignLink = (path: string): Stats => Object.assign(Object.create(Object.getPrototypeOf(lstatSync(path)) as object) as Stats, lstatSync(path), path === link ? { uid: UID + 1000 } : {});
    expect(codeOf(() => openState(input(join(link, "state"), { parentStatOf: foreignLink })))).toBe("sealed-holder-state-permissions");
  });
});

function stateDir(): string {
  return join(tempDir("holder-state-"), "state");
}

function codeOf(run: () => unknown): string | undefined {
  try {
    run();
  } catch (error) {
    if (error instanceof HolderError) return error.code;
    throw error;
  }
  return undefined;
}

async function codeOfAsync(run: () => Promise<unknown>): Promise<string | undefined> {
  try {
    await run();
  } catch (error) {
    if (error instanceof HolderError) return error.code;
    throw error;
  }
  return undefined;
}

function stateJson(dir: string): { state_id: string; fresh: boolean; created_at: string } {
  return JSON.parse(readFileSync(join(dir, "state.json"), "utf8")) as { state_id: string; fresh: boolean; created_at: string };
}

describe("fresh start and layout (T2, U5, V2)", () => {
  it("a new state_dir starts fresh with a new state id, every core file of the layout, 0700 and 0600", () => {
    const dir = stateDir();
    const state = openState(input(dir));
    state.release();
    expect(state.started).toBe("fresh");
    expect(state.current().fresh).toBe(true);
    expect(state.current().state_id).toMatch(/^[0-9a-f]{32}$/);
    expect(state.current().layout).toEqual([...CORE_FILES]);
    for (const file of CORE_FILES) expect(existsSync(join(dir, file))).toBe(true);
    expect(lstatSync(dir).mode & 0o777).toBe(0o700);
    expect(lstatSync(join(dir, "state.json")).mode & 0o777).toBe(0o600);
    expect(lstatSync(join(dir, "pins")).mode & 0o777).toBe(0o700);
  });

  it("a second start finds every core file and keeps the state; an emptied state_dir starts fresh with another id", () => {
    const dir = stateDir();
    const first = openState(input(dir));
    first.release();
    const second = openState(input(dir));
    second.release();
    expect(second.started).toBe("existing");
    expect(second.current().state_id).toBe(first.current().state_id);
    for (const file of readdirSync(dir)) rmSync(join(dir, file), { recursive: true });
    const third = openState(input(dir));
    third.release();
    expect(third.started).toBe("fresh");
    expect(third.current().state_id).not.toBe(first.current().state_id);
  });

  it.each(CORE_FILES.filter((file) => file !== "state.json"))("without %s it is corrupt and never starts fresh, also without stop.d/", (file) => {
    const dir = stateDir();
    openState(input(dir)).release();
    rmSync(join(dir, file), { recursive: true });
    expect(existsSync(join(dir, STOP_DIR))).toBe(false);
    expect(codeOf(() => openState(input(dir)))).toBe("sealed-holder-state-corrupt");
    expect(existsSync(join(dir, "lock"))).toBe(false);
  });

  it("without state.json beside a core file that holds anything, or with a core file that does not parse, it is corrupt", () => {
    const dir = stateDir();
    openState(input(dir)).release();
    writeFileSync(join(dir, "hash-pins.json"), "{", { mode: 0o600 });
    expect(codeOf(() => openState(input(dir)))).toBe("sealed-holder-state-corrupt");
    const other = stateDir();
    openState(input(other)).release();
    writeFileSync(join(other, "revocations.jsonl"), '{"statement":"{}","signature":"invented"}\n', { mode: 0o600 });
    rmSync(join(other, "state.json"));
    expect(codeOf(() => openState(input(other)))).toBe("sealed-holder-state-corrupt");
  });

  it("a signed line of revocations.jsonl that is no SealedRevoke is corrupt at the open, before any lock is kept (4h, R7)", () => {
    const dir = stateDir();
    openState(input(dir)).release();
    writeFileSync(join(dir, "revocations.jsonl"), '{"statement":"{}","signature":"invented"}\n', { mode: 0o600 });
    expect(codeOf(() => openState(input(dir)))).toBe("sealed-holder-state-corrupt");
    expect(existsSync(join(dir, "lock"))).toBe(false);
  });

  it("date-pins.json (4e-1b): unparsable or another form is corrupt, and a state of the 4d-2 layout without it needs reset-state", async () => {
    const dir = stateDir();
    const state = openState(input(dir));
    await state.pinDates({ scope: "acme", sid: "s0001", n: 1, sha256: "a".repeat(64) });
    await state.pinDates({ scope: "acme", sid: "s0001", n: 1, sha256: "b".repeat(64) });
    state.release();
    const again = openState(input(dir));
    again.release();
    expect(again.datePins()).toEqual([{ scope: "acme", sid: "s0001", n: 1, sha256: "a".repeat(64) }]);
    for (const text of ["{", '{"v":1,"pins":[{"scope":"acme"}]}\n', '{"v":1}\n']) {
      writeFileSync(join(dir, "date-pins.json"), text, { mode: 0o600 });
      expect(codeOf(() => openState(input(dir)))).toBe("sealed-holder-state-corrupt");
    }
    const old = stateDir();
    openState(input(old)).release();
    rmSync(join(old, "date-pins.json"));
    const file = stateJson(old) as unknown as Record<string, unknown>;
    writeFileSync(join(old, "state.json"), `${JSON.stringify({ ...file, layout: CORE_FILES.filter((name) => name !== "date-pins.json") })}\n`, { mode: 0o600 });
    expect(codeOf(() => openState(input(old)))).toBe("sealed-holder-state-corrupt");
  });

  it("without state.json beside only empty core files (a fresh start cut short) it starts fresh", () => {
    const dir = stateDir();
    const first = openState(input(dir));
    first.release();
    rmSync(join(dir, "state.json"));
    const again = openState(input(dir));
    again.release();
    expect(again.started).toBe("fresh");
    expect(again.current().state_id).not.toBe(first.current().state_id);
  });

  it("survives a kill between write and rename: a left temporary file changes nothing", () => {
    const dir = stateDir();
    const first = openState(input(dir));
    first.release();
    writeFileSync(join(dir, ".state.json.0123456789ab.tmp"), '{"half":', { mode: 0o600 });
    const second = openState(input(dir));
    second.release();
    expect(second.current()).toEqual(first.current());
  });

  it("reset-state keeps the files and writes a new state id, created_at now and fresh true", async () => {
    const dir = stateDir();
    const first = openState(input(dir));
    first.release();
    await resume(input(dir));
    expect(stateJson(dir).fresh).toBe(false);
    const later = new Date("2026-11-13T08:00:00.000Z");
    const reset = await resetState(input(dir, { now: later }));
    expect(reset.state_id).not.toBe(first.current().state_id);
    expect(stateJson(dir)).toMatchObject({ state_id: reset.state_id, fresh: true, created_at: later.toISOString() });
    expect(existsSync(join(dir, "revocations.jsonl"))).toBe(true);
  });
});

describe("one run per state_dir and its rights (T5, U7)", () => {
  it("a second open while the lock is held answers sealed-holder-state-busy", () => {
    const dir = stateDir();
    const state = openState(input(dir));
    expect(codeOf(() => openState(input(dir)))).toBe("sealed-holder-state-busy");
    state.release();
    openState(input(dir)).release();
  });

  it("a state_dir or a file with wider rights than 0700 and 0600 refuses the start", () => {
    const dir = stateDir();
    openState(input(dir)).release();
    chmodSync(dir, 0o750);
    expect(codeOf(() => openState(input(dir)))).toBe("sealed-holder-state-permissions");
    chmodSync(dir, 0o700);
    chmodSync(join(dir, "revocations.jsonl"), 0o644);
    expect(codeOf(() => openState(input(dir)))).toBe("sealed-holder-state-permissions");
  });

  it("a stop file owned by root refuses the start: fail-closed until root removes it", () => {
    const dir = stateDir();
    openState(input(dir)).release();
    const name = addStop(dir, { reason: "written as root", by: "person", now: NOW });
    const rootOwned = join(dir, STOP_DIR, name);
    const statOf = (path: string): Stats => {
      const stat = lstatSync(path);
      return path === rootOwned ? Object.assign(Object.create(Object.getPrototypeOf(stat) as object) as Stats, stat, { uid: 0 }) : stat;
    };
    expect(codeOf(() => openState(input(dir, { statOf })))).toBe("sealed-holder-state-permissions");
  });
});

describe("the serial writer (R13)", () => {
  it("writes never interleave: a task starts when the one before it ended, also after a failure", async () => {
    const writer = new SerialWriter();
    const seen: string[] = [];
    const task = (name: string, fail = false) => async (): Promise<void> => {
      seen.push(`${name}:start`);
      await new Promise((done) => setTimeout(done, 5));
      seen.push(`${name}:end`);
      if (fail) throw new Error(name);
    };
    const a = writer.run(task("a", true));
    const b = writer.run(task("b"));
    const c = writer.run(task("c"));
    await expect(a).rejects.toThrow("a");
    await Promise.all([b, c]);
    expect(seen).toEqual(["a:start", "a:end", "b:start", "b:end", "c:start", "c:end"]);
  });

  it("the spool and the stop never share a temporary name", async () => {
    const dir = stateDir();
    const state = openState(input(dir));
    const names = new Set<string>();
    await Promise.all(
      Array.from({ length: 20 }, async (_, i) => {
        names.add(addStop(dir, { reason: `stop ${String(i)}`, by: "person", now: NOW }));
        await state.rewriteSpool("events.jsonl", [`{"n":${String(i)}}`]);
      }),
    );
    state.release();
    expect(names.size).toBe(20);
    expect(readdirSync(join(dir, STOP_DIR)).filter((name) => name.startsWith("."))).toEqual([]);
  });
});

describe("the holder stop (P15, T1, U3, U5)", () => {
  it("stop works while the lock is held, never answers busy, and the watch sees it without a restart", () => {
    const dir = stateDir();
    const state = openState(input(dir));
    const watch = new StopWatch(dir);
    expect(watch.check()).toEqual({ stopped: false, added: [] });
    const name = addStop(dir, { reason: "host looks changed", by: "person", now: NOW });
    expect(watch.check()).toEqual({ stopped: true, added: [name] });
    state.release();
  });

  it("a stop file deleted while run runs lifts nothing; an unreadable stop counts as set", () => {
    const dir = stateDir();
    openState(input(dir)).release();
    const watch = new StopWatch(dir);
    const name = addStop(dir, { reason: "x", by: "person", now: NOW });
    expect(watch.check().stopped).toBe(true);
    rmSync(join(dir, STOP_DIR, name));
    expect(watch.check()).toEqual({ stopped: true, added: [] });
    const other = stateDir();
    openState(input(other)).release();
    mkdirSync(join(other, STOP_DIR), { mode: 0o700 });
    writeFileSync(join(other, STOP_DIR, "stop-broken.json"), "not json", { mode: 0o600 });
    expect(readStops(other).stops.get("stop-broken.json")).toBeNull();
    expect(new StopWatch(other).check().stopped).toBe(true);
    chmodSync(join(other, STOP_DIR), 0o000);
    try {
      expect(new StopWatch(other).check()).toEqual({ stopped: true, added: [".unreadable"] });
    } finally {
      chmodSync(join(other, STOP_DIR), 0o700);
    }
  });

  it("resume while the lock is held answers sealed-holder-state-busy and removes nothing", async () => {
    const dir = stateDir();
    const state = openState(input(dir));
    const name = addStop(dir, { reason: "x", by: "person", now: NOW });
    expect(await codeOfAsync(() => resume(input(dir)))).toBe("sealed-holder-state-busy");
    expect(readdirSync(join(dir, STOP_DIR))).toEqual([name]);
    state.release();
  });

  it("resume removes exactly the stops it read: one added between its read and its removal stays (U3)", async () => {
    const dir = stateDir();
    openState(input(dir)).release();
    const first = addStop(dir, { reason: "first", by: "person", now: NOW });
    const read = readStops(dir);
    const late = addStop(dir, { reason: "late", by: "person", now: NOW });
    expect(liftStops(dir, read)).toEqual([first]);
    expect(readdirSync(join(dir, STOP_DIR))).toEqual([late]);
    expect((await resume(input(dir))).removed).toEqual([late]);
  });

  it("stop and resume survive a restart", async () => {
    const dir = stateDir();
    openState(input(dir)).release();
    addStop(dir, { reason: "x", by: "person", now: NOW });
    openState(input(dir)).release();
    expect(new StopWatch(dir).check().stopped).toBe(true);
    await resume(input(dir));
    openState(input(dir)).release();
    expect(new StopWatch(dir).check().stopped).toBe(false);
    expect(stateJson(dir).fresh).toBe(false);
  });
});
