import { createInterface, type Interface } from "node:readline";
import { CommandError, type Stdin } from "./cli-io.js";

export interface LineReader {
  /** The next line; lines that came in one block (pasted) wait their turn instead of being dropped. */
  next(): Promise<string>;
  /** Detaches from the input, so a later raw read (a secret) never lands in the line queue. */
  release(): void;
}

/**
 * One readline interface per run, not per prompt: a block of pasted lines arrives in one chunk, and an interface closed
 * after its first line drops the rest. Between prompts the input is paused, so it never keeps the process alive.
 */
export function lineReader(input: NodeJS.ReadableStream): LineReader {
  const queued: string[] = [];
  let lines: Interface | undefined;
  let waiting: { done: (line: string) => void; fail: (error: Error) => void } | undefined;
  let closed = false;
  const open = (): Interface => {
    const opened = createInterface({ input, terminal: false });
    opened.on("line", (line) => {
      const taker = waiting;
      if (taker === undefined) {
        queued.push(line);
        return;
      }
      waiting = undefined;
      opened.pause();
      taker.done(line);
    });
    opened.on("close", () => {
      closed = true;
      waiting?.fail(new CommandError("aborted", "input aborted"));
      waiting = undefined;
    });
    return opened;
  };
  return {
    next() {
      const line = queued.shift();
      if (line !== undefined) return Promise.resolve(line);
      if (closed) return Promise.reject(new CommandError("aborted", "input aborted"));
      const reader = (lines ??= open());
      return new Promise((done, fail) => {
        waiting = { done, fail };
        reader.resume();
      });
    },
    release() {
      lines?.removeAllListeners("close");
      lines?.close();
      lines = undefined;
    },
  };
}

/** The process's stdin: piped text up to EOF, one terminal line with echo off (secrets never in argv), or one with echo. */
export function processStdin(writePrompt: (text: string) => void): Stdin {
  const stdin = process.stdin;
  const lines = lineReader(stdin);
  return {
    isTTY: stdin.isTTY,
    async readAll() {
      const chunks: Buffer[] = [];
      for await (const chunk of stdin) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
      return Buffer.concat(chunks).toString("utf8");
    },
    readSecret(prompt) {
      lines.release();
      writePrompt(prompt);
      return new Promise((done, reject) => {
        let value = "";
        const finish = (): void => {
          stdin.off("data", onData);
          stdin.setRawMode(false);
          stdin.pause();
          writePrompt("\n");
        };
        const onData = (chunk: Buffer): void => {
          for (const ch of chunk.toString("utf8")) {
            if (ch === "\r" || ch === "\n") {
              finish();
              done(value);
              return;
            }
            if (ch === "\u0003" || ch === "\u0004") {
              finish();
              reject(new CommandError("aborted", "input aborted"));
              return;
            }
            if (ch === "\u007f" || ch === "\b") value = value.slice(0, -1);
            else value += ch;
          }
        };
        stdin.setRawMode(true);
        stdin.resume();
        stdin.on("data", onData);
      });
    },
    readLine(prompt) {
      writePrompt(prompt);
      return lines.next();
    },
  };
}
