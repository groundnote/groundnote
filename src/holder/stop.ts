import { randomBytes } from "node:crypto";
import { closeSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { Instant } from "../domain/schemas.js";
import { writeAtomically } from "../sealed/atomic-file.js";
import { HolderError } from "./config.js";
import { HeldRevocations, unlistedScopes } from "./revocations.js";
import { openState, spoolFresh, STOP_DIR, type OpenStateInput } from "./state.js";

/**
 * The holder stop (docs/architecture.md §16.14 4d-2, P15, T1, U3, U5, U7): one file per stop in `stop.d/`, outside the
 * lock, so `keyholder stop` works whether or not `run` holds the state. `run` reads `stop.d/` fresh from disk at every
 * gate; a stop it cannot read counts as set, and one it has seen stays set in that process when its file goes.
 * `keyholder resume` takes the lock and removes exactly the files it read and checked.
 */

export const StopFile = z.object({ v: z.literal(1), reason: z.string().min(1).max(500), at: Instant, by: z.enum(["person", "holder"]) }).strict();
export type StopFile = z.infer<typeof StopFile>;

function errnoOf(error: unknown): string | undefined {
  return error instanceof Error && "code" in error && typeof error.code === "string" ? error.code : undefined;
}

function syncDirectory(dir: string): void {
  const fd = openSync(dir, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** Adds a stop with a unique name (temporary file with `O_EXCL`, sync, link, directory sync); never waits for the lock. */
export function addStop(stateDir: string, stop: { reason: string; by: StopFile["by"]; now: Date }): string {
  const dir = join(stateDir, STOP_DIR);
  try {
    mkdirSync(dir, { mode: 0o700 });
    syncDirectory(stateDir);
  } catch (error) {
    if (errnoOf(error) !== "EEXIST") throw error;
  }
  const name = `stop-${String(stop.now.getTime())}-${randomBytes(8).toString("hex")}.json`;
  const file: StopFile = StopFile.parse({ v: 1, reason: stop.reason, at: stop.now.toISOString(), by: stop.by });
  writeAtomically(dir, name, `${JSON.stringify(file)}\n`, { exclusive: true });
  return name;
}

/** What `stop.d/` holds now: each stop by name, `null` where it cannot be read or parsed; `unreadable` for the directory. */
export interface StopRead {
  stops: Map<string, StopFile | null>;
  unreadable: boolean;
}

/** Files starting with `.` are temporary files of a write in progress, not yet a stop. */
export function readStops(stateDir: string): StopRead {
  const dir = join(stateDir, STOP_DIR);
  let names: string[];
  try {
    names = readdirSync(dir).filter((name) => !name.startsWith("."));
  } catch (error) {
    if (errnoOf(error) === "ENOENT") return { stops: new Map(), unreadable: false };
    return { stops: new Map(), unreadable: true };
  }
  const stops = new Map<string, StopFile | null>();
  for (const name of names.sort()) stops.set(name, parseStop(join(dir, name)));
  return { stops, unreadable: false };
}

/** A stop file, or null where it cannot be read or is no stop: it counts as set all the same (U5). */
function parseStop(path: string): StopFile | null {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    if (errnoOf(error) !== undefined) return null;
    throw error;
  }
  try {
    const result = StopFile.safeParse(JSON.parse(text));
    return result.success ? result.data : null;
  } catch (error) {
    if (error instanceof SyntaxError) return null;
    throw error;
  }
}

/** The stop as one `run` sees it: read fresh at every `check`, and once set it stays set in this process (U5). */
export class StopWatch {
  private readonly seen = new Set<string>();
  private set = false;

  constructor(private readonly stateDir: string) {}

  /** Reads `stop.d/` from disk; `added` are the stops not seen before in this process. */
  check(): { stopped: boolean; added: string[] } {
    const read = readStops(this.stateDir);
    // A `stop.d/` it cannot list is one stop of its own, under a name no file can have.
    const names = read.unreadable ? [".unreadable"] : [...read.stops.keys()];
    const added = names.filter((name) => !this.seen.has(name));
    for (const name of added) this.seen.add(name);
    if (names.length > 0) this.set = true;
    return { stopped: this.set, added };
  }
}

/** Removes exactly the stops of `read` by their names (U3); a stop added since that read stays. Returns the names. */
export function liftStops(stateDir: string, read: StopRead): string[] {
  const names = [...read.stops.keys()];
  for (const name of names) rmSync(join(stateDir, STOP_DIR, name));
  if (names.length > 0) syncDirectory(join(stateDir, STOP_DIR));
  return names;
}

/**
 * `keygen`: the checked `ssh-keygen` of the holder's file, which checks each list's signature (4h); asked only out of a
 * fresh state with a served scope, so lifting a stop needs no `ssh-keygen`.
 */
export interface ResumeInput extends OpenStateInput {
  keygen: () => string;
}

/**
 * What `resume` lifted, and the last accepted manifest of `manifest.json` at this moment, the holder's own (S8,
 * 4f-1e-2b-2 point 3, decided by the orchestrator, 2026-11-17); the command adds the switch of the holder's file. Which
 * manifest binds after a fresh state the event `sealed-manifest-accepted` names.
 */
export interface ResumeResult {
  removed: string[];
  fresh_lifted: boolean;
  manifest: { seq: number; at: string } | null;
}

/**
 * Lifts the stop and the fresh state, only while no `run` holds the lock (`sealed-holder-state-busy`). A compare-and-swap
 * (U3): every stop it read must parse, and it removes exactly those names, so a stop added meanwhile stays. Out of a
 * fresh state it refuses while a served scope lacks its `SealedRevocationList` for this `state_id` that passes
 * `unlistedScopes` (16.14 4h, U1): `sealed-holder-fresh-unlisted` with the scopes that lack it.
 */
export async function resume(input: ResumeInput): Promise<ResumeResult> {
  const state = openState(input);
  try {
    const read = readStops(input.dir);
    if (read.unreadable) throw new HolderError("sealed-holder-state-permissions", `${join(input.dir, STOP_DIR)} cannot be read`);
    const unparsed = [...read.stops].filter(([, stop]) => stop === null).map(([name]) => name);
    if (unparsed.length > 0) throw new HolderError("sealed-holder-state-corrupt", `stop files that do not parse: ${unparsed.join(", ")}`);
    const current = state.current();
    const served = current.fresh ? state.servedScopes() : [];
    const unlisted = served.length > 0 ? await unlistedScopes({ state, held: new HeldRevocations(state), keygen: input.keygen(), instance: input.instance, holder: input.holder }, served) : [];
    if (unlisted.length > 0) {
      throw new HolderError("sealed-holder-fresh-unlisted", `no SealedRevocationList for state ${current.state_id} in: ${unlisted.join(", ")}`);
    }
    const removed = liftStops(input.dir, read);
    if (current.fresh) await state.setState({ ...current, fresh: false });
    const manifest = state.integrity()?.manifest ?? null;
    return { removed, fresh_lifted: current.fresh, manifest: manifest === null ? null : { seq: manifest.seq, at: manifest.at } };
  } finally {
    state.release();
  }
}

/**
 * `keyholder reset-state` after a restore of `state_dir` (U4): keeps the files, writes a new `state_id` and `fresh: true`,
 * then empties `manifest.json` where it is there (16.16 4f-1e-2). The state first (4f-1e-2b-1 point 5): a crash between
 * the two leaves a fresh state with the old lower bound, which is stricter, and a second `reset-state` empties it.
 * `manifest_emptied`: `manifest.json` was there and holds no manifest now (4f-1e-2b-2 point 5).
 */
export async function resetState(input: OpenStateInput): Promise<{ state_id: string; manifest_emptied: boolean }> {
  const state = openState(input);
  try {
    const next = { ...state.current(), state_id: randomBytes(16).toString("hex"), created_at: input.now.toISOString(), fresh: true };
    await state.writer.run(() => {
      spoolFresh(input.dir, input);
    });
    await state.setState(next);
    const emptied = await state.emptyIntegrity();
    return { state_id: next.state_id, manifest_emptied: emptied };
  } finally {
    state.release();
  }
}
