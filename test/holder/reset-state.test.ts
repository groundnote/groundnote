import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { openState } from "../../src/holder/state.js";
import type * as AtomicFile from "../../src/sealed/atomic-file.js";
import { resetState, resume, type ResumeInput } from "../../src/holder/stop.js";
import { KEYGEN } from "../helpers/sealed-keys.js";
import { tempDir } from "../support/db.js";

// `keyholder reset-state` cut between its two writes (architecture.md §16.16, 4f-1e-2b-1 point 5): the write of
// `manifest.json` fails once on demand, every other write goes through. Every directory is a fresh tmpdir, every value invented.

const cut = vi.hoisted(() => ({ manifest: false }));

vi.mock("../../src/sealed/atomic-file.js", async (original) => {
  const actual = await original<typeof AtomicFile>();
  return {
    ...actual,
    writeAtomically: (dir: string, name: string, content: string, options?: { exclusive?: boolean }) => {
      if (cut.manifest && name === "manifest.json") throw new Error("invented crash");
      actual.writeAtomically(dir, name, content, options);
    },
  };
});

const START = new Date("2026-11-17T09:00:00.000Z");

function input(dir: string): ResumeInput {
  return { dir, instance: "inst-a", holder: "h-abcd1234", now: START, uid: process.getuid?.() ?? -1, host: { machine: "machine-a", boot: "boot-now", local: "a".repeat(64) }, keygen: () => KEYGEN };
}

const json = (dir: string, name: string): Record<string, unknown> => JSON.parse(readFileSync(join(dir, name), "utf8")) as Record<string, unknown>;

describe("reset-state writes the state before it empties manifest.json (4f-1e-2b-1 point 5)", () => {
  it("cut after the state, it leaves a fresh state and manifest.json as it was; a second reset-state empties it", async () => {
    const dir = join(tempDir("holder-reset-"), "state");
    openState(input(dir)).release();
    await resume(input(dir));
    const bound = { v: 1, seq: 4, sha256: "c".repeat(64), at: "2026-11-17T08:50:00.000Z", since: START.toISOString(), seen_at: START.toISOString(), after_fresh: false, overdue_alarm_at: null };
    writeFileSync(join(dir, "manifest.json"), `${JSON.stringify(bound)}\n`, { mode: 0o600 });
    const before = json(dir, "state.json");
    expect(before.fresh).toBe(false);

    cut.manifest = true;
    try {
      await expect(resetState(input(dir))).rejects.toThrow("invented crash");
    } finally {
      cut.manifest = false;
    }
    expect(json(dir, "state.json")).toMatchObject({ fresh: true });
    expect(json(dir, "state.json").state_id).not.toBe(before.state_id);
    expect(json(dir, "manifest.json")).toEqual(bound);

    await resetState(input(dir));
    expect(json(dir, "manifest.json")).toMatchObject({ seq: null, sha256: null, at: null, after_fresh: true });
  });
});
