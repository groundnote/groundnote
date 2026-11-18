// Runs inside the image of test/image/pdf-memory.image.test.ts (`docker run … node /test/pdf-memory-probe.mjs`):
// reads one PDF bomb several times with the shipped `pdfTextLayer` and prints, as one JSON line, the
// resident memory of this process before the first read and after each one, with each read's reason.
//
//   node pdf-memory-probe.mjs <bomb.pdf> <count>
import { readFileSync } from "node:fs";
import { pdfTextLayer } from "/app/dist/attachments/pdf.js";

const [file, count] = process.argv.slice(2);
const bomb = new Uint8Array(readFileSync(file));
const start = process.memoryUsage.rss();
const reads = [];
for (let n = 0; n < Number(count); n += 1) {
  const read = await pdfTextLayer(bomb);
  reads.push({ reason: read.kind === "none" ? read.reason : "text", rss: process.memoryUsage.rss() });
}
console.log(JSON.stringify({ start, reads }));
