import { gzipSync } from "node:zlib";

export interface ArchiveEntry {
  name: string;
  content: Buffer;
}

const BLOCK = 512;
const NAME_MAX = 100;

function writeString(header: Buffer, offset: number, length: number, value: string): void {
  const bytes = Buffer.from(value, "utf8");
  if (bytes.length > length) throw new RangeError(`tar field too long: ${value}`);
  bytes.copy(header, offset);
}

function writeOctal(header: Buffer, offset: number, length: number, value: number): void {
  writeString(header, offset, length, `${value.toString(8).padStart(length - 1, "0")}\0`);
}

/** One POSIX ustar header for a regular file (mode 0600, owner 0). */
function header(name: string, size: number, mtimeS: number): Buffer {
  if (Buffer.byteLength(name, "utf8") > NAME_MAX) throw new RangeError(`tar entry name too long: ${name}`);
  const block = Buffer.alloc(BLOCK);
  writeString(block, 0, NAME_MAX, name);
  writeOctal(block, 100, 8, 0o600);
  writeOctal(block, 108, 8, 0);
  writeOctal(block, 116, 8, 0);
  writeOctal(block, 124, 12, size);
  writeOctal(block, 136, 12, mtimeS);
  block.fill(0x20, 148, 156);
  writeString(block, 156, 1, "0");
  writeString(block, 257, 6, "ustar\0");
  writeString(block, 263, 2, "00");
  let sum = 0;
  for (const byte of block) sum += byte;
  writeString(block, 148, 8, `${sum.toString(8).padStart(6, "0")}\0 `);
  return block;
}

/**
 * A gzip-compressed POSIX ustar archive from node built-ins only (no dependency to audit).
 * Every entry is a regular file; `mtime` is the export time, so the archive bytes depend only on
 * the data and that time.
 */
export function tarGz(entries: readonly ArchiveEntry[], mtime: Date): Buffer {
  const mtimeS = Math.floor(mtime.getTime() / 1000);
  const parts: Buffer[] = [];
  for (const entry of entries) {
    parts.push(header(entry.name, entry.content.length, mtimeS), entry.content);
    const pad = (BLOCK - (entry.content.length % BLOCK)) % BLOCK;
    if (pad > 0) parts.push(Buffer.alloc(pad));
  }
  parts.push(Buffer.alloc(BLOCK * 2));
  return gzipSync(Buffer.concat(parts));
}
