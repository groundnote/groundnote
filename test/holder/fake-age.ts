import { chmodSync, mkdirSync, readFileSync, statSync, writeFileSync, type Stats } from "node:fs";
import { join } from "node:path";
import { tempDir } from "../support/db.js";

/**
 * An invented `age` for the production port's tests (architecture.md §16.14 4e-2): a Node script that records its
 * arguments, its environment and its pid, then behaves as told. No real `age` or `age-plugin-se` is needed.
 */

export type FakeMode = "echo" | "fail" | "undecryptable" | "unknown" | "flood" | "hang";

const BODY: Record<FakeMode, string> = {
  echo: "process.stdin.pipe(process.stdout);",
  fail: "process.stdin.resume(); process.stdin.on('end', () => { process.stderr.write('age: error: exec: \"age-plugin-se\": executable file not found in $PATH'); process.exit(1); });",
  unknown: "process.stdin.resume(); process.stdin.on('end', () => { process.stderr.write('age: error: an invented message no age prints'); process.exit(1); });",
  undecryptable: "process.stdin.resume(); process.stdin.on('end', () => { process.stderr.write('age: error: no identity matched any of the recipients'); process.exit(1); });",
  flood: "process.stdout.write(Buffer.alloc(1024 * 1024, 32)); process.stdin.resume();",
  hang: "process.stdin.resume(); setInterval(() => undefined, 1000);",
};

export interface FakeAge {
  bin: string;
  plugin: string;
  identity: string;
  record: string;
}

export function fakeAge(mode: FakeMode, pluginName = "age-plugin-se"): FakeAge {
  const dir = tempDir("holder-fake-age-");
  const record = join(dir, "record.json");
  const bin = join(dir, "bin", "age");
  const plugin = join(dir, "libexec", pluginName);
  mkdirSync(join(dir, "bin"), { mode: 0o700 });
  mkdirSync(join(dir, "libexec"), { mode: 0o700 });
  const script = `#!${process.execPath}\nrequire("node:fs").writeFileSync(${JSON.stringify(record)}, JSON.stringify({ argv: process.argv.slice(2), env: process.env, pid: process.pid }));\n${BODY[mode]}\n`;
  writeFileSync(bin, script, { mode: 0o700 });
  writeFileSync(plugin, "#!/bin/sh\nexit 1\n", { mode: 0o700 });
  const identity = join(dir, "identity.txt");
  writeFileSync(identity, "AGE-PLUGIN-SE-1INVENTEDTESTIDENTITY\n", { mode: 0o600 });
  chmodSync(dir, 0o700);
  return { bin, plugin, identity, record };
}

export function recorded(fake: FakeAge): { argv: string[]; env: Record<string, string>; pid: number } {
  return JSON.parse(readFileSync(fake.record, "utf8")) as { argv: string[]; env: Record<string, string>; pid: number };
}

/** `statSync` as if root had set up the levels above the tmpdir: the holder user's, closed to group and others. */
export function ownedStat(path: string): Stats {
  const stat = statSync(path);
  stat.uid = process.getuid?.() ?? -1;
  stat.mode &= ~0o022;
  return stat;
}
