import { spawn, type ChildProcess } from "node:child_process";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod";

/**
 * The text layer of a PDF (decision 4 on intelligence, docs/memory.md "Addendum"): what the file says
 * in its own text objects, never OCR. A scanned page has no text layer, and its text comes from a
 * document store instead (`paperless.ts`). The file is foreign input: pdf.js 6 evaluates no code, fonts
 * are not loaded, it parses in a process of its own with an empty environment and Node's permission
 * model, and size, pages, characters, memory and time are bounded; anything it cannot do gives "no
 * text", never a throw.
 */

export interface PdfLimits {
  maxBytes: number;
  maxPages: number;
  /** The most a stored attachment text holds (`AttachmentIn.text`). */
  maxChars: number;
  timeoutMs: number;
  /**
   * How far the resident memory of the parsing process may grow while it reads its file. The decoded
   * streams of pdf.js are buffers outside the worker's heap, so its heap limit does not bound them: a
   * small file whose stream inflates to gigabytes would take the whole machine down.
   */
  maxGrowthBytes: number;
}

export const PDF_LIMITS: PdfLimits = { maxBytes: 25 * 1024 * 1024, maxPages: 500, maxChars: 2_000_000, timeoutMs: 30_000, maxGrowthBytes: 256 * 1024 * 1024 };

/** How often the parsing process looks at its own memory while its worker parses. */
const MEMORY_PROBE_MS = 10;

/** Fewer letters than this per page on average: a scan with a stray caption, not a text layer. */
const MIN_LETTERS_PER_PAGE = 20;

const PDF_MAGIC = "%PDF-";
/** Resolved here, so the worker loads exactly the pinned build this package depends on. */
const PDFJS_PATH = createRequire(import.meta.url).resolve("pdfjs-dist/legacy/build/pdf.mjs");
const PDFJS_URL = pathToFileURL(PDFJS_PATH).href;
/** The package root of that build (`legacy/build/pdf.mjs` lies two levels below it): all the parsing process may read. */
const PDFJS_DIR = join(dirname(PDFJS_PATH), "..", "..");

export type PdfText = { kind: "text"; text: string } | { kind: "none"; reason: PdfNoText };
export type PdfNoText = "not-pdf" | "too-large" | "too-much-memory" | "unreadable" | "encrypted" | "no-text-layer" | "timeout";

function startsAsPdf(bytes: Uint8Array): boolean {
  // The header may follow up to 1024 bytes of junk (PDF 32000-1, 7.5.2).
  const head = Buffer.from(bytes.subarray(0, 1024)).toString("latin1");
  return head.includes(PDF_MAGIC);
}

function letterCount(text: string): number {
  return (text.match(/\p{L}/gu) ?? []).length;
}

/** Collapses runs of spaces and blank lines, keeps line breaks: the quote check reads words, a page reads lines. */
function tidy(text: string): string {
  return text
    .replace(/[ \t\u00a0]+/g, " ")
    .split("\n")
    .map((line) => line.trim())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/**
 * pdf.js parses in the calling thread under Node, so a hostile file could hold the event loop past any
 * timer. It runs in a worker with a heap limit instead, inside the parsing process (`CHILD_SOURCE`).
 * Plain JavaScript in a string, so the same code runs from the build and under the test runner.
 */
const WORKER_SOURCE = `
const { parentPort, workerData } = require("node:worker_threads");
(async () => {
  const pdfjs = await import(workerData.module);
  const task = pdfjs.getDocument({ data: workerData.bytes, disableFontFace: true, useSystemFonts: false, enableXfa: false, stopAtErrors: false, verbosity: 0 });
  try {
    const doc = await task.promise;
    const pages = Math.min(doc.numPages, workerData.maxPages);
    const texts = [];
    let chars = 0;
    for (let n = 1; n <= pages && chars < workerData.maxChars; n += 1) {
      const page = await doc.getPage(n);
      const content = await page.getTextContent();
      let text = "";
      for (const item of content.items) {
        if (typeof item.str === "string") text += item.str;
        if (item.hasEOL === true) text += "\\n";
        if (chars + text.length >= workerData.maxChars) {
          text = text.slice(0, workerData.maxChars - chars);
          break;
        }
      }
      page.cleanup();
      texts.push(text);
      chars += text.length;
    }
    parentPort.postMessage({ ok: true, texts });
  } catch (error) {
    parentPort.postMessage({ ok: false, encrypted: error !== null && typeof error === "object" && error.name === "PasswordException" });
  } finally {
    await task.destroy();
  }
})();
`;

/** Heap of the parsing worker; a file that needs more is refused as unreadable. */
const WORKER_HEAP_MB = 256;

/**
 * The parsing process: it starts the worker, watches its own resident memory from its main thread while
 * the worker's thread is busy decoding, and keeps its own time limit. At its first answer it terminates
 * the worker and exits once the answer is sent, so it stops at its bounds even while the service's event
 * loop is blocked. A process rather than a worker of the service: under glibc the decoded streams land in
 * a malloc arena of the worker's thread, and freeing them leaves that arena's pages resident for the life
 * of the process (about 440 MB after two stopped bombs, given back only by `malloc_trim`); the end of a
 * process gives them back on every allocator.
 *
 * Its environment is empty, so the service's keys are not in it. Node's permission model lets it, and the
 * worker inside it, read only the pdf.js package: no other file (not `/proc/<service>/environ`, the data
 * or the keys), no write, no process and no native addon. It does not bound the network, Unix sockets
 * included, and the process runs as the service's user; Node calls the model a seat belt, not a sandbox
 * against code that already runs, so the first defence stays that pdf.js evaluates no code.
 */
const CHILD_SOURCE = `
const { Worker } = require("node:worker_threads");
process.once("disconnect", () => process.exit(0));
process.once("message", (task) => {
  const baseline = process.memoryUsage.rss();
  let answered = false;
  const worker = new Worker(task.worker, { eval: true, workerData: task.workerData, resourceLimits: task.resourceLimits });
  const probe = setInterval(() => {
    if (process.memoryUsage.rss() - baseline > task.maxGrowthBytes) answer("too-much-memory");
  }, task.probeMs);
  const deadline = setTimeout(() => answer("timeout"), task.timeoutMs);
  function answer(value) {
    if (answered) return;
    answered = true;
    clearInterval(probe);
    clearTimeout(deadline);
    worker.terminate();
    process.send(value, () => process.exit(0));
  }
  worker.once("message", answer);
  worker.once("error", () => answer({ ok: false, encrypted: false }));
  worker.once("exit", () => answer({ ok: false, encrypted: false }));
});
`;

/** The flags of the parsing process: Node's permission model, with reading the pdf.js package and one worker allowed. */
const CHILD_FLAGS = ["--permission", `--allow-fs-read=${PDFJS_DIR}`, "--allow-worker"];

type WorkerAnswer = { ok: true; texts: string[] } | { ok: false; encrypted: boolean };
type ParseAnswer = WorkerAnswer | "timeout" | "too-much-memory";

const UNREADABLE: WorkerAnswer = { ok: false, encrypted: false };

const childAnswerSchema = z.union([
  z.enum(["timeout", "too-much-memory"]),
  z.strictObject({ ok: z.literal(false), encrypted: z.boolean() }),
  z.strictObject({ ok: z.literal(true), texts: z.array(z.string()) }),
]);

/**
 * What the parsing process answered, if it is an answer it can give within `limits`: it read foreign
 * input, so anything else (another shape, more pages or characters than the worker passes on) is unreadable.
 */
function childAnswer(value: unknown, limits: PdfLimits): ParseAnswer {
  const parsed = childAnswerSchema.safeParse(value);
  if (!parsed.success) return UNREADABLE;
  const answer = parsed.data;
  if (typeof answer === "string" || !answer.ok) return answer;
  if (answer.texts.length > limits.maxPages) return UNREADABLE;
  const chars = answer.texts.reduce((sum, text) => sum + text.length, 0);
  return chars > limits.maxChars ? UNREADABLE : answer;
}

/**
 * One file at a time in the whole service: each parsing process may grow by the full bound, and two at
 * once would double what the machine has to hold.
 */
let queue: Promise<unknown> = Promise.resolve();

function oneAtATime<T>(run: () => Promise<T>): Promise<T> {
  const next = queue.then(run, run);
  queue = next.catch(() => undefined);
  return next;
}

function parseInChild(bytes: Uint8Array, limits: PdfLimits): Promise<ParseAnswer> {
  return new Promise((resolve) => {
    let child: ChildProcess;
    try {
      // Whatever pdf.js prints may quote the file: stdout and stderr go nowhere, never to the log.
      child = spawn(process.execPath, [...CHILD_FLAGS, "-e", CHILD_SOURCE], { env: {}, stdio: ["ignore", "ignore", "ignore", "ipc"], serialization: "advanced" });
    } catch {
      // Node throws when the system refuses the process (ENOMEM and the like): no parse, not a throw.
      resolve(UNREADABLE);
      return;
    }
    let answer: ParseAnswer | undefined;
    const settle = (value: ParseAnswer): void => {
      if (answer !== undefined) return;
      answer = value;
      clearTimeout(timer);
      child.kill("SIGKILL");
    };
    // The next file starts only once this process is gone, so its memory is never held next to the next one's.
    const finish = (): void => {
      settle(UNREADABLE);
      resolve(answer ?? UNREADABLE);
    };
    // The process keeps the same limit itself; this one also covers a process that hangs before it starts.
    const timer = setTimeout(() => {
      settle("timeout");
    }, limits.timeoutMs);
    child.once("message", (value: unknown) => {
      settle(childAnswer(value, limits));
    });
    // `close` comes after the exit and after the last message; a process that never started gives only `error`.
    child.once("close", finish);
    child.once("error", finish);
    // Without file descriptors (EMFILE, ENFILE) Node gives a process without a channel and reports it as `error`.
    if (!child.connected) return;
    const task = {
      worker: WORKER_SOURCE,
      workerData: { module: PDFJS_URL, bytes, maxPages: limits.maxPages, maxChars: limits.maxChars },
      resourceLimits: { maxOldGenerationSizeMb: WORKER_HEAP_MB, maxYoungGenerationSizeMb: 32 },
      maxGrowthBytes: limits.maxGrowthBytes,
      timeoutMs: limits.timeoutMs,
      probeMs: MEMORY_PROBE_MS,
    };
    child.send(task, (error) => {
      if (error !== null) settle(UNREADABLE);
    });
  });
}

/** The text layer of `bytes`, or why there is none. */
export async function pdfTextLayer(bytes: Uint8Array, limits: PdfLimits = PDF_LIMITS): Promise<PdfText> {
  if (!startsAsPdf(bytes)) return { kind: "none", reason: "not-pdf" };
  if (bytes.length > limits.maxBytes) return { kind: "none", reason: "too-large" };
  const answer = await oneAtATime(() => parseInChild(bytes, limits));
  if (answer === "timeout" || answer === "too-much-memory") return { kind: "none", reason: answer };
  if (!answer.ok) return { kind: "none", reason: answer.encrypted ? "encrypted" : "unreadable" };
  const joined = tidy(answer.texts.join("\n\n")).slice(0, limits.maxChars);
  if (letterCount(joined) < MIN_LETTERS_PER_PAGE * Math.max(answer.texts.length, 1)) return { kind: "none", reason: "no-text-layer" };
  return { kind: "text", text: joined };
}
