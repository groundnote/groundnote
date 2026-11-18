import { createHash } from "node:crypto";
import { chmodSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { HolderError } from "../../src/holder/config.js";
import { Journal, JOURNAL_FILE, JOURNAL_GENESIS, type JournalEntry } from "../../src/holder/journal.js";
import { CORE_FILES, openState, type OpenStateInput } from "../../src/holder/state.js";
import { tempDir } from "../support/db.js";

// The release journal and the state of releases of the always-on holder (architecture.md §16.14 4i, §16.18 4i-1).
// Every directory is a fresh tmpdir; every id, grant and hash is invented.

const UID = process.getuid?.() ?? -1;
const NOW = new Date("2026-11-17T10:00:00.000Z");

function input(dir: string): OpenStateInput {
  return { dir, instance: "inst-a", holder: "h-abcd1234", now: NOW, uid: UID, host: { machine: "machine-a", boot: "boot-now", local: "a".repeat(64) } };
}

function stateDir(): string {
  return join(tempDir("holder-journal-"), "state");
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

function entry(id: number, overrides: Partial<JournalEntry> = {}): JournalEntry {
  return {
    kind: "release",
    release_id: `rel-${String(id).padStart(12, "0")}`,
    op: "op-aaaaaaaaaaa1",
    scope: "acme",
    sid: "s0001",
    n: 1,
    sink: "endpoint:test-sink",
    requester: "service:1",
    blob_sha256: "b".repeat(64),
    at: NOW.toISOString(),
    ...overrides,
  } as JournalEntry;
}

const sha256 = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");
const journalText = (dir: string): string => readFileSync(join(dir, JOURNAL_FILE), "utf8");
const lines = (dir: string): Record<string, unknown>[] =>
  journalText(dir)
    .slice(0, -1)
    .split("\n")
    .map((line) => JSON.parse(line) as Record<string, unknown>);

describe("the journal's head (16.18 4i-4a, d8)", () => {
  it("names the length, the SHA-256 of the last line and its prev, after appending and after a new open", async () => {
    const dir = stateDir();
    const state = openState(input(dir));
    expect(state.journal().head()).toEqual({ journal_lines: 0, journal_sha256: JOURNAL_GENESIS, journal_prev: JOURNAL_GENESIS });
    await state.appendJournal(entry(1));
    await state.appendJournal(entry(2, { sid: "s0002" }));
    await state.appendJournal(entry(3, { kind: "denied", reason: "cap", code: "sealed-holder-cap" }));
    const text = journalText(dir).slice(0, -1).split("\n");
    const expected = { journal_lines: 3, journal_sha256: sha256(text[2] ?? ""), journal_prev: sha256(text[1] ?? "") };
    expect(state.journal().head()).toEqual(expected);
    state.release();
    const again = openState(input(dir));
    expect(again.journal().head()).toEqual(expected);
    again.release();
  });
});

describe("the journal's chain (B2)", () => {
  it("chains each line to the SHA-256 of the line before it, the first to 64 zeros", async () => {
    const dir = stateDir();
    const state = openState(input(dir));
    expect(await state.appendJournal(entry(1))).toBe(true);
    expect(await state.appendJournal(entry(2, { kind: "denied", reason: "cap", code: "sealed-holder-cap" }))).toBe(true);
    state.release();
    const text = journalText(dir).slice(0, -1).split("\n");
    expect(text).toHaveLength(2);
    expect(lines(dir)[0]).toMatchObject({ v: 1, prev: JOURNAL_GENESIS, kind: "release" });
    expect(lines(dir)[1]).toMatchObject({ v: 1, prev: sha256(text[0] ?? ""), kind: "denied", reason: "cap" });
  });

  it.each([
    ["a changed line", (text: string) => text.replace('"n":1', '"n":2')],
    ["a line taken out", (text: string) => text.split("\n").slice(1).join("\n")],
    ["two lines swapped", (text: string) => { const [a, b] = text.slice(0, -1).split("\n"); return `${b ?? ""}\n${a ?? ""}\n`; }],
    ["a line that is not JSON", (text: string) => `${text}{\n`],
    ["a line with a field the journal does not know", (text: string) => text.replace('"v":1,', '"v":1,"value":"x",')],
    ["no final newline", (text: string) => text.slice(0, -1)],
  ])("%s is corrupt at the next open, and the lock is not kept", async (_name, change) => {
    const dir = stateDir();
    const state = openState(input(dir));
    await state.appendJournal(entry(1));
    await state.appendJournal(entry(2, { n: 1, sid: "s0002" }));
    state.release();
    writeFileSync(join(dir, JOURNAL_FILE), change(journalText(dir)), { mode: 0o600 });
    expect(codeOf(() => openState(input(dir)))).toBe("sealed-holder-state-corrupt");
    expect(existsSync(join(dir, "lock"))).toBe(false);
  });

  it("a release id twice in the file is corrupt, also with a valid chain", () => {
    const first = JSON.stringify({ v: 1, prev: JOURNAL_GENESIS, ...entry(1) });
    const second = JSON.stringify({ v: 1, prev: sha256(first), ...entry(1, { kind: "denied", reason: "replay", code: "sealed-holder-replay" }) });
    expect(() => Journal.read("/journal.jsonl", `${first}\n${second}\n`)).toThrow(/names a release id twice/);
  });

  it.each([
    ["a cut end", (text: string) => `${text.slice(0, -1).split("\n").slice(0, -1).join("\n")}\n`],
    ["a changed last line", (text: string) => { const all = text.slice(0, -1).split("\n"); return `${[...all.slice(0, -1), (all.at(-1) ?? "").replace(entry(2).release_id, entry(9).release_id)].join("\n")}\n`; }],
    ["an emptied journal", () => ""],
  ])("residual (S1/R1, decided by the orchestrator): %s stays unseen on the holder, so the id can be decided again", async (_name, change) => {
    const dir = stateDir();
    const state = openState(input(dir));
    await state.appendJournal(entry(1));
    await state.appendJournal(entry(2, { sid: "s0002" }));
    state.release();
    writeFileSync(join(dir, JOURNAL_FILE), change(journalText(dir)), { mode: 0o600 });
    const again = openState(input(dir));
    again.release();
    expect(again.journal().has(entry(2).release_id)).toBe(false);
  });

  it("a v or prev given in the entry at run time cannot replace the chain fields (S2)", async () => {
    const dir = stateDir();
    const state = openState(input(dir));
    await state.appendJournal(entry(1));
    const forged = { ...entry(2), v: 2, prev: "f".repeat(64) } as unknown as JournalEntry;
    expect(await state.appendJournal(forged)).toBe(true);
    state.release();
    const again = openState(input(dir));
    again.release();
    expect(again.journal().has(entry(2).release_id)).toBe(true);
    expect(lines(dir)[1]).toMatchObject({ v: 1, prev: sha256(journalText(dir).split("\n")[0] ?? "") });
  });

  it("after an append that failed, every further append is refused until the next start (S3)", async () => {
    const dir = stateDir();
    const state = openState(input(dir));
    await state.appendJournal(entry(1));
    chmodSync(join(dir, JOURNAL_FILE), 0o400);
    await expect(state.appendJournal(entry(2))).rejects.toMatchObject({ code: "EACCES" });
    chmodSync(join(dir, JOURNAL_FILE), 0o600);
    await expect(state.appendJournal(entry(3))).rejects.toMatchObject({ code: "sealed-holder-journal-broken" });
    state.release();
    const again = openState(input(dir));
    expect(await again.appendJournal(entry(3))).toBe(true);
    again.release();
    expect(lines(dir).map((line) => line.release_id)).toEqual([entry(1).release_id, entry(3).release_id]);
  });
});

describe("the journal kept over a restart (B2)", () => {
  it("keeps the release ids and the counts per operation, entry and scope; denied lines count for nothing", async () => {
    const dir = stateDir();
    const state = openState(input(dir));
    await state.appendJournal(entry(1));
    await state.appendJournal(entry(2, { at: "2026-11-16T09:00:00.000Z" }));
    await state.appendJournal(entry(3, { sid: "s0002", op: "op-aaaaaaaaaaa2" }));
    await state.appendJournal(entry(4, { kind: "denied", reason: "label-mismatch", code: "sealed-holder-label" }));
    await state.appendJournal(entry(5, { scope: "other-scope" }));
    state.release();
    const again = openState(input(dir));
    again.release();
    const journal = again.journal();
    for (const id of [1, 2, 3, 4, 5]) expect(journal.has(entry(id).release_id)).toBe(true);
    expect(journal.has(entry(6).release_id)).toBe(false);
    expect(journal.releaseCount({ op: "op-aaaaaaaaaaa1" })).toBe(3);
    expect(journal.releaseCount({ scope: "acme", sid: "s0001" })).toBe(2);
    expect(journal.releaseCount({ scope: "acme" })).toBe(3);
    const day = new Date(NOW.getTime() - 24 * 60 * 60_000);
    expect(journal.releaseCount({ scope: "acme", since: day })).toBe(2);
    expect(journal.releaseCount({ scope: "acme", sid: "s0001", since: new Date(NOW.getTime() + 1) })).toBe(0);
  });

  it("a line exactly at since counts, one a millisecond before it does not (R5)", async () => {
    const dir = stateDir();
    const state = openState(input(dir));
    const since = new Date("2026-11-16T10:00:00.000Z");
    await state.appendJournal(entry(1, { at: "2026-11-16T09:59:59.999Z" }));
    await state.appendJournal(entry(2, { at: "2026-11-16T10:00:00.000Z" }));
    state.release();
    expect(state.journal().releaseCount({ scope: "acme", since })).toBe(1);
    expect(state.journal().releaseCount({ scope: "acme", since: new Date(since.getTime() + 1) })).toBe(0);
  });

  it("an id journaled already is not written again and answers false", async () => {
    const dir = stateDir();
    const state = openState(input(dir));
    expect(await state.appendJournal(entry(1))).toBe(true);
    state.release();
    const again = openState(input(dir));
    expect(await again.appendJournal(entry(1, { kind: "denied", reason: "replay", code: "sealed-holder-replay" }))).toBe(false);
    again.release();
    expect(lines(dir)).toHaveLength(1);
  });

  it("appends at once keep the writer's order and a valid chain; one id at once is written exactly once", async () => {
    const dir = stateDir();
    const state = openState(input(dir));
    const ids = Array.from({ length: 20 }, (_, index) => index + 1);
    await Promise.all(ids.map((id) => state.appendJournal(entry(id))));
    const same = await Promise.all(Array.from({ length: 5 }, () => state.appendJournal(entry(99))));
    state.release();
    expect(same.filter(Boolean)).toHaveLength(1);
    expect(lines(dir).map((line) => line.release_id)).toEqual([...ids, 99].map((id) => entry(id).release_id));
    const again = openState(input(dir));
    again.release();
    expect(again.journal().releaseCount({})).toBe(21);
  });
});

describe("the layout before the journal (V2, 16.16 4i's layout)", () => {
  function layoutOf(dir: string): string[] {
    return (JSON.parse(readFileSync(join(dir, "state.json"), "utf8")) as { layout: string[] }).layout;
  }

  function beforeJournal(dir: string): string {
    const state = openState(input(dir));
    state.release();
    rmSync(join(dir, JOURNAL_FILE));
    const file = JSON.parse(readFileSync(join(dir, "state.json"), "utf8")) as Record<string, unknown>;
    writeFileSync(join(dir, "state.json"), `${JSON.stringify({ ...file, layout: CORE_FILES.filter((name) => name !== JOURNAL_FILE) })}\n`, { mode: 0o600 });
    return state.current().state_id;
  }

  it("a state_dir of the 4e-2 layout gets an empty journal and the raised layout, and keeps its state", () => {
    const dir = stateDir();
    const id = beforeJournal(dir);
    const state = openState(input(dir));
    state.release();
    expect(state.started).toBe("existing");
    expect(state.current().state_id).toBe(id);
    expect(journalText(dir)).toBe("");
    expect(layoutOf(dir)).toEqual([...CORE_FILES]);
    expect(state.current().layout).toEqual([...CORE_FILES]);
  });

  it("an empty journal beside the 4e-2 layout (a start cut between the two writes) is raised; one with a line is corrupt", async () => {
    const dir = stateDir();
    beforeJournal(dir);
    writeFileSync(join(dir, JOURNAL_FILE), "", { mode: 0o600 });
    const state = openState(input(dir));
    state.release();
    expect(layoutOf(dir)).toEqual([...CORE_FILES]);
    const other = stateDir();
    const filled = openState(input(other));
    await filled.appendJournal(entry(1));
    filled.release();
    const kept = journalText(other);
    const file = JSON.parse(readFileSync(join(other, "state.json"), "utf8")) as Record<string, unknown>;
    writeFileSync(join(other, "state.json"), `${JSON.stringify({ ...file, layout: CORE_FILES.filter((name) => name !== JOURNAL_FILE) })}\n`, { mode: 0o600 });
    expect(codeOf(() => openState(input(other)))).toBe("sealed-holder-state-corrupt");
    expect(journalText(other)).toBe(kept);
  });

  it("a layout naming a core file twice is unknown, and so corrupt", () => {
    const dir = stateDir();
    openState(input(dir)).release();
    const file = JSON.parse(readFileSync(join(dir, "state.json"), "utf8")) as Record<string, unknown>;
    writeFileSync(join(dir, "state.json"), `${JSON.stringify({ ...file, layout: [...CORE_FILES.filter((name) => name !== JOURNAL_FILE), "pins"] })}\n`, { mode: 0o600 });
    expect(codeOf(() => openState(input(dir)))).toBe("sealed-holder-state-corrupt");
  });
});

describe("hash pins, highest n and confirmation at (16.6)", () => {
  const A = "a".repeat(64);
  const B = "b".repeat(64);

  it("keep the first hash, the highest n and the greatest at, each over a restart", async () => {
    const dir = stateDir();
    const state = openState(input(dir));
    await state.pinHash({ scope: "acme", sid: "s0001", n: 1, sha256: A });
    await state.pinHash({ scope: "acme", sid: "s0001", n: 1, sha256: A });
    await state.pinHash({ scope: "acme", sid: "s0001", n: 2, sha256: B });
    await state.raiseHighestN({ scope: "acme", sid: "s0001", n: 3 });
    await state.raiseHighestN({ scope: "acme", sid: "s0001", n: 2 });
    await state.raiseHighestN({ scope: "acme", sid: "s0002", n: 1 });
    await state.raiseConfirmAt({ scope: "acme", sid: "s0001", n: 1, at: "2026-11-17T09:00:00.000Z" });
    await state.raiseConfirmAt({ scope: "acme", sid: "s0001", n: 1, at: "2026-11-17T08:00:00.000Z" });
    await state.raiseConfirmAt({ scope: "acme", sid: "s0001", n: 2, at: "2026-11-17T07:00:00.000Z" });
    await state.raiseConfirmAt({ scope: "acme", sid: "s0001", n: 2, at: "2026-11-17T07:30:00.000Z" });
    state.release();
    const again = openState(input(dir));
    again.release();
    expect(again.hashPins()).toEqual([
      { scope: "acme", sid: "s0001", n: 1, sha256: A },
      { scope: "acme", sid: "s0001", n: 2, sha256: B },
    ]);
    expect([...again.highestN()].sort((a, b) => a.sid.localeCompare(b.sid))).toEqual([
      { scope: "acme", sid: "s0001", n: 3 },
      { scope: "acme", sid: "s0002", n: 1 },
    ]);
    expect([...again.confirmAt()].sort((a, b) => a.n - b.n)).toEqual([
      { scope: "acme", sid: "s0001", n: 1, at: "2026-11-17T09:00:00.000Z" },
      { scope: "acme", sid: "s0001", n: 2, at: "2026-11-17T07:30:00.000Z" },
    ]);
  });

  it("another hash for a pinned version is refused with sealed-hash-pin-conflict and the first stays (S4)", async () => {
    const dir = stateDir();
    const state = openState(input(dir));
    await state.pinHash({ scope: "acme", sid: "s0001", n: 1, sha256: A });
    await expect(state.pinHash({ scope: "acme", sid: "s0001", n: 1, sha256: B })).rejects.toMatchObject({ code: "sealed-hash-pin-conflict" });
    await state.pinHash({ scope: "acme", sid: "s0001", n: 2, sha256: B });
    state.release();
    const again = openState(input(dir));
    again.release();
    expect(again.hashPins()).toEqual([
      { scope: "acme", sid: "s0001", n: 1, sha256: A },
      { scope: "acme", sid: "s0001", n: 2, sha256: B },
    ]);
  });

  it.each(["highest-n.json", "confirm-at.json"])("%s unparsable or of another form is corrupt", (file) => {
    const dir = stateDir();
    openState(input(dir)).release();
    for (const text of ["{", '{"v":1}\n', '{"v":2,"highest":[],"confirm_at":[]}\n']) {
      writeFileSync(join(dir, file), text, { mode: 0o600 });
      expect(codeOf(() => openState(input(dir)))).toBe("sealed-holder-state-corrupt");
    }
  });
});
