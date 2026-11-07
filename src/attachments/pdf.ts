import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";

/**
 * The text layer of a PDF (decision 4 on intelligence, docs/memory.md "Addendum"): what the file says
 * in its own text objects, never OCR. A scanned page has no text layer, and its text comes from a
 * document store instead (`paperless.ts`). The file is foreign input: pdf.js 6 evaluates no code, fonts
 * are not loaded, it parses in a worker with its own heap, and size, pages, characters, memory and
 * time are bounded; anything it cannot do gives "no text", never a throw.
 */

export interface PdfLimits {
  maxBytes: number;
  maxPages: number;
  /** The most a stored attachment text holds (`AttachmentIn.text`). */
  maxChars: number;
  timeoutMs: number;
  /**
   * How far the resident memory of the process may grow while one file is parsed. The decoded streams
   * of pdf.js are buffers outside the worker's heap, so its heap limit does not bound them: a small file
   * whose stream inflates to gigabytes would take the whole service down.
   */
  maxGrowthBytes: number;
}

export const PDF_LIMITS: PdfLimits = { maxBytes: 25 * 1024 * 1024, maxPages: 500, maxChars: 2_000_000, timeoutMs: 30_000, maxGrowthBytes: 256 * 1024 * 1024 };

/** How often the memory of the process is looked at while a worker parses. */
const MEMORY_PROBE_MS = 10;

/** Fewer letters than this per page on average: a scan with a stray caption, not a text layer. */
const MIN_LETTERS_PER_PAGE = 20;

const PDF_MAGIC = "%PDF-";
/** Resolved here, so the worker loads exactly the pinned build this package depends on. */
const PDFJS_URL = pathToFileURL(createRequire(import.meta.url).resolve("pdfjs-dist/legacy/build/pdf.mjs")).href;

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
 * timer. It runs in a worker of its own instead, with a heap limit, and is terminated at the time limit.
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
        if (chars + text.length >= workerData.maxChars) break;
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

type WorkerAnswer = { ok: true; texts: string[] } | { ok: false; encrypted: boolean };

/**
 * One file at a time in the whole process: the memory bound is measured on the process, and two parses
 * at once would each be allowed the full growth.
 */
let queue: Promise<unknown> = Promise.resolve();

function oneAtATime<T>(run: () => Promise<T>): Promise<T> {
  const next = queue.then(run, run);
  queue = next.catch(() => undefined);
  return next;
}

function parseInWorker(bytes: Uint8Array, limits: PdfLimits): Promise<WorkerAnswer | "timeout" | "too-much-memory"> {
  return new Promise((resolve) => {
    const worker = new Worker(WORKER_SOURCE, {
      eval: true,
      workerData: { module: PDFJS_URL, bytes: new Uint8Array(bytes), maxPages: limits.maxPages, maxChars: limits.maxChars },
      resourceLimits: { maxOldGenerationSizeMb: WORKER_HEAP_MB, maxYoungGenerationSizeMb: 32 },
      stdout: true,
      stderr: true,
    });
    // Whatever pdf.js prints may quote the file: read and dropped, never passed to the log.
    worker.stdout.resume();
    worker.stderr.resume();
    const baseline = process.memoryUsage.rss();
    let settled = false;
    const settle = (answer: WorkerAnswer | "timeout" | "too-much-memory"): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearInterval(probe);
      // The next file starts only once this worker is gone, so its memory is not counted as the next one's.
      worker.terminate().then(
        () => {
          resolve(answer);
        },
        () => {
          resolve(answer);
        },
      );
    };
    const timer = setTimeout(() => {
      settle("timeout");
    }, limits.timeoutMs);
    // The worker's own thread is busy decoding; this thread watches the process from outside.
    const probe = setInterval(() => {
      if (process.memoryUsage.rss() - baseline > limits.maxGrowthBytes) settle("too-much-memory");
    }, MEMORY_PROBE_MS);
    worker.once("message", (answer: WorkerAnswer) => {
      settle(answer);
    });
    worker.once("error", () => {
      settle({ ok: false, encrypted: false });
    });
    worker.once("exit", () => {
      settle({ ok: false, encrypted: false });
    });
  });
}

/** The text layer of `bytes`, or why there is none. */
export async function pdfTextLayer(bytes: Uint8Array, limits: PdfLimits = PDF_LIMITS): Promise<PdfText> {
  if (!startsAsPdf(bytes)) return { kind: "none", reason: "not-pdf" };
  if (bytes.length > limits.maxBytes) return { kind: "none", reason: "too-large" };
  const answer = await oneAtATime(() => parseInWorker(bytes, limits));
  if (answer === "timeout" || answer === "too-much-memory") return { kind: "none", reason: answer };
  if (!answer.ok) return { kind: "none", reason: answer.encrypted ? "encrypted" : "unreadable" };
  const joined = tidy(answer.texts.join("\n\n")).slice(0, limits.maxChars);
  if (letterCount(joined) < MIN_LETTERS_PER_PAGE * Math.max(answer.texts.length, 1)) return { kind: "none", reason: "no-text-layer" };
  return { kind: "text", text: joined };
}
