import { spawnSync } from "node:child_process";

export interface RunResult {
  /** `null` when the program could not be started or was killed. */
  status: number | null;
  stderr: string;
}

/** Runs an external program without a shell; injected so tests never fake a real tool's success. */
export type Runner = (program: string, args: readonly string[]) => RunResult;

const TIMEOUT_MS = 30 * 60 * 1000;

export const spawnRunner: Runner = (program, args) => {
  const result = spawnSync(program, args, { encoding: "utf8", timeout: TIMEOUT_MS, stdio: ["ignore", "ignore", "pipe"] });
  return { status: result.error === undefined ? result.status : null, stderr: result.error?.message ?? result.stderr };
};
