import { createInterface } from "node:readline";
import { CommandError, type Stdin } from "./cli-io.js";

/** The process's stdin: piped text up to EOF, one terminal line with echo off (secrets never in argv), or one with echo. */
export function processStdin(writePrompt: (text: string) => void): Stdin {
  const stdin = process.stdin;
  return {
    isTTY: stdin.isTTY,
    async readAll() {
      const chunks: Buffer[] = [];
      for await (const chunk of stdin) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
      return Buffer.concat(chunks).toString("utf8");
    },
    readSecret(prompt) {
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
      const lines = createInterface({ input: stdin, terminal: false });
      return new Promise((done, reject) => {
        let answered = false;
        lines.once("line", (line) => {
          answered = true;
          lines.close();
          done(line);
        });
        lines.once("close", () => {
          if (!answered) reject(new CommandError("aborted", "input aborted"));
        });
      });
    },
  };
}
