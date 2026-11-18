import type * as Cp from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { pdfTextLayer, PDF_LIMITS } from "../../src/attachments/pdf.js";
import { pdfBomb, pdfWithPages } from "../fixtures/feeders/pdf.js";

// The parsing process of `pdf.ts` when it fails, answers nonsense or is not listened to: `node:child_process`
// passes through, except where a test replaces the next spawn. Every value is invented.

type Spawn = (command: string, args: readonly string[], options: Cp.SpawnOptions) => ChildProcess;

/** `next`: replaces the next spawn, given Node's own. */
const faults = vi.hoisted(() => ({ next: null as ((real: Spawn, command: string, args: readonly string[], options: Cp.SpawnOptions) => ChildProcess) | null }));

vi.mock("node:child_process", async (importOriginal) => {
  const real = await importOriginal<typeof Cp>();
  const realSpawn: Spawn = (command, args, options) => real.spawn(command, args, options);
  return {
    ...real,
    spawn: (command: string, args: readonly string[], options: Cp.SpawnOptions): ChildProcess => {
      const next = faults.next;
      faults.next = null;
      return next === null ? realSpawn(command, args, options) : next(realSpawn, command, args, options);
    },
  };
});

afterEach(() => {
  faults.next = null;
  vi.useRealTimers();
});

const UNREADABLE = { kind: "none", reason: "unreadable" };
const PDF = pdfWithPages([["Lieferung am Montag an die Halle Nord, Tor zwei"]]);

/** A parsing process that answers `value` to its task and nothing else. */
function answering(value: unknown): void {
  faults.next = (real, command, _args, options) => real(command, ["-e", `process.once("message", () => process.send(${JSON.stringify(value)}))`], options);
}

/** The real parsing process, whose exit is reported and whose answer the service never hears. */
function deaf(): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
  return new Promise((resolve) => {
    faults.next = (real, command, args, options) => {
      const child = real(command, args, options);
      child.once("exit", (code, signal) => {
        resolve({ code, signal });
      });
      // pdf.ts adds its listeners right after the spawn returns, before any microtask.
      queueMicrotask(() => child.removeAllListeners("message"));
      return child;
    };
  });
}

describe("the parsing process of a PDF", () => {
  it("gives unreadable when the system refuses the process, without throwing", async () => {
    faults.next = () => {
      throw Object.assign(new Error("spawn ENOMEM"), { code: "ENOMEM" });
    };
    expect(await pdfTextLayer(PDF)).toEqual(UNREADABLE);
  });

  it("gives unreadable when the process never started and has no channel, as when the file descriptors ran out", async () => {
    // Node answers EMFILE and ENFILE with a process that has no channel (no `send`) and reports the failure as an
    // `error` event. A missing program without an IPC slot gives the same, from Node itself rather than from a fake.
    faults.next = (real, _command, _args, options) => {
      const child = real("/nonexistent/groundnote-node", [], { ...options, stdio: "ignore" });
      expect(child.connected).toBe(false);
      return child;
    };
    expect(await pdfTextLayer(PDF)).toEqual(UNREADABLE);
  });

  it("takes only the answers the process can give, within the limits", async () => {
    const limits = { ...PDF_LIMITS, maxPages: 2, maxChars: 60 };
    const nonsense: unknown[] = [
      null,
      1,
      "text",
      { ok: true, texts: 1 },
      { ok: true, texts: [1] },
      { ok: false },
      { ok: true, texts: ["Lieferung am Montag an die Halle Nord"], extra: 1 },
      { ok: true, texts: ["x".repeat(61)] },
      { ok: true, texts: ["Tor eins", "Tor zwei", "Tor drei"] },
    ];
    for (const value of nonsense) {
      answering(value);
      expect(await pdfTextLayer(PDF, limits), JSON.stringify(value)).toEqual(UNREADABLE);
    }
    answering({ ok: true, texts: ["Lieferung am Montag an die Halle Nord, Tor zwei"] });
    expect(await pdfTextLayer(PDF, limits)).toEqual({ kind: "text", text: "Lieferung am Montag an die Halle Nord, Tor zwei" });
  });

  it("stops itself at the memory bound and exits, even when the service does not take its answer", async () => {
    const exit = deaf();
    // Its answer is lost, so the service learns only that the process ended, long before its own 30 s.
    expect(await pdfTextLayer(pdfBomb(400), { ...PDF_LIMITS, maxGrowthBytes: 64 * 1024 * 1024 })).toEqual(UNREADABLE);
    expect(await exit).toEqual({ code: 0, signal: null });
  }, 60_000);

  it("keeps its own time limit, even when the service's timer does not run", async () => {
    // The service's timer is frozen, so only the process's own limit can answer timeout.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    expect(await pdfTextLayer(pdfBomb(400), { ...PDF_LIMITS, timeoutMs: 300, maxGrowthBytes: 1024 * 1024 * 1024 })).toEqual({ kind: "none", reason: "timeout" });
  }, 60_000);

  it("may read the pdf.js package under its flags, and no other file", async () => {
    const outside = fileURLToPath(new URL("../../package.json", import.meta.url));
    faults.next = (real, command, args, options) => {
      const flags = args.slice(0, args.indexOf("-e"));
      const probe = `const fs = require("node:fs");
const read = (path) => { try { fs.readFileSync(path); return "gelesen"; } catch (error) { return error.code; } };
process.once("message", (task) => process.send({ ok: true, texts: [read(${JSON.stringify(outside)}) + " " + read(new URL(task.workerData.module)) + " Zeichen der Probe"] }));`;
      return real(command, [...flags, "-e", probe], options);
    };
    expect(await pdfTextLayer(PDF)).toEqual({ kind: "text", text: "ERR_ACCESS_DENIED gelesen Zeichen der Probe" });
  });
});
