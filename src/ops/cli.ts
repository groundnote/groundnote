#!/usr/bin/env node
import { StartupError } from "../config/errors.js";
import { runCli } from "./cli-run.js";

try {
  process.exitCode = await runCli(process.argv.slice(2), {
    env: process.env,
    stdout: (text) => process.stdout.write(text),
    stderr: (text) => process.stderr.write(text),
    stdoutIsTTY: process.stdout.isTTY,
    stderrIsTTY: process.stderr.isTTY,
    // The bin entry is the composition root for `serve`; ops code itself never imports main.
    serve: async () => {
      const { serve } = await import("../main.js");
      await serve(process.env);
    },
  });
} catch (error) {
  if (!(error instanceof StartupError)) throw error;
  process.stderr.write(`${error.message}\n`);
  process.exitCode = 1;
}
