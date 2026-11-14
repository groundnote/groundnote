import { chmodSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import { spawnRunner } from "../../src/backup/runner.js";
import { CommandError, EXIT, jsonLine, type CommandIo, type OpsCall } from "../../src/ops/cli-io.js";
import { runCommand } from "../../src/ops/cli-run.js";
import { EXPECT_FORMAT } from "../../src/ops/cli-sealed-first-use.js";
import { CHAIN_EXPORT_FORMAT, chainPinCommands } from "../../src/ops/cli-sealed-pin.js";
import { openPinStore } from "../../src/sealed/pin-store.js";
import { sshFingerprint } from "../../src/sealed/ssh-signature.js";
import type { Recipient, StrictRecipientSet } from "../../src/sealed/statements.js";
import { isInvisible } from "../../src/security/untrusted.js";
import { recipientEntry, signStatement, sshKey, tagRecipient, x25519Recipient, type SshTestKey } from "../helpers/sealed-keys.js";
import { tempDir } from "../support/db.js";

// 5a: every `--json` line of `src/ops/**` and the export on `--stdout` escape what `isInvisible` names. Every value is invented.

const AT = "2026-11-10T10:00:00Z";
/** NEL, CSI, RIGHT-TO-LEFT OVERRIDE and ZERO WIDTH SPACE between plain letters. */
const HOSTILE = "a\u0085b\u009Bc\u202Ed\u200Be";
const HOSTILE_ESCAPED = "a\\u0085b\\u009bc\\u202ed\\u200be";
const RAW = /[\u0085\u009B\u202E\u200B]/u;
const PRINTABLE_ASCII_LINE = /^[\x20-\x7e]*\n$/u;

let online: SshTestKey;
let recovery: SshTestKey;
let interactive: Extract<Recipient, { kind: "interactive" }>;
let recoveryHolder: Extract<Recipient, { kind: "recovery" }>;

beforeAll(async () => {
  online = sshKey("ecdsa");
  recovery = sshKey("ed25519");
  interactive = recipientEntry("interactive", tagRecipient(), sshKey("ecdsa").publicKey);
  recoveryHolder = recipientEntry("recovery", await x25519Recipient());
});

interface Captured {
  io: CommandIo;
  out: () => string;
  err: () => string;
}

function captured(dir: string): Captured {
  let out = "";
  let err = "";
  const io: CommandIo = {
    env: {},
    stdout: (text) => {
      out += text;
    },
    stderr: (text) => {
      err += text;
    },
    fetch: () => Promise.reject(new Error("no network")),
    runner: spawnRunner,
    cwd: dir,
    home: dir,
    stdin: {
      isTTY: false,
      readAll: () => Promise.reject(new Error("readAll is not used")),
      readSecret: () => Promise.reject(new Error("no secret is read")),
      readLine: (prompt) => Promise.reject(new Error(`unexpected prompt: ${prompt}`)),
    },
  };
  return { io, out: () => out, err: () => err };
}

const replying = (status: number, body: unknown): (() => OpsCall) => () => () => Promise.resolve({ status, body });

function strictSet(): StrictRecipientSet {
  return {
    v: 1, instance: "inst-a", scope: "acme", tier: "strict", epoch: 1, created_at: AT,
    recipients: [interactive, recoveryHolder],
    signers: [{ key: online.publicKey, role: "online" }, { key: recovery.publicKey, role: "recovery" }],
    kind_floors: {},
  };
}

/** The host's chain answer: strict epoch 1, plus a confirmation that carries the hostile code points and counts for nothing. */
function chainAnswer(): Record<string, unknown> {
  const signed = signStatement(online, "groundnote-sealed-set", strictSet());
  const epoch = {
    tier: "strict", epoch: 1, statement: Buffer.from(signed.bytes).toString("utf8"), signature: signed.signature,
    signer_fingerprint: sshFingerprint(online.publicKey), signer_role: "online", received_at: AT, voided_by: null,
    signers: { before: [], after: [] }, recipients: { before: [], after: [] },
    confirmations: [{ holder: "h-noise001", statement: `statement ${HOSTILE}`, signature: `signature ${HOSTILE}`, received_at: AT }],
  };
  return { instance: "inst-a", scope: "acme", tier: "strict", epochs: [epoch], sealing_head: { strict: 1, standard: null } };
}

/** An expectation file as the operator writes it from own key, devices and paper. */
function expectFile(dir: string): string {
  const path = join(dir, "expect.json");
  const signers = [{ role: "online", fingerprint: sshFingerprint(online.publicKey) }, { role: "recovery", fingerprint: sshFingerprint(recovery.publicKey) }];
  const recipients = [interactive, recoveryHolder].map((r) => ({ kind: r.kind, fingerprint: r.fingerprint }));
  writeFileSync(path, JSON.stringify({ format: EXPECT_FORMAT, instance: "inst-a", scope: "acme", signers, recipients, signing_keys: [{ kind: "interactive", fingerprint: sshFingerprint(interactive.signing_key) }], kind_floors: {} }));
  chmodSync(path, 0o600);
  return path;
}

const pinned = (dir: string): number[] => openPinStore({ root: join(dir, "pins"), instance: "inst-a", scope: "acme", create: false }).history("strict").map((p) => p.set.epoch);

describe("jsonLine", () => {
  it("names C1, DEL, the bidi controls and the line and paragraph separators invisible", () => {
    const bidi = [0x061c, 0x200e, 0x200f, 0x202a, 0x202b, 0x202c, 0x202d, 0x202e, 0x2066, 0x2067, 0x2068, 0x2069];
    const c1 = Array.from({ length: 0x20 }, (_, i) => 0x80 + i);
    for (const codePoint of [0x7f, ...c1, ...bidi, 0x2028, 0x2029, 0x200b, 0xfeff, 0xe0041]) expect(isInvisible(codePoint), codePoint.toString(16)).toBe(true);
  });

  it("escapes every invisible code point, above U+FFFF as two surrogate escapes, and parses to the same value", () => {
    const value = { message: `${HOSTILE}\u007F\u2028\u2029\u{E0041}`, list: [HOSTILE] };
    const line = jsonLine(value);
    expect(line).toBe(`{"message":"${HOSTILE_ESCAPED}\\u007f\\u2028\\u2029\\udb40\\udc41","list":["${HOSTILE_ESCAPED}"]}`);
    expect(JSON.parse(line)).toEqual(value);
  });

  it("leaves a line with umlauts as JSON.stringify writes it", () => {
    const value = { message: "Prüfung der Größe für Ärger, Öl und Übermaß", tab: "a\tb" };
    expect(jsonLine(value)).toBe(JSON.stringify(value));
  });

  it("refuses a value without JSON form with unexpected-response, not a TypeError", () => {
    for (const value of [undefined, () => 1, Symbol("x")]) {
      expect(() => jsonLine(value)).toThrow(CommandError);
      expect(() => jsonLine(value)).toThrow(expect.objectContaining({ code: "unexpected-response", message: "the answer is not JSON" }));
    }
  });
});

describe("--json lines with host text", () => {
  it("a host's error body gives a line with the escapes only, and parsing it gives the original strings", async () => {
    const dir = tempDir("groundnote-json-");
    const body = { error: "sealed-chain-missing", message: `no chain ${HOSTILE}`, remedy: HOSTILE };
    const run = captured(dir);
    expect(await runCommand(["sealed", "chain", "show", "acme", "--json"], run.io, replying(404, body))).toBe(EXIT.failed);
    expect(run.out()).toMatch(PRINTABLE_ASCII_LINE);
    expect(run.out()).not.toMatch(RAW);
    expect(run.out()).toContain(`"remedy":"${HOSTILE_ESCAPED}"`);
    expect(JSON.parse(run.out())).toEqual(body);
  });

  it("a host's answer gives a line with the escapes only, and parsing it gives the original strings", async () => {
    const dir = tempDir("groundnote-json-");
    const answer = chainAnswer();
    const run = captured(dir);
    expect(await runCommand(["sealed", "chain", "show", "acme", "--json"], run.io, replying(200, answer))).toBe(EXIT.ok);
    expect(run.out()).toMatch(PRINTABLE_ASCII_LINE);
    expect(run.out()).not.toMatch(RAW);
    expect(run.out()).toContain(`"signature":"signature ${HOSTILE_ESCAPED}"`);
    expect(JSON.parse(run.out())).toEqual(answer);
  });
});

describe("sealed chain export --stdout", () => {
  it("prints the export escaped, and sealed chain pin --remote pins it as it pins the unescaped export", async () => {
    const dir = tempDir("groundnote-json-");
    const answer = chainAnswer();
    const exported = captured(dir);
    expect(await runCommand(["sealed", "chain", "export", "acme", "--stdout"], exported.io, replying(200, answer))).toBe(EXIT.ok);
    const text = exported.out();
    expect(text).not.toMatch(RAW);
    expect(text).toContain(`"statement": "statement ${HOSTILE_ESCAPED}"`);
    expect(text.split("\n").length).toBeGreaterThan(10);
    const plain = JSON.parse(text) as { format: string; epochs: { confirmations: { statement: string; signature: string }[] }[] };
    expect(plain.format).toBe(CHAIN_EXPORT_FORMAT);
    expect(plain.epochs[0]?.confirmations).toEqual([{ statement: `statement ${HOSTILE}`, signature: `signature ${HOSTILE}` }]);

    const fromHost = join(dir, "from-host.json");
    writeFileSync(fromHost, text);
    const ssh = join(dir, "fake-ssh");
    writeFileSync(ssh, `#!/bin/sh\ncat '${fromHost}'\n`);
    chmodSync(ssh, 0o755);
    const remote = captured(dir);
    const args = ["--scope", "acme", "--instance", "inst-a", "--expect", expectFile(dir), "--pin-dir", join(dir, "pins"), "--json"];
    expect(await chainPinCommands(ssh).pin([...args, "--remote", "ops@vault"], remote.io)).toBe(EXIT.ok);
    expect(pinned(dir)).toEqual([1]);

    const other = tempDir("groundnote-json-");
    const unescaped = join(other, "unescaped.json");
    writeFileSync(unescaped, JSON.stringify(plain, null, 2));
    const local = captured(other);
    expect(await chainPinCommands("/nonexistent/ssh").pin(["--scope", "acme", "--instance", "inst-a", "--expect", expectFile(other), "--pin-dir", join(other, "pins"), "--json", "--file", unescaped], local.io)).toBe(EXIT.ok);
    expect(pinned(other)).toEqual([1]);
    expect(JSON.parse(remote.out())).toEqual(JSON.parse(local.out()));
  });
});

/**
 * Every `JSON.stringify` of `src/ops/**`, by file and count. A `--json` line goes through `jsonLine`, so none of these
 * writes to stdout itself; a new one fails here until it is listed and reviewed (S5 of 5a).
 */
const STRINGIFY_ALLOWLIST: Readonly<Record<string, number>> = {
  "cli-args.ts": 1, // size of the request body against its limit
  "cli-config.ts": 1, // groundnote.json written to disk
  "cli-http.ts": 1, // request body to the API
  "cli-import.ts": 1, // size of the request body against its limit
  "cli-io.ts": 1, // jsonLine itself
  "cli-ops-client.ts": 1, // request body to the ops socket
  "cli-sealed-create.ts": 1, // the subject as a form field
  "cli-sealed-dates.ts": 1, // the reader's pin file
  "cli-sealed-op.ts": 2, // a host text quoted on stderr after visible(); the revocation file
  "cli-sealed.ts": 1, // the chain export: to a file, or to stdout through escapeInvisibleJson
};

const OUTSIDE_5A = "host text, not escaped, outside 5a (follow-up)";

/**
 * Every `stdout(` call, `process.stdout` and `console.` of `src/ops/**`, by file and count, with where its text comes
 * from. Raw host text in a template string or a new sink fails here until it is listed and reviewed (S2, R3 of the 5a
 * review).
 */
const STDOUT_ALLOWLIST: Readonly<Record<string, { count: number; source: string }>> = {
  "cli.ts": { count: 1, source: "the one sink: io.stdout of every command, written to process.stdout" },
  "cli-backup-run.ts": { count: 4, source: "jsonLine of the host's answers and the CLI's own run report" },
  "cli-commands.ts": { count: 4, source: "jsonLine of the host's answers and the CLI's own reports" },
  "cli-config.ts": { count: 4, source: "jsonLine, or the CLI's own config path, approval URL and version" },
  "cli-eval.ts": { count: 3, source: "jsonLine of the CLI's own eval reports" },
  "cli-grants.ts": { count: 2, source: `jsonLine of the host's answer; the grant token: ${OUTSIDE_5A}` },
  "cli-io.ts": { count: 1, source: "emit: jsonLine of the host's answer" },
  "cli-memory.ts": { count: 1, source: `connector, token and received_at of the verification answer: ${OUTSIDE_5A}` },
  "cli-model.ts": { count: 2, source: "jsonLine of the CLI's own model check" },
  "cli-run.ts": { count: 2, source: "report: jsonLine of the host's error body or the CLI's own error" },
  "cli-sealed-create.ts": { count: 2, source: "jsonLine of the CLI's own alarms with host text" },
  "cli-sealed-dates.ts": { count: 1, source: "jsonLine of the CLI's own report" },
  "cli-sealed-op.ts": { count: 1, source: "jsonLine of the CLI's own error with host text" },
  "cli-sealed-pin.ts": { count: 1, source: "jsonLine of the CLI's own pin report" },
  "cli-sealed.ts": { count: 1, source: "the chain export through escapeInvisibleJson" },
  "doctor/run.ts": { count: 2, source: "jsonLine of the CLI's own doctor report" },
};

describe("source check", () => {
  const root = fileURLToPath(new URL("../../src/ops/", import.meta.url));
  const files = readdirSync(root, { recursive: true, encoding: "utf8" }).filter((file) => file.endsWith(".ts"));
  const source = (file: string): string => readFileSync(join(root, file), "utf8");
  const countsOf = (pattern: RegExp): Record<string, number> =>
    Object.fromEntries(
      files.flatMap((file) => {
        const count = source(file).match(pattern)?.length ?? 0;
        return count === 0 ? [] : [[relative(root, join(root, file)), count] as const];
      }),
    );

  it("lists every JSON.stringify of src/ops by file and count", () => {
    expect(countsOf(/JSON\.stringify\(/gu)).toEqual(STRINGIFY_ALLOWLIST);
  });

  it("lists every stdout call, process.stdout and console. of src/ops by file and count", () => {
    expect(countsOf(/stdout\(|process\.stdout|console\./gu)).toEqual(Object.fromEntries(Object.entries(STDOUT_ALLOWLIST).map(([file, entry]) => [file, entry.count])));
  });

  it("writes to stdout only through the escape", () => {
    for (const file of files) {
      for (const line of source(file).split("\n").filter((l) => l.includes("stdout("))) expect(line, file).not.toContain("JSON.stringify");
    }
    expect(source("cli-sealed.ts")).toContain("io.stdout(escapeInvisibleJson(content));");
  });
});
