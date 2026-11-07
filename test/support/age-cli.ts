import { spawnSync } from "node:child_process";

const probeAge = (): boolean => spawnSync("age", ["--version"], { encoding: "utf8" }).status === 0;

/**
 * Whether the interop tests can run. Where `GROUNDNOTE_REQUIRE_AGE=1` is set (CI), a missing CLI throws, so
 * the suite fails instead of skipping the tests that prove the file format and passing without them.
 */
export function requireAgeCli(env: Readonly<Record<string, string | undefined>> = process.env, probe: () => boolean = probeAge): boolean {
  const present = probe();
  if (!present && env.GROUNDNOTE_REQUIRE_AGE === "1") throw new Error("GROUNDNOTE_REQUIRE_AGE=1, but the age CLI is not installed");
  return present;
}
