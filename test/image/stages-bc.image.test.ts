import { execFile } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomSecret } from "../support/secrets.js";
import { tempDir } from "../support/db.js";

/**
 * Stages b and c in the built image (docs/search/stages-b-c.md): the model comes from Hugging Face
 * into the data volume, the service embeds three invented rules with onnxruntime-node, and a search
 * finds one of them only by its meaning. Stage c talks over TLS to api.typesafe.ai, which here is a
 * second container from the same image with a certificate of a CA made for this run, so the code
 * path is the shipped one, URL included. `GROUNDNOTE_IMAGE_JEV=live` asks the real service instead.
 *
 * Runs only with `GROUNDNOTE_IMAGE` (`pnpm test:image`), optionally `GROUNDNOTE_IMAGE_PLATFORM`
 * for `docker run --platform`; `GROUNDNOTE_REQUIRE_IMAGE=1` (CI) fails a run without an image instead of
 * skipping it. `GROUNDNOTE_IMAGE_SETUP_MIN` sets the setup limit (default 25, under the CI job's 35). No port is published: every request goes through `docker exec`.
 */

const IMAGE = process.env.GROUNDNOTE_IMAGE ?? "";
const PLATFORM = process.env.GROUNDNOTE_IMAGE_PLATFORM ?? "";
const LIVE = process.env.GROUNDNOTE_IMAGE_JEV === "live";
const DRIVER_DIR = resolve(import.meta.dirname);

/** Raise it for a run under emulation, where each step takes minutes. */
const SETUP_MIN = Number(process.env.GROUNDNOTE_IMAGE_SETUP_MIN ?? "25");
if (!Number.isFinite(SETUP_MIN) || SETUP_MIN <= 0) throw new Error("GROUNDNOTE_IMAGE_SETUP_MIN must be a positive number of minutes");
const SETUP_MS = SETUP_MIN * 60_000;
const STEP_MS = 10 * 60_000;
const POLL_MS = 2000;

const run = randomUUID().slice(0, 8);
const names = {
  network: `gn-image-${run}`,
  service: `gn-image-${run}-service`,
  stub: `gn-image-${run}-jev`,
  data: `gn-image-${run}-data`,
  keys: `gn-image-${run}-keys`,
  backups: `gn-image-${run}-backups`,
};

/** Secrets reach `docker` only through its environment and `--env NAME`, never as an argv value. */
const secrets: Record<string, string> = {
  GROUNDNOTE_DEV_MCP_TOKEN: randomSecret(),
  GROUNDNOTE_DEV_APPROVAL_TOKEN: randomSecret(),
  GROUNDNOTE_SESSION_SECRET: randomSecret(),
  GROUNDNOTE_OPS_TOKEN: randomSecret(),
  TYPESAFE_API_KEY: LIVE ? (process.env.TYPESAFE_API_KEY ?? "") : `placeholder-${randomBytes(8).toString("hex")}`,
};
const dockerEnv: NodeJS.ProcessEnv = { ...process.env, ...secrets, STUB_EXPECTED_KEY: secrets.TYPESAFE_API_KEY };

const execFileP = promisify(execFile);

async function docker(args: readonly string[], options: { timeout?: number; env?: NodeJS.ProcessEnv } = {}): Promise<string> {
  const { stdout } = await execFileP("docker", args, { env: options.env ?? dockerEnv, timeout: options.timeout ?? STEP_MS, maxBuffer: 32 * 1024 * 1024 });
  return stdout;
}

const platform = (): string[] => (PLATFORM === "" ? [] : ["--platform", PLATFORM]);

/** `groundnote <args>` in the service container; the ops token comes from the container's environment. */
function cli(args: readonly string[], env: Readonly<Record<string, string>> = {}): Promise<string> {
  const pass = Object.keys(env).flatMap((name) => ["--env", name]);
  return docker(["exec", ...pass, names.service, "groundnote", ...args], { env: { ...dockerEnv, ...env } });
}

function driver(args: readonly string[], env: Readonly<Record<string, string>> = {}): Promise<string> {
  const pass = Object.keys(env).flatMap((name) => ["--env", name]);
  return docker(["exec", ...pass, names.service, "node", "/test/driver.mjs", ...args], { env: { ...dockerEnv, ...env } });
}

/**
 * Polls `probe` until it returns a value, at most `limitMs`. A timeout names the last error, the
 * last state `seen` recorded and the service log lines `logPattern` matches, so it says why.
 */
async function until<T>(what: string, limitMs: number, probe: () => Promise<T | undefined>, seen: () => string = () => "", logPattern?: RegExp): Promise<T> {
  const end = Date.now() + limitMs;
  let last: unknown = null;
  while (Date.now() < end) {
    try {
      const value = await probe();
      if (value !== undefined) return value;
    } catch (error) {
      last = error;
    }
    await new Promise((r) => setTimeout(r, POLL_MS));
  }
  const log = logPattern === undefined ? [] : (await serviceLog()).filter((l) => logPattern.test(l)).slice(-10);
  throw new Error([`${what} not reached within ${String(limitMs)} ms`, `last error: ${last instanceof Error ? last.message : String(last)}`, `last state: ${seen()}`, ...log].join("\n"));
}

/** The service's log lines (stdout and stderr); the service never logs a secret (src/log.ts). */
async function serviceLog(): Promise<string[]> {
  const { stdout, stderr } = await execFileP("docker", ["logs", names.service], { env: dockerEnv, timeout: 60_000, maxBuffer: 32 * 1024 * 1024 }).catch(() => ({ stdout: "", stderr: "" }));
  return `${stdout}\n${stderr}`.split("\n").filter((l) => l !== "");
}

/**
 * Invented rules. The coffee rule shares no word stem and no entry of the built-in synonym list
 * (src/search/lexical/synonyms-base.ts) with the English question of stage b; an invoice rule did
 * ("client" and "Kunde" are synonyms there), and the `lexikal` control found it.
 */
const RULES = {
  coffee: { statement: "Die Kaffeemaschine im Pausenraum wird nach jeder Schicht entkalkt.", keyword: "kaffeemaschine" },
  helmet: { statement: "Auf dem Gerüst trägt jede Person einen Helm, auch bei kurzen Arbeiten.", keyword: "gerüst" },
  car: { statement: "Der Firmenwagen wird jeden Freitag vollgetankt auf dem Hof abgestellt.", keyword: "firmenwagen" },
} as const;
type RuleKey = keyof typeof RULES;
const VALID_FROM = "2026-03-12";
const SEMANTIC_QUERY = "How often does the coffee maker need descaling?";
const RERANK_QUERY = "Wer braucht auf dem Gerüst einen Helm, und wann wird die Kaffeemaschine entkalkt?";

/** `werk`: a and b; `rerank`: a, b and c; `lexikal`: a only, the control that a alone misses. */
const SCOPES = { werk: ["coffee", "helmet", "car"], rerank: ["coffee", "helmet", "car"], lexikal: ["coffee"] } as const satisfies Record<string, readonly RuleKey[]>;

const CONFIG = {
  instance: "imagetest",
  zone: "Europe/Berlin",
  public_url: "http://127.0.0.1:8794",
  scopes: [
    { name: "werk", providers_allowed: ["local", "typesafe"], reranker: false },
    { name: "rerank", providers_allowed: ["local", "typesafe"], reranker: true },
    { name: "lexikal", providers_allowed: [] },
  ],
  search: { semantic: { enabled: true }, reranker: { enabled: true, timeout_ms: 5000 } },
  backup: { kind: "copy", directory: "/backups", deadman_url: "https://example.org/ping", retention_days: 30 },
  at_rest: { kind: "volume" },
};

interface Stage {
  state: string;
  reason: string | null;
}
interface SearchAnswer {
  stages: { a: Stage; b: Stage; c: Stage };
  bundles: { head: { ref: string; title: string } }[];
}

function ruleOf(text: string): RuleKey {
  const key = (Object.keys(RULES) as RuleKey[]).find((k) => text.includes(RULES[k].statement));
  if (key === undefined) throw new Error(`no test rule in: ${text.slice(0, 80)}`);
  return key;
}

async function search(scope: string, text: string): Promise<SearchAnswer> {
  return JSON.parse(await driver(["search", scope, text], { GN_TOKEN: serviceToken })) as SearchAnswer;
}

let serviceToken = "";
let certDir = "";

function writeCertificates(): Promise<void> {
  const root = tempDir("groundnote-image-");
  const caDir = join(root, "ca");
  certDir = join(root, "certs");
  mkdirSync(caDir, { mode: 0o700 });
  mkdirSync(certDir);
  // The service user (10001) reads the CA and the stub reads its key through read-only bind mounts.
  chmodSync(certDir, 0o755);
  const cnf = join(caDir, "openssl.cnf");
  writeFileSync(
    cnf,
    [
      "[req]",
      "distinguished_name = dn",
      "prompt = no",
      "[dn]",
      "CN = groundnote image test CA",
      "[ca]",
      "basicConstraints = critical,CA:TRUE",
      "keyUsage = critical,keyCertSign,cRLSign",
      "subjectKeyIdentifier = hash",
      "[leaf]",
      "basicConstraints = critical,CA:FALSE",
      "keyUsage = critical,digitalSignature,keyEncipherment",
      "extendedKeyUsage = serverAuth",
      "subjectAltName = DNS:api.typesafe.ai",
      "subjectKeyIdentifier = hash",
      "authorityKeyIdentifier = keyid",
      "",
    ].join("\n"),
  );
  const ca = join(certDir, "ca.pem");
  const caKey = join(caDir, "ca.key");
  const csr = join(caDir, "leaf.csr");
  const openssl = (args: readonly string[]): Promise<unknown> => execFileP("openssl", args, { timeout: 60_000 });
  return (async () => {
    await openssl(["req", "-x509", "-new", "-newkey", "rsa:2048", "-nodes", "-keyout", caKey, "-out", ca, "-days", "2", "-config", cnf, "-extensions", "ca"]);
    await openssl(["req", "-new", "-newkey", "rsa:2048", "-nodes", "-keyout", join(certDir, "leaf.key"), "-out", csr, "-subj", "/CN=api.typesafe.ai", "-config", cnf]);
    await openssl(["x509", "-req", "-in", csr, "-CA", ca, "-CAkey", caKey, "-set_serial", `0x${randomBytes(8).toString("hex")}`, "-out", join(certDir, "leaf.pem"), "-days", "2", "-extfile", cnf, "-extensions", "leaf"]);
    for (const file of ["ca.pem", "leaf.pem", "leaf.key"]) chmodSync(join(certDir, file), 0o644);
  })();
}

async function startStub(): Promise<void> {
  await docker([
    "run", "-d", "--name", names.stub, ...platform(), "--network", names.network, "--network-alias", "api.typesafe.ai",
    "--sysctl", "net.ipv4.ip_unprivileged_port_start=0", "--entrypoint", "node", "--env", "STUB_EXPECTED_KEY",
    "-v", `${DRIVER_DIR}:/test:ro`, "-v", `${certDir}:/certs:ro`, IMAGE, "/test/jev-stub.mjs", "/certs/leaf.pem", "/certs/leaf.key",
  ]);
  await until("stub listening", STEP_MS, async () => ((await docker(["logs", names.stub])).includes('"listening":443') ? true : undefined));
}

async function startService(configFile: string): Promise<void> {
  const volumes = ["-v", `${names.data}:/data`, "-v", `${names.keys}:/keys`, "-v", `${names.backups}:/backups`, "-v", `${configFile}:/app/groundnote.json:ro`];
  const common = ["-e", "GROUNDNOTE_CONFIG=/app/groundnote.json", "-e", "GROUNDNOTE_KEY_DIR=/keys"];
  // The model lands in the data volume, fetched from Hugging Face over TLS with Node's bundled CA list.
  await docker(["run", "--rm", ...platform(), ...volumes, ...common, IMAGE, "model", "fetch", "--json"], { timeout: SETUP_MS / 2 });
  const stub = LIVE ? [] : ["-v", `${certDir}:/certs:ro`, "-e", "NODE_EXTRA_CA_CERTS=/certs/ca.pem"];
  await docker([
    "run", "-d", "--name", names.service, ...platform(), "--network", names.network, ...volumes, ...common, ...stub,
    "-v", `${DRIVER_DIR}:/test:ro`,
    // Dev-token mode bound to loopback inside the container: nothing listens on the Docker network.
    "-e", "GROUNDNOTE_AUTH_MODE=dev-token", "-e", "GROUNDNOTE_HOST=127.0.0.1", "-e", "GROUNDNOTE_DEV_IDENTITY=pruefer@example.org",
    ...Object.keys(secrets).flatMap((name) => ["--env", name]),
    IMAGE,
  ]);
  await until("service healthy", STEP_MS, async () => {
    await driver(["health"]);
    return true;
  });
}

async function fileRules(): Promise<void> {
  await cli(["key", "create", "--instance"]);
  for (const scope of Object.keys(SCOPES)) {
    await cli(["scope", "create", scope]);
    await cli(["key", "create", "--scope", scope]);
  }
  const grantScopes = Object.keys(SCOPES).flatMap((s) => ["--scope", s]);
  await cli(["grants", "add", "--kind", "person", "--email", "pruefer@example.org", ...grantScopes, "--rights", "read,propose,decide"]);
  serviceToken = (await cli(["grants", "add", "--kind", "service", ...grantScopes, "--rights", "read,propose"])).trim();
  const approvals: string[] = [];
  for (const [scope, keys] of Object.entries(SCOPES)) {
    for (const key of keys) {
      const rule = RULES[key];
      const answer = await cli(
        ["propose", "--scope", scope, "--kind", "rule", "--statement", rule.statement, "--source-kind", "manual", "--quote", rule.statement,
          "--no-link", "--said-at", `${VALID_FROM}T10:00:00Z`, "--no-speaker", "--keyword", rule.keyword, "--valid-from", VALID_FROM, "--json"],
        { GROUNDNOTE_URL: "http://127.0.0.1:8794", GROUNDNOTE_API_TOKEN: serviceToken },
      );
      const ref = /"ref":"rule\/([a-z0-9-]+)@1"/.exec(answer)?.[1];
      if (ref === undefined) throw new Error(`proposal without ref in ${scope}`);
      approvals.push(`${ref}=${rule.keyword}=${VALID_FROM}`);
    }
  }
  await driver(["approve", ...approvals]);
}

interface IndexLine {
  scope: string;
  total: number;
  embedded: number;
  running: boolean;
  last_error: string | null;
}

async function waitForIndex(): Promise<IndexLine[]> {
  let seen = "never answered";
  return until(
    "every rule embedded",
    STEP_MS,
    async () => {
      const out = await cli(["vector-index", "status", "--json"]);
      seen = out.trim();
      const lines = JSON.parse(out) as IndexLine[];
      const failed = lines.find((l) => l.last_error !== null);
      if (failed !== undefined) throw new Error(`vector index of ${failed.scope}: ${failed.last_error ?? ""}`);
      const done = ["werk", "rerank"].every((s) => lines.some((l) => l.scope === s && l.total === SCOPES[s as "werk"].length && l.embedded === l.total));
      return done ? lines : undefined;
    },
    () => seen,
    /embed|model|onnx|vector|semantic|stage-b|error/i,
  );
}

interface UsageRow {
  scope: string;
  calls: number;
  unmetered_calls: number;
  input_tokens: number;
  output_tokens: number;
  cost_nusd: number;
}

async function usageOf(scope: string): Promise<UsageRow | undefined> {
  const out = await docker(["exec", names.service, "sqlite3", "-readonly", "-json", "/data/ops.sqlite",
    "SELECT scope, sum(calls) AS calls, sum(unmetered_calls) AS unmetered_calls, sum(input_tokens) AS input_tokens, sum(output_tokens) AS output_tokens, sum(cost_nusd) AS cost_nusd FROM ai_usage GROUP BY scope"]);
  if (out.trim() === "") return undefined;
  return (JSON.parse(out) as UsageRow[]).find((r) => r.scope === scope && r.calls > 0);
}

/** The relevance requests the stub saw, each as the rules in the order they were sent. */
async function stubRequests(): Promise<{ authorized: boolean; path: string; rules: (string | null)[] }[]> {
  const lines = (await docker(["logs", names.stub])).split("\n").filter((l) => l.startsWith("{"));
  return lines.map((l) => JSON.parse(l) as { stub: string; authorized?: boolean; path?: string; rules?: (string | null)[] })
    .filter((l) => l.path !== undefined)
    .map((l) => ({ authorized: l.authorized === true, path: l.path ?? "", rules: l.rules ?? [] }));
}

it.runIf(IMAGE === "" && process.env.GROUNDNOTE_REQUIRE_IMAGE === "1")("has an image to run against", () => {
  expect.fail("GROUNDNOTE_REQUIRE_IMAGE=1 needs GROUNDNOTE_IMAGE");
});

describe.skipIf(IMAGE === "")(`image ${IMAGE}${PLATFORM === "" ? "" : ` (${PLATFORM})`}, JEV ${LIVE ? "live" : "stub"}`, () => {
  beforeAll(async () => {
    if (LIVE && secrets.TYPESAFE_API_KEY === "") throw new Error("GROUNDNOTE_IMAGE_JEV=live needs TYPESAFE_API_KEY in the environment");
    const dir = tempDir("groundnote-image-config-");
    chmodSync(dir, 0o755);
    const configFile = join(dir, "groundnote.json");
    writeFileSync(configFile, JSON.stringify(CONFIG), { mode: 0o644 });
    await docker(["network", "create", names.network]);
    for (const volume of [names.data, names.keys, names.backups]) await docker(["volume", "create", volume]);
    if (!LIVE) {
      await writeCertificates();
      await startStub();
    }
    await startService(configFile);
    await fileRules();
    await waitForIndex();
  }, SETUP_MS);

  afterAll(async () => {
    const quiet = (args: readonly string[]): Promise<unknown> => docker(args, { timeout: 120_000 }).catch(() => undefined);
    await quiet(["rm", "-f", names.service, names.stub]);
    await quiet(["volume", "rm", names.data, names.keys, names.backups]);
    await quiet(["network", "rm", names.network]);
  }, 300_000);

  it("stage b finds a rule only by its meaning, across languages", async () => {
    const lexical = await search("lexikal", SEMANTIC_QUERY);
    expect(lexical.stages.a.state).toBe("ran");
    expect(lexical.bundles).toEqual([]);

    const answer = await search("werk", SEMANTIC_QUERY);
    expect(answer.stages.b).toMatchObject({ state: "ran" });
    expect(answer.stages.c.state).toBe("off");
    expect(answer.bundles.map((b) => ruleOf(b.head.title))[0]).toBe("coffee");
  }, STEP_MS);

  it.skipIf(LIVE)("stage c reaches api.typesafe.ai over TLS, orders by its scores and books the reported usage", async () => {
    const before = (await stubRequests()).length;
    const plain = await search("werk", RERANK_QUERY);
    const reranked = await search("rerank", RERANK_QUERY);
    expect(plain.stages.c.state).toBe("off");
    expect(reranked.stages.b.state).toBe("ran");
    expect(reranked.stages.c).toMatchObject({ state: "ran" });

    const seen = (await stubRequests()).slice(before);
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((r) => r.authorized && r.path === "/v1/systemone")).toBe(true);
    const relevance = seen.find((r) => r.rules.some((x) => x !== null));
    if (relevance === undefined) throw new Error("the stub saw no relevance request");
    const sent = relevance.rules.map((r) => ruleOf(r ?? ""));
    const order = (a: SearchAnswer): RuleKey[] => a.bundles.map((b) => ruleOf(b.head.title));
    expect(sent.length).toBeGreaterThanOrEqual(2);
    // a+b without c is the order the candidates went out in; the stub's rising scores turn it round.
    expect(order(plain)).toEqual(sent);
    expect(order(reranked)).toEqual([...sent].reverse());

    const usage = await until("usage booked", STEP_MS, () => usageOf("rerank"));
    expect(usage.unmetered_calls).toBe(0);
    expect(usage.input_tokens).toBe(1000 * usage.calls);
    expect(usage.output_tokens).toBe(3 * usage.calls);
    expect(usage.cost_nusd).toBe(42 * usage.input_tokens);
  }, STEP_MS);

  it.runIf(LIVE)("stage c runs against the live service and books its usage", async () => {
    const reranked = await search("rerank", RERANK_QUERY);
    expect(reranked.stages.c).toMatchObject({ state: "ran" });
    const usage = await until("usage booked", STEP_MS, () => usageOf("rerank"));
    expect(usage.calls).toBeGreaterThan(0);
  }, STEP_MS);
});
