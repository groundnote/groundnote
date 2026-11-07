import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { tempDir } from "../../support/db.js";

const SCRIPT = resolve(import.meta.dirname, "../../../scripts/check-ownership.mjs");

const MAP_PATH = "docs/memory/ownership.json";
interface Pkg {
  branch: string | null;
  handover?: string[];
  scope?: [number, number];
  ops?: [number, number];
  departures?: [number, number];
  paths: string[];
}
type Packages = Record<string, Pkg>;

const ALPHA: Pkg = { branch: "feat/alpha", scope: [11, 13], ops: [8, 10], departures: [271, 280], paths: ["src/alpha/**", "src/x/y.ts", "src/x/two-part.ts"] };
const BETA: Pkg = { branch: "feat/beta-two", scope: [14, 16], ops: [11, 13], departures: [281, 290], paths: ["src/beta/**"] };
const PACKAGES: Packages = {
  alpha: ALPHA,
  "beta-two": BETA,
  integration: { branch: "feat/integration", departures: [291, 300], paths: ["src/db/migrations/scope/index.ts", "src/db/migrations/ops/index.ts"] },
};

function mapOf(packages: Packages): unknown {
  return {
    version: 1,
    base: "main",
    blocks: { scope_first: 11, ops_first: 8, departures_first: 271, scope_size: 3, ops_size: 3, departures_size: 10 },
    packages,
  };
}

const BASE_FILES = [
  "README.md",
  "src/alpha/a.ts",
  "src/beta/b.ts",
  "src/x/y.ts",
  "src/x/two-part.ts",
  "src/db/migrations/scope/index.ts",
  "src/db/migrations/ops/index.ts",
  "src/db/migrations/scope/0001-init.ts",
  "src/db/migrations/scope/0011-own.ts",
];

/** A child process that sees the temp repository only, also when the suite runs inside a git hook. */
function childEnv(): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")));
}

function git(dir: string, ...args: string[]): void {
  execFileSync("git", args, { cwd: dir, env: childEnv(), stdio: "pipe" });
}

function write(dir: string, file: string, text = "export {};\n"): void {
  mkdirSync(dirname(join(dir, file)), { recursive: true });
  writeFileSync(join(dir, file), text);
}

function repo(branch = "feat/alpha", packages: Packages = PACKAGES): string {
  const dir = tempDir("groundnote-ownership-");
  git(dir, "init", "--quiet", "--initial-branch=main");
  git(dir, "config", "user.name", "Test");
  git(dir, "config", "user.email", "test@example.org");
  git(dir, "config", "commit.gpgsign", "false");
  write(dir, MAP_PATH, `${JSON.stringify(mapOf(packages), null, 2)}\n`);
  for (const file of BASE_FILES) write(dir, file);
  git(dir, "add", ".");
  git(dir, "commit", "--quiet", "-m", "base");
  git(dir, "switch", "--quiet", "-c", branch);
  return dir;
}

interface Run {
  code: number;
  out: string;
}

function check(dir: string, ...args: string[]): Run {
  try {
    return { code: 0, out: execFileSync("node", [SCRIPT, ...args], { cwd: dir, env: childEnv(), encoding: "utf8", stdio: "pipe" }) };
  } catch (error) {
    const failed = error as { status: number; stdout: string; stderr: string };
    return { code: failed.status, out: `${failed.stdout}${failed.stderr}` };
  }
}

/** Commits `files` on the branch, so a run sees them through the diff and not as untracked. */
function commit(dir: string, ...files: string[]): void {
  for (const file of files) write(dir, file, `export const changed = "${file}";\n`);
  git(dir, "add", ".");
  git(dir, "commit", "--quiet", "-m", "change");
}

describe("a clean branch", () => {
  it("passes with nothing changed", () => {
    expect(check(repo())).toEqual({ code: 0, out: "" });
  });

  it("passes with its own files, committed, staged and untracked", () => {
    const dir = repo();
    commit(dir, "src/alpha/deep/new.ts");
    write(dir, "src/alpha/untracked.ts");
    write(dir, "test/memory/alpha/own.test.ts");
    write(dir, "docs/memory/alpha.md", "# Paket alpha\n");
    expect(check(dir)).toEqual({ code: 0, out: "" });
  });

  it("takes the package from the branch or from --package", () => {
    const dir = repo("feat/whatever");
    write(dir, "src/alpha/new.ts");
    expect(check(dir, "--package", "alpha").code).toBe(0);
    expect(check(dir, "--package", "beta-two").code).toBe(1);
  });
});

describe("a foreign file", () => {
  it("is a finding, committed or untracked", () => {
    const dir = repo();
    commit(dir, "src/beta/b.ts");
    write(dir, "README.md", "changed\n");
    write(dir, "src/gamma/new.ts");
    const run = check(dir);
    expect(run.code).toBe(1);
    expect(run.out.trim().split("\n").sort()).toEqual([
      "README.md: not owned by alpha",
      "src/beta/b.ts: not owned by alpha",
      "src/gamma/new.ts: not owned by alpha",
    ]);
  });
});

describe("the map", () => {
  it("is valid as it stands", () => {
    expect(check(repo(), "--check-map")).toEqual({ code: 0, out: "" });
  });

  it("two packages owning one path fail", () => {
    const packages = { ...PACKAGES, "beta-two": { ...PACKAGES["beta-two"], paths: ["src/beta/**", "src/x/y.ts"] } } as Packages;
    const run = check(repo("feat/alpha", packages), "--check-map");
    expect(run.code).toBe(1);
    expect(run.out).toContain("src/x/y.ts: owned by alpha and beta-two");
  });

  it("a shared path fails a normal run as well", () => {
    const packages = { ...PACKAGES, "beta-two": { ...PACKAGES["beta-two"], paths: ["src/alpha/**"] } } as Packages;
    const run = check(repo("feat/alpha", packages));
    expect(run.code).toBe(1);
    expect(run.out).toContain("owned by alpha and beta-two");
  });

  it("a block with a gap fails", () => {
    const packages = { ...PACKAGES, "beta-two": { ...PACKAGES["beta-two"], scope: [15, 17] } } as Packages;
    const run = check(repo("feat/alpha", packages), "--check-map");
    expect(run.code).toBe(1);
    expect(run.out).toContain("beta-two: scope block starts at 15, expected 14");
  });

  it("a block of the wrong size fails", () => {
    const packages = { ...PACKAGES, alpha: { ...PACKAGES.alpha, departures: [271, 275] } } as Packages;
    const run = check(repo("feat/alpha", packages), "--check-map");
    expect(run.code).toBe(1);
    expect(run.out).toContain("alpha: departures block is not 10 long");
  });
});

describe("a block of its own size", () => {
  it("a package may name a smaller block, and the next one follows on directly", () => {
    const packages = {
      ...PACKAGES,
      alpha: { ...PACKAGES.alpha, scope: [11, 11], scope_size: 1 },
      "beta-two": { ...PACKAGES["beta-two"], scope: [12, 13], scope_size: 2 },
    } as Packages;
    expect(check(repo("feat/alpha", packages), "--check-map").code).toBe(0);
  });
});

describe("migrations", () => {
  it.each([
    ["scope, first of the block", "src/db/migrations/scope/0012-memory.ts"],
    ["scope, last of the block", "src/db/migrations/scope/0013-memory.ts"],
    ["ops", "src/db/migrations/ops/0008-memory.ts"],
  ])("a new one in the own block passes: %s", (_case, file) => {
    const dir = repo();
    commit(dir, file);
    expect(check(dir)).toEqual({ code: 0, out: "" });
  });

  it.each([
    ["below", "src/db/migrations/scope/0010-memory.ts", "outside scope block 11-13"],
    ["above", "src/db/migrations/scope/0014-memory.ts", "outside scope block 11-13"],
    ["in the block of another package", "src/db/migrations/ops/0011-memory.ts", "outside ops block 8-10"],
  ])("a new one outside the block fails: %s", (_case, file, reason) => {
    const dir = repo();
    commit(dir, file);
    const run = check(dir);
    expect(run.code).toBe(1);
    expect(run.out).toContain(reason);
  });

  it("a package without a block has none", () => {
    const dir = repo("feat/integration");
    commit(dir, "src/db/migrations/scope/0011-memory.ts");
    const run = check(dir);
    expect(run.code).toBe(1);
    expect(run.out).toContain("integration has no scope block");
  });

  it.each([
    ["in the own block", "src/db/migrations/scope/0011-own.ts"],
    ["from before", "src/db/migrations/scope/0001-init.ts"],
  ])("a changed one fails: %s", (_case, file) => {
    const dir = repo();
    commit(dir, file);
    const run = check(dir);
    expect(run.code).toBe(1);
    expect(run.out).toContain(`${file}: a migration is never changed`);
  });

  it("a deleted one fails", () => {
    const dir = repo();
    git(dir, "rm", "--quiet", "src/db/migrations/scope/0011-own.ts");
    expect(check(dir).out).toContain("a migration is never changed");
  });

  it.each(["scope", "ops"])("the %s index.ts belongs to the integration", (kind) => {
    const file = `src/db/migrations/${kind}/index.ts`;
    const dir = repo();
    commit(dir, file);
    const run = check(dir);
    expect(run.code).toBe(1);
    expect(run.out).toContain(`${file}: registration belongs to the integration`);
    const integration = repo("feat/integration");
    commit(integration, file);
    expect(check(integration).code).toBe(0);
  });
});

describe("the mirror rule", () => {
  it.each([
    ["test/x/y.test.ts", "src/x/y.ts"],
    ["test/x/y-more.test.ts", "src/x/y.ts"],
    ["test/x/two-part.test.ts", "src/x/two-part.ts"],
    ["test/x/two-part-more.test.ts", "src/x/two-part.ts"],
    ["test/x/two-part-more-still.test.ts", "src/x/two-part.ts"],
  ])("%s mirrors %s", (test) => {
    const dir = repo();
    commit(dir, test);
    expect(check(dir)).toEqual({ code: 0, out: "" });
  });

  it.each(["test/x/yz.test.ts", "test/x/z-y.test.ts", "test/other/y-more.test.ts", "test/x/y.spec.ts"])("%s mirrors nothing", (test) => {
    const dir = repo();
    commit(dir, test);
    const run = check(dir);
    expect(run.code).toBe(1);
    expect(run.out).toContain(`${test}: not owned by alpha`);
  });
});

describe("a departure in the package document", () => {
  it("passes inside the block", () => {
    const dir = repo();
    write(dir, "docs/memory/alpha.md", "Abweichung D275, davor D100 aus Phase 1.\n");
    expect(check(dir)).toEqual({ code: 0, out: "" });
  });

  it.each([
    ["alpha", "feat/alpha", "D281", "docs/memory/alpha.md: D281 is outside block D271-D280"],
    ["beta-two", "feat/beta-two", "D280", "docs/memory/beta-two.md: D280 is outside block D281-D290"],
  ])("fails outside the block of %s", (id, branch, departure, finding) => {
    const dir = repo(branch);
    write(dir, `docs/memory/${id}.md`, `Abweichung ${departure}.\n`);
    const run = check(dir);
    expect(run.code).toBe(1);
    expect(run.out).toContain(finding);
  });
});

describe("the map of the base", () => {
  /** A map that gives alpha the paths of beta-two, without any overlap to find. */
  const SEIZED: Packages = { ...PACKAGES, alpha: { ...ALPHA, paths: [...ALPHA.paths, "src/beta/**"] }, "beta-two": { ...BETA, paths: ["src/betas/**"] } };

  it("decides: a branch that grants itself a path stays red", () => {
    const dir = repo();
    write(dir, MAP_PATH, `${JSON.stringify(mapOf(SEIZED), null, 2)}\n`);
    commit(dir, "src/beta/b.ts");
    const run = check(dir);
    expect(run.code).toBe(1);
    expect(run.out.trim().split("\n").sort()).toEqual([`${MAP_PATH}: not owned by alpha`, "src/beta/b.ts: not owned by alpha"]);
  });

  it("decides even when the grant is only in the working tree", () => {
    const dir = repo();
    write(dir, MAP_PATH, `${JSON.stringify(mapOf(SEIZED), null, 2)}\n`);
    write(dir, "src/beta/new.ts");
    const run = check(dir);
    expect(run.code).toBe(1);
    expect(run.out).toContain("src/beta/new.ts: not owned by alpha");
  });

  it("stays red when the branch moves `base` in its own map", () => {
    const dir = repo();
    write(dir, MAP_PATH, `${JSON.stringify({ ...(mapOf(SEIZED) as object), base: "feat/alpha" }, null, 2)}\n`);
    commit(dir, "src/beta/b.ts");
    expect(check(dir).code).toBe(1);
  });

  it("falls back to the working tree where the base holds none", () => {
    const dir = tempDir("groundnote-ownership-");
    git(dir, "init", "--quiet", "--initial-branch=main");
    git(dir, "config", "user.name", "Test");
    git(dir, "config", "user.email", "test@example.org");
    write(dir, "README.md");
    git(dir, "add", ".");
    git(dir, "commit", "--quiet", "-m", "base");
    git(dir, "switch", "--quiet", "-c", "feat/alpha");
    write(dir, MAP_PATH, `${JSON.stringify(mapOf({ ...PACKAGES, alpha: { ...ALPHA, paths: [...ALPHA.paths, MAP_PATH, "README.md"] } }), null, 2)}\n`);
    write(dir, "src/alpha/new.ts");
    expect(check(dir)).toEqual({ code: 0, out: "" });
  });

  it("--map still names the file to use", () => {
    const dir = repo();
    write(dir, "docs/own.json", `${JSON.stringify(mapOf(SEIZED))}\n`);
    git(dir, "add", ".");
    git(dir, "commit", "--quiet", "-m", "own map");
    git(dir, "branch", "base-2");
    write(dir, "src/beta/new.ts");
    expect(check(dir, "--map", "docs/own.json", "--base", "base-2").code).toBe(0);
  });
});

describe("the map of this repository", () => {
  interface RealPackage {
    branch: string | null;
    scope?: number[];
    ops?: number[];
    departures: [number, number];
    paths: string[];
  }
  const real = JSON.parse(readFileSync(resolve(import.meta.dirname, "../../../docs/memory/ownership.json"), "utf8")) as { packages: Record<string, RealPackage> };

  it("passes its own check", () => {
    expect(check(resolve(import.meta.dirname, "../../.."), "--check-map")).toEqual({ code: 0, out: "" });
  });

  it("holds the package view: D281-D290, no migrations, its two paths and the handover of read_gaps (D282)", () => {
    expect(real.packages.view).toEqual({ branch: "feat/memory-view", departures: [281, 290], paths: ["src/approval/knowledge/**", "test/approval/knowledge/**"], handover: ["src/auth/scope-check.ts"] });
  });

  it("gives the package output the reranker and its tests", () => {
    expect(real.packages.output?.paths).toEqual(expect.arrayContaining(["src/search/rerank/**", "test/search/rerank/**"]));
  });

  it("gives every other package its block from D291 on, in table order", () => {
    const others = Object.entries(real.packages).filter(([id]) => id !== "contracts" && id !== "view");
    others.forEach(([, pkg], i) => {
      expect(pkg.departures).toEqual([291 + i * 10, 300 + i * 10]);
    });
    expect(others.map(([id]) => id)).toEqual(["kinds", "identity", "extraction", "sources", "output", "quality", "integration", "measurement"]);
  });
});

describe("the default base", () => {
  /** A ref whose map gives alpha `src/gamma/**`, so a run shows which base it read. */
  function refWithGrant(dir: string, granted: boolean): string {
    const packages = granted ? { ...PACKAGES, alpha: { ...ALPHA, paths: [...ALPHA.paths, "src/gamma/**"] } } : PACKAGES;
    git(dir, "switch", "--quiet", "--detach", "main");
    write(dir, MAP_PATH, `${JSON.stringify(mapOf(packages), null, 2)}\n`);
    git(dir, "add", ".");
    git(dir, "commit", "--quiet", "--allow-empty", "-m", "map");
    const sha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: dir, env: childEnv(), encoding: "utf8" }).trim();
    git(dir, "switch", "--quiet", "feat/alpha");
    return sha;
  }

  it("is main when nothing else exists", () => {
    const dir = repo();
    commit(dir, "src/gamma/new.ts");
    expect(check(dir).code).toBe(1);
  });

  it("is integrate/phase1 before main", () => {
    const dir = repo();
    git(dir, "branch", "integrate/phase1", refWithGrant(dir, true));
    commit(dir, "src/gamma/new.ts");
    expect(check(dir)).toEqual({ code: 0, out: "" });
  });

  it("is origin/integrate/phase1 before the local one", () => {
    const dir = repo();
    git(dir, "branch", "integrate/phase1", refWithGrant(dir, true));
    git(dir, "update-ref", "refs/remotes/origin/integrate/phase1", refWithGrant(dir, false));
    commit(dir, "src/gamma/new.ts");
    expect(check(dir).code).toBe(1);
  });

  it("exit 2 when none of them exists", () => {
    const dir = repo();
    git(dir, "branch", "-m", "main", "trunk");
    const run = check(dir);
    expect(run.code).toBe(2);
    expect(run.out).toContain("pass --base");
  });
});

describe("a broken map at the base", () => {
  function broken(): string {
    const dir = repo();
    git(dir, "switch", "--quiet", "--detach", "main");
    write(dir, MAP_PATH, "{ das ist kein JSON\n");
    git(dir, "add", ".");
    git(dir, "commit", "--quiet", "-m", "broken map");
    git(dir, "branch", "broken-base");
    git(dir, "switch", "--quiet", "feat/alpha");
    return dir;
  }

  it("is exit 2, however good the map of the branch is", () => {
    expect(check(broken(), "--base", "broken-base").code).toBe(2);
  });

  it("is exit 2 for the default base as well", () => {
    const dir = broken();
    git(dir, "branch", "integrate/phase1", "broken-base");
    expect(check(dir).code).toBe(2);
  });
});

describe("a handover", () => {
  const HANDED: Packages = { ...PACKAGES, alpha: { ...ALPHA, handover: ["src/beta/b.ts"] } };

  it("lets the package touch the path", () => {
    const dir = repo("feat/alpha", HANDED);
    commit(dir, "src/beta/b.ts");
    expect(check(dir)).toEqual({ code: 0, out: "" });
  });

  it("takes nothing from the owner", () => {
    const dir = repo("feat/beta-two", HANDED);
    commit(dir, "src/beta/b.ts");
    expect(check(dir)).toEqual({ code: 0, out: "" });
  });

  it("gives nothing to a third package", () => {
    const dir = repo("feat/integration", HANDED);
    commit(dir, "src/beta/b.ts");
    expect(check(dir).out).toContain("src/beta/b.ts: not owned by integration");
  });

  it("gives nothing beside the named path", () => {
    const dir = repo("feat/alpha", HANDED);
    commit(dir, "src/beta/other.ts");
    expect(check(dir).out).toContain("src/beta/other.ts: not owned by alpha");
  });

  it("takes no part in the overlap check", () => {
    expect(check(repo("feat/alpha", HANDED), "--check-map")).toEqual({ code: 0, out: "" });
  });
});

describe("a rename", () => {
  it("counts as a deletion and an addition: a foreign file taken over fails", () => {
    const dir = repo();
    git(dir, "mv", "src/beta/b.ts", "src/alpha/b.ts");
    git(dir, "commit", "--quiet", "-m", "move");
    const run = check(dir);
    expect(run.code).toBe(1);
    expect(run.out).toContain("src/beta/b.ts: not owned by alpha");
    expect(run.out).not.toContain("src/alpha/b.ts");
  });

  it("an own file moved to a foreign place fails", () => {
    const dir = repo();
    git(dir, "mv", "src/alpha/a.ts", "src/beta/a.ts");
    git(dir, "commit", "--quiet", "-m", "move");
    const run = check(dir);
    expect(run.code).toBe(1);
    expect(run.out).toContain("src/beta/a.ts: not owned by alpha");
  });

  it("a migration renamed into the own block fails as changed", () => {
    const dir = repo();
    git(dir, "mv", "src/db/migrations/scope/0011-own.ts", "src/db/migrations/scope/0012-own.ts");
    git(dir, "commit", "--quiet", "-m", "move");
    const run = check(dir);
    expect(run.code).toBe(1);
    expect(run.out).toContain("src/db/migrations/scope/0011-own.ts: a migration is never changed");
  });
});

describe("a deleted file", () => {
  it("of the own package passes", () => {
    const dir = repo();
    git(dir, "rm", "--quiet", "src/alpha/a.ts");
    git(dir, "commit", "--quiet", "-m", "delete");
    expect(check(dir)).toEqual({ code: 0, out: "" });
  });

  it("of a foreign package fails, committed or only removed", () => {
    const committed = repo();
    git(committed, "rm", "--quiet", "src/beta/b.ts");
    git(committed, "commit", "--quiet", "-m", "delete");
    expect(check(committed).out).toContain("src/beta/b.ts: not owned by alpha");
    const removed = repo();
    git(removed, "rm", "--quiet", "src/beta/b.ts");
    expect(check(removed).out).toContain("src/beta/b.ts: not owned by alpha");
  });
});

describe("hyphens in names", () => {
  it("exit 0: a package with a hyphen owns its test folder and its document", () => {
    const dir = repo("feat/beta-two");
    write(dir, "test/memory/beta-two/own.test.ts");
    write(dir, "docs/memory/beta-two.md", "Abweichung D281.\n");
    expect(check(dir)).toEqual({ code: 0, out: "" });
  });

  it("exit 1: the folder of a package is not the folder of its prefix", () => {
    const dir = repo("feat/beta-two");
    write(dir, "test/memory/beta/own.test.ts");
    const run = check(dir);
    expect(run.code).toBe(1);
    expect(run.out).toContain("test/memory/beta/own.test.ts: not owned by beta-two");
  });

  it("exit 2: a branch with a hyphen that is in no package", () => {
    const run = check(repo("feat/no-such-package"));
    expect(run.code).toBe(2);
    expect(run.out).toContain("branch feat/no-such-package is in no package; pass --package");
  });

  it("exit 2: an option where a value belongs", () => {
    expect(check(repo(), "--package", "--base").code).toBe(2);
    expect(check(repo(), "--base", "--no-such-option").code).toBe(2);
  });
});

describe("a check that cannot run", () => {
  it("exit 2: an unknown package", () => {
    const run = check(repo(), "--package", "gamma");
    expect(run.code).toBe(2);
    expect(run.out).toContain("unknown package gamma");
  });

  it("exit 2: `--package=kinds` is no option of this script", () => {
    const run = check(repo(), "--package=kinds");
    expect(run.code).toBe(2);
    expect(run.out).toContain("unknown argument --package=kinds");
  });

  it("exit 2: a stray argument", () => {
    expect(check(repo(), "alpha").code).toBe(2);
    expect(check(repo(), "--check-map", "--map=docs/memory/ownership.json").code).toBe(2);
  });

  it("exit 2: an unknown base", () => {
    expect(check(repo(), "--base", "no-such-ref").code).toBe(2);
  });

  it("exit 2: a missing map", () => {
    expect(check(repo(), "--map", "docs/nowhere.json").code).toBe(2);
  });

  it("exit 2: an option without a value", () => {
    const run = check(repo(), "--package");
    expect(run.code).toBe(2);
    expect(run.out).toContain("--package needs a value");
  });

  it("exit 2: outside a repository", () => {
    expect(check(tempDir("groundnote-ownership-")).code).toBe(2);
  });

  it("reads another map and base when told", () => {
    const dir = repo();
    write(dir, "docs/other.json", `${JSON.stringify(mapOf(PACKAGES))}\n`);
    git(dir, "add", ".");
    git(dir, "commit", "--quiet", "-m", "other map");
    git(dir, "branch", "base-2");
    write(dir, "src/alpha/new.ts");
    expect(check(dir, "--map", "docs/other.json", "--base", "base-2").code).toBe(0);
    expect(check(dir).out).toContain("docs/other.json: not owned by alpha");
  });
});

describe("a glob", () => {
  it("takes only `*` and `**` as wildcards", () => {
    const packages = { ...PACKAGES, alpha: { ...PACKAGES.alpha, paths: ["src/alpha/**", "src/x/ab?.ts"] } } as Packages;
    const dir = repo("feat/alpha", packages);
    commit(dir, "src/x/a.ts");
    expect(check(dir).code).toBe(1);
  });

  it("keeps `*` within one segment and lets `**` cross", () => {
    const packages = { ...PACKAGES, alpha: { ...PACKAGES.alpha, paths: ["src/alpha/*.ts", "src/deep/**"] } } as Packages;
    const flat = repo("feat/alpha", packages);
    commit(flat, "src/alpha/new.ts", "src/deep/a/b/c.ts");
    expect(check(flat).code).toBe(0);
    const nested = repo("feat/alpha", packages);
    commit(nested, "src/alpha/a/new.ts");
    expect(check(nested).code).toBe(1);
  });
});
