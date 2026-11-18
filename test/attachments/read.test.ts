import { describe, expect, it } from "vitest";
import { pdfTextLayer, PDF_LIMITS } from "../../src/attachments/pdf.js";
import { isPdf, readAttachments, type FetchedAttachment, type NoText } from "../../src/attachments/read.js";
import { pdfBomb, pdfWithPages } from "../fixtures/feeders/pdf.js";

const OFFER = ["Angebot 2026-114 fuer die Werkhalle Nord", "Zahlungsziel dreissig Tage netto ab Rechnungsdatum"];

const attachment = (over: Partial<FetchedAttachment>): FetchedAttachment => ({ filename: "angebot.pdf", media_type: "application/pdf", size: null, external: null, bytes: null, ...over });

describe("the text layer of a PDF", () => {
  it("reads the words a PDF draws, page by page", async () => {
    const read = await pdfTextLayer(pdfWithPages([OFFER, ["Seite zwei mit einer Lieferadresse in Bremen"]]));
    expect(read.kind).toBe("text");
    const text = read.kind === "text" ? read.text : "";
    expect(text).toContain("Zahlungsziel dreissig Tage netto ab Rechnungsdatum");
    expect(text).toContain("Seite zwei mit einer Lieferadresse in Bremen");
  });

  it("finds no text layer in a scan, never an invented text", async () => {
    expect(await pdfTextLayer(pdfWithPages([[], []]))).toEqual({ kind: "none", reason: "no-text-layer" });
    expect(await pdfTextLayer(pdfWithPages([["S. 1"], []]))).toEqual({ kind: "none", reason: "no-text-layer" });
  });

  it("refuses what is not a PDF, too large, or broken, without throwing", async () => {
    expect(await pdfTextLayer(Buffer.from("MZ not a pdf"))).toEqual({ kind: "none", reason: "not-pdf" });
    expect(await pdfTextLayer(pdfWithPages([OFFER]), { ...PDF_LIMITS, maxBytes: 100 })).toEqual({ kind: "none", reason: "too-large" });
    expect(await pdfTextLayer(Buffer.from("%PDF-1.4\n1 0 obj << /Type /Catalog >> trailer garbage"))).toMatchObject({ kind: "none" });
  });

  it("kills the parsing process at the time limit", async () => {
    expect(await pdfTextLayer(pdfWithPages([OFFER]), { ...PDF_LIMITS, timeoutMs: 1 })).toEqual({ kind: "none", reason: "timeout" });
  });

  it("stops at the character limit", async () => {
    const read = await pdfTextLayer(pdfWithPages([OFFER, OFFER, OFFER]), { ...PDF_LIMITS, maxChars: 80 });
    expect(read.kind === "text" ? read.text.length : -1).toBe(80);
  });
});

describe("a PDF whose stream inflates far beyond its size", () => {
  it("is stopped at the memory bound of the parsing process, as too-much-memory, while a normal file still reads", async () => {
    const bomb = pdfBomb(400);
    expect(bomb.length).toBeLessThan(1024 * 1024);
    const limits = { ...PDF_LIMITS, maxGrowthBytes: 64 * 1024 * 1024 };
    expect(await pdfTextLayer(bomb, limits)).toEqual({ kind: "none", reason: "too-much-memory" });
    expect(await pdfTextLayer(pdfWithPages([OFFER]), limits)).toMatchObject({ kind: "text" });
    // The bound is the one given: a stream of 100 MB stops at 64 MiB and is read to its end under 1 GiB.
    const between = pdfBomb(100);
    expect(await pdfTextLayer(between, limits)).toEqual({ kind: "none", reason: "too-much-memory" });
    expect(await pdfTextLayer(between, { ...limits, maxGrowthBytes: 1024 * 1024 * 1024 })).toEqual({ kind: "text", text: "Hello world from the end of the stream" });
  }, 60_000);

  it("is parsed outside the calling process, which neither grows by the bound nor keeps anything after three stops", async () => {
    const bomb = pdfBomb(400);
    const first = process.memoryUsage.rss();
    let growth = 0;
    for (let n = 0; n < 3; n += 1) {
      const start = process.memoryUsage.rss();
      let peak = start;
      const watch = setInterval(() => {
        peak = Math.max(peak, process.memoryUsage.rss());
      }, 5);
      const read = await pdfTextLayer(bomb);
      clearInterval(watch);
      expect(read).toEqual({ kind: "none", reason: "too-much-memory" });
      growth = Math.max(growth, peak - start);
    }
    // Parsed in this process, every stop came only after it had grown by the whole bound of 256 MiB.
    expect(growth).toBeLessThan(64 * 1024 * 1024);
    expect(process.memoryUsage.rss() - first).toBeLessThan(64 * 1024 * 1024);
  }, 60_000);
});

describe("attachments of a source", () => {
  it("knows a PDF by type, or by name when no type was declared", () => {
    expect(isPdf({ filename: "x.bin", media_type: "application/pdf" })).toBe(true);
    expect(isPdf({ filename: "X.PDF", media_type: "application/octet-stream" })).toBe(true);
    expect(isPdf({ filename: "x.pdf", media_type: "image/png" })).toBe(false);
  });

  it("stores the text layer as text-layer, and every other attachment as a name, counting why", async () => {
    const reasons: NoText[] = [];
    const stored = await readAttachments(
      [attachment({ bytes: pdfWithPages([OFFER]) }), attachment({ filename: "scan.pdf", bytes: pdfWithPages([[]]) }), attachment({ filename: "plan.png", media_type: "image/png", bytes: Buffer.from("png") }), attachment({ filename: "lost.pdf" })],
      (reason) => reasons.push(reason),
    );
    expect(stored.map((a) => [a.filename, a.text_origin])).toEqual([["angebot.pdf", "text-layer"], ["scan.pdf", null], ["plan.png", null], ["lost.pdf", null]]);
    expect(stored[0]?.text).toContain("Werkhalle Nord");
    expect(reasons).toEqual(["no-text-layer", "no-bytes"]);
  });
});
