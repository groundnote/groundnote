#!/usr/bin/env node
/**
 * Exclusive ownership of the memory phase (docs/memory.md §12): the diff of a branch against its base
 * may touch only what `docs/memory/ownership.json` gives that branch. Beside the listed paths a
 * package owns its `test/memory/<package>/**`, `docs/memory/<package>.md`, tests mirroring a source
 * file it owns (`test/x/y.test.ts`, `test/x/y-*.test.ts` for `src/x/y.ts`) and new migration files in
 * its number blocks. `handover` names what it may touch though another package owns it.
 * A departure named in its document must lie in its block.
 *
 *   node scripts/check-ownership.mjs                       diff of the current branch
 *   node scripts/check-ownership.mjs --package kinds       a package other than the branch says
 *   node scripts/check-ownership.mjs --base <ref>          base other than integrate/phase1
 *   node scripts/check-ownership.mjs --map <path>          another map, relative to the repository
 *   node scripts/check-ownership.mjs --check-map           only the map: blocks and overlaps
 *
 * The map of the base decides, so a branch cannot grant itself a path; without one at the base (the
 * contracts package itself) the map of the working tree does. `--map` always takes the named file.
 * Exit 0: clean. Exit 1: findings, one per line. Exit 2: the check itself could not run.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const MIGRATION = /^src\/db\/migrations\/(scope|ops)\/(\d{4})-[^/]+\.ts$/;
const MIGRATION_INDEX = /^src\/db\/migrations\/(?:scope|ops)\/index\.ts$/;
const DEPARTURE = /\bD(\d{3})\b/g;

const VALUE_OPTIONS = ["--package", "--base", "--map"];
const FLAG_OPTIONS = ["--check-map"];
const DEFAULT_MAP = "docs/memory/ownership.json";
/** In the script, not in the map: a branch must not be able to name itself as its base. */
const DEFAULT_BASES = ["origin/integrate/phase1", "integrate/phase1", "main"];

class UsageError extends Error {}

function git(root, args) {
  return execFileSync("git", ["-C", root, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

function escapeRegex(text) {
  return text.replace(/[.+?^${}()|[\]\\]/g, "\\$&");
}

/** `**` crosses directories, `*` stays within one segment; everything else is literal. */
export function globToRegex(glob) {
  const body = glob
    .split("**")
    .map((part) => part.split("*").map(escapeRegex).join("[^/]*"))
    .join(".*");
  return new RegExp(`^${body}$`);
}

/** The list of paths as one test. */
function matcher(paths) {
  const patterns = paths.map(globToRegex);
  return (file) => patterns.some((pattern) => pattern.test(file));
}

/** `src/x/y.ts` and `src/x/y-z.ts` for `test/x/y-z.test.ts`: a source name can hold hyphens too. */
function mirroredSources(file) {
  const match = /^test\/(.+\/)?([^/]+)\.test\.ts$/.exec(file);
  if (match === null) return [];
  const dir = match[1] ?? "";
  const parts = match[2].split("-");
  return parts.map((_, i) => `src/${dir}${parts.slice(0, i + 1).join("-")}.ts`);
}

/** Null when `pkg` may touch the file, otherwise the reason. */
export function verdict(file, status, id, pkg) {
  const owned = matcher([...pkg.paths, ...(pkg.handover ?? [])]);
  if (owned(file)) return null;
  if (file.startsWith(`test/memory/${id}/`) || file === `docs/memory/${id}.md`) return null;
  if (mirroredSources(file).some(owned)) return null;
  const migration = MIGRATION.exec(file);
  if (migration !== null) {
    const [, kind, number] = migration;
    const block = pkg[kind];
    if (status !== "A") return `${file}: a migration is never changed`;
    if (block === undefined) return `${file}: ${id} has no ${kind} block`;
    const n = Number(number);
    if (n < block[0] || n > block[1]) return `${file}: outside ${kind} block ${String(block[0])}-${String(block[1])}`;
    return null;
  }
  if (MIGRATION_INDEX.test(file)) return `${file}: registration belongs to the integration`;
  return `${file}: not owned by ${id}`;
}

function changedFiles(root, base) {
  const fork = git(root, ["merge-base", base, "HEAD"]).trim();
  const lines = git(root, ["diff", "--name-status", "--no-renames", fork]).split("\n").filter((line) => line !== "");
  const changed = lines.map((line) => {
    const [status, file] = line.split("\t");
    return { status: status.charAt(0), file };
  });
  const untracked = git(root, ["ls-files", "--others", "--exclude-standard"]).split("\n").filter((file) => file !== "");
  return [...changed, ...untracked.map((file) => ({ status: "A", file }))];
}

/** A departure the package's document names must lie in its block. */
function departureFindings(root, id, pkg) {
  if (pkg.departures === undefined) return [];
  const doc = id === "contracts" ? "docs/memory.md" : `docs/memory/${id}.md`;
  const path = join(root, doc);
  if (!existsSync(path)) return [];
  const section = id === "contracts" ? (readFileSync(path, "utf8").split("## Departures")[1] ?? "") : readFileSync(path, "utf8");
  const [first, last] = pkg.departures;
  const numbers = [...section.matchAll(DEPARTURE)].map((match) => Number(match[1]));
  return [...new Set(numbers)].filter((n) => n >= 271 && (n < first || n > last)).map((n) => `${doc}: D${String(n)} is outside block D${String(first)}-D${String(last)}`);
}

function checkBlock(findings, id, label, block, expectedFirst, size) {
  if (block === undefined) return expectedFirst;
  const [first, last] = block;
  if (first !== expectedFirst) findings.push(`${id}: ${label} block starts at ${String(first)}, expected ${String(expectedFirst)}`);
  if (last - first + 1 !== size) findings.push(`${id}: ${label} block is not ${String(size)} long`);
  return last + 1;
}

/** Two owners of one path: checked on literals, on the literal part of a glob, and on the tree. */
function overlapFindings(root, map) {
  const packages = Object.entries(map.packages);
  const tree = git(root, ["ls-files"]).split("\n").filter((file) => file !== "");
  const probes = new Set(tree);
  for (const [, pkg] of packages) for (const path of pkg.paths) probes.add(path.replaceAll("**", "x/y.ts").replaceAll("*", "x"));
  const findings = [];
  for (const file of probes) {
    const owners = packages.filter(([, pkg]) => matcher(pkg.paths)(file)).map(([id]) => id);
    if (owners.length > 1) findings.push(`${file}: owned by ${owners.join(" and ")}`);
  }
  return findings;
}

/** The map itself: contiguous blocks of the agreed size in table order, and no shared path. */
export function checkMap(root, map) {
  const { blocks } = map;
  const findings = [];
  let scope = blocks.scope_first;
  let ops = blocks.ops_first;
  let departures = blocks.departures_first;
  for (const [id, pkg] of Object.entries(map.packages)) {
    scope = checkBlock(findings, id, "scope", pkg.scope, scope, pkg.scope_size ?? blocks.scope_size);
    ops = checkBlock(findings, id, "ops", pkg.ops, ops, blocks.ops_size);
    departures = checkBlock(findings, id, "departures", pkg.departures, departures, blocks.departures_size);
  }
  return [...findings, ...overlapFindings(root, map)];
}

function argument(args, name) {
  const at = args.indexOf(name);
  if (at === -1) return undefined;
  const value = args[at + 1];
  if (value === undefined) throw new UsageError(`${name} needs a value`);
  return value;
}

function packageOf(root, map, named) {
  if (named !== undefined) {
    if (map.packages[named] === undefined) throw new UsageError(`unknown package ${named}`);
    return named;
  }
  const branch = git(root, ["branch", "--show-current"]).trim();
  const found = Object.entries(map.packages).find(([, pkg]) => pkg.branch === branch);
  if (found === undefined) throw new UsageError(`branch ${branch} is in no package; pass --package`);
  return found[0];
}

function refuseUnknown(args) {
  for (let i = 0; i < args.length; i += 1) {
    if (VALUE_OPTIONS.includes(args[i])) i += 1;
    else if (!FLAG_OPTIONS.includes(args[i])) throw new UsageError(`unknown argument ${args[i]}`);
  }
}

/** The map at `base`, or null when that ref holds none; a map that does not parse stops the check. */
function mapAtBase(root, base) {
  let text;
  try {
    text = git(root, ["show", `${base}:${DEFAULT_MAP}`]);
  } catch {
    return null;
  }
  return JSON.parse(text);
}

function defaultBase(root) {
  for (const base of DEFAULT_BASES) {
    try {
      git(root, ["rev-parse", "--verify", "--quiet", `${base}^{commit}`]);
      return base;
    } catch {
      // the next candidate
    }
  }
  throw new UsageError(`none of ${DEFAULT_BASES.join(", ")} exists; pass --base`);
}

function run(args) {
  refuseUnknown(args);
  const root = git(process.cwd(), ["rev-parse", "--show-toplevel"]).trim();
  const named = argument(args, "--map");
  const tree = JSON.parse(readFileSync(join(root, named ?? DEFAULT_MAP), "utf8"));
  if (args.includes("--check-map")) return checkMap(root, tree);
  const base = argument(args, "--base") ?? defaultBase(root);
  const map = (named === undefined ? mapAtBase(root, base) : null) ?? tree;
  const findings = checkMap(root, map);
  const id = packageOf(root, map, argument(args, "--package"));
  const pkg = map.packages[id];
  for (const { file, status } of changedFiles(root, base)) {
    const reason = verdict(file, status, id, pkg);
    if (reason !== null) findings.push(reason);
  }
  return [...findings, ...departureFindings(root, id, pkg)];
}

try {
  const findings = run(process.argv.slice(2));
  for (const finding of findings) console.log(finding);
  process.exitCode = findings.length === 0 ? 0 : 1;
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 2;
}
