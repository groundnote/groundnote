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

describe("host text on stdout without --json", () => {
  /** CSI, RIGHT-TO-LEFT OVERRIDE and ZERO WIDTH SPACE: the three code points the follow-up of 5a names. */
  const STEERING = "x\u009By\u202Ez\u200B";
  const STEERING_RAW = /[\u009B\u202E\u200B]/u;
  /** STEERING after visible(). */
  const SHOWN = "x[U+009B]y[U+202E]z[U+200B]";
  const SERVICE_TOKEN = "gn_Ab3dE5fG7hJ9kL1mN3pQ5rS7tU9vW1xY3zA5bC7d-_e";
  const AGENT_TOKEN = "gna_Zy8xW6vU4tS2rQ0pO8nM6lK4jI2hG0fE8dC6bA4z_-9";
  const serviceAdd = ["grants", "add", "--kind", "service", "--scope", "acme", "--rights", "read"];

  it("prints a service and an agent token of the bearer format byte for byte, alone on stdout", async () => {
    expect(SERVICE_TOKEN).toHaveLength(46);
    expect(AGENT_TOKEN).toHaveLength(47);
    const service = captured(tempDir("groundnote-json-"));
    expect(await runCommand(serviceAdd, service.io, replying(201, { id: "g-1", token: SERVICE_TOKEN }))).toBe(EXIT.ok);
    expect(service.out()).toBe(`${SERVICE_TOKEN}\n`);
    const agent = captured(tempDir("groundnote-json-"));
    const agentAdd = ["grants", "add", "--kind", "agent", "--scope", "acme", "--expires-in", "7"];
    expect(await runCommand(agentAdd, agent.io, replying(201, { id: "g-2", token: AGENT_TOKEN, expires_at: AT }))).toBe(EXIT.ok);
    expect(agent.out()).toBe(`${AGENT_TOKEN}\n`);
  });

  it.each([
    ["with steering code points", `gn_${STEERING}`],
    ["of the bearer alphabet but too short", "gn_Ab3dE5fG7hJ9"],
    ["of the bearer format with a steering code point inside", `${SERVICE_TOKEN.slice(0, 20)}\u202E${SERVICE_TOKEN.slice(21)}`],
  ])("refuses a token %s with unexpected-response and prints none of it", async (_, token) => {
    for (const json of [false, true]) {
      const run = captured(tempDir("groundnote-json-"));
      expect(await runCommand(json ? [...serviceAdd, "--json"] : serviceAdd, run.io, replying(201, { id: `g-${STEERING}`, token }))).toBe(EXIT.failed);
      expect(run.err()).toContain("unexpected-response: the grant answer holds a token outside the bearer format");
      expect(run.err()).toContain(`grant g-${SHOWN} exists: disable it with grants disable`);
      expect(run.out()).toBe(json ? `${jsonLine({ error: "unexpected-response", message: run.err().slice("unexpected-response: ".length, -1) })}\n` : "");
      expect(run.out() + run.err()).not.toContain(token);
      expect(run.out() + run.err()).not.toMatch(STEERING_RAW);
    }
  });

  it("makes the grant id of grants add and id, identity, fingerprint and label of grants list visible on stderr", async () => {
    const shown = SHOWN;
    const added = captured(tempDir("groundnote-json-"));
    expect(await runCommand(serviceAdd, added.io, replying(201, { id: `g-${STEERING}`, token: SERVICE_TOKEN }))).toBe(EXIT.ok);
    expect(added.err()).toBe(`created grant g-${shown}\n`);
    expect(added.out()).toBe(`${SERVICE_TOKEN}\n`);

    const grant = { kind: "person", auth: "email", fingerprint: null, scopes: ["acme"], rights: ["read"], active: true, created_at: AT, disabled_at: null, expires_at: null, expired: false };
    const grants = [
      { ...grant, id: `g-${STEERING}`, identity: `id-${STEERING}`, label: `label ${STEERING}` },
      { ...grant, id: "g-2", kind: "service", auth: "bearer", identity: null, fingerprint: `fp-${STEERING}`, label: null },
    ];
    const listed = captured(tempDir("groundnote-json-"));
    expect(await runCommand(["grants", "list"], listed.io, replying(200, { grants }))).toBe(EXIT.ok);
    expect(listed.err()).not.toMatch(STEERING_RAW);
    expect(listed.err()).toBe(
      `active   g-${shown} email id-${shown} scopes=acme rights=read "label ${shown}" since ${AT}\n` +
        `active   g-2 bearer fp-${shown} scopes=acme rights=read since ${AT}\n`,
    );
    expect(listed.out()).toBe("");
  });

  const s = (prefix: string): string => `${prefix}${STEERING}`;
  const LOGIN = "0b5f3c1e-7a2d-4c8e-9f10-2a3b4c5d6e7f";
  it.each<[string, string[], unknown[], number, string[]]>([
    [
      "key list",
      ["key", "list"],
      [{ keys: [{ scope: s("scope-"), key_id: s("k-"), recipient: s("age1"), current: true, created_at: AT, rotated_at: null, discarded_at: null, identity_present: true }] }],
      EXIT.ok,
      [`scope-${SHOWN} k-${SHOWN} age1${SHOWN} current`],
    ],
    [
      "vector-index status",
      ["vector-index", "status"],
      [[{ scope: s("scope-"), model: s("m-"), total: 1, embedded: 0, other_model: 0, running: false, last_error: s("e-") }]],
      EXIT.ok,
      [`scope-${SHOWN} m-${SHOWN}: 0 of 1 embedded`, `last error: e-${SHOWN}`],
    ],
    [
      "backup verify",
      ["backup", "verify"],
      [{ ok: false, scopes: [{ scope: s("scope-"), ok: false, exceptions: [], sources: [{ source: s("src-"), ok: false, checks: [{ check: s("c-"), ok: false, detail: s("d-") }] }] }] }],
      EXIT.verifyFailed,
      [`FAILED scope-${SHOWN}`, `FAILED src-${SHOWN} c-${SHOWN}: d-${SHOWN}`],
    ],
    [
      "backup run",
      ["backup", "run"],
      [{ ok: true, kind: "copy", ran: false, started_at: AT, finished_at: AT, message: s("nothing-"), ops: null, scopes: [] }],
      EXIT.ok,
      [`nothing-${SHOWN}`],
    ],
    [
      "eval run",
      ["eval", "run"],
      [{ scopes: [{ scope: s("scope-"), outcome: "incomplete", error: s("err-"), cause: s("cause-"), cases: 0, metrics: [] }] }],
      EXIT.failed,
      [`scope-${SHOWN} (0 cases): err-${SHOWN} (cause-${SHOWN})`],
    ],
    [
      "feeders login",
      ["feeders", "login", "mail-a"],
      [
        { login_id: LOGIN, user_code: s("C-"), verification_uri: `https://login.example/${STEERING}`, mailbox: s("box-"), expires_at: AT, interval_s: 1 },
        { state: "done", mailbox: s("box-") },
      ],
      EXIT.ok,
      [`Open https://login.example/${SHOWN} and enter the code C-${SHOWN}.`, `Sign in as box-${SHOWN};`, `signed in: mail-a reads box-${SHOWN} from now on`],
    ],
  ])("%s makes the host's text visible on stderr", async (_, args, answers, exit, lines) => {
    const run = captured(tempDir("groundnote-json-"));
    run.io.sleep = () => Promise.resolve();
    let call = 0;
    const ops = (): OpsCall => () => Promise.resolve({ status: 200, body: answers[Math.min(call++, answers.length - 1)] });
    expect(await runCommand(args, run.io, ops)).toBe(exit);
    expect(run.err()).not.toMatch(STEERING_RAW);
    for (const line of lines) expect(run.err()).toContain(line);
  });

  it("makes connector, token and received_at of the verification line visible, and leaves a plain line as it is", async () => {
    const hostile = captured(tempDir("groundnote-json-"));
    const answer = { connectors: [{ connector: `notion-${STEERING}`, token: `secret_${STEERING}`, received_at: AT }] };
    expect(await runCommand(["notion", "verification"], hostile.io, replying(200, answer))).toBe(EXIT.ok);
    expect(hostile.out()).not.toMatch(STEERING_RAW);
    expect(hostile.out()).toBe(`notion-x[U+009B]y[U+202E]z[U+200B]\tsecret_x[U+009B]y[U+202E]z[U+200B]\t${AT}\n`);

    const plain = captured(tempDir("groundnote-json-"));
    const token = "secret_Qw3rTy7uIo9pAs2dFg4hJk6lZx8cVb0nM1";
    expect(await runCommand(["notion", "verification"], plain.io, replying(200, { connectors: [{ connector: "notion", token, received_at: AT }] }))).toBe(EXIT.ok);
    expect(plain.out()).toBe(`notion\t${token}\t${AT}\n`);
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
  "cli-sealed-direct.ts": 2, // a request body to a holder over the direct path; the receipts file
  "cli-sealed-manifest.ts": 2, // quoted(): a host string as a JSON string, then visible(); the signatures file written to disk
  "cli-sealed-op.ts": 2, // a host text quoted on stderr after visible(); the revocation file
  "cli-sealed.ts": 1, // the chain export: to a file, or to stdout through escapeInvisibleJson
  "cli-setup.ts": 1, // groundnote.json written to disk by setup files
};

/**
 * Every `stdout(` call, `process.stdout` and `console.` of `src/ops/**`, by file and count, with where its text comes
 * from. Raw host text in a template string or a new sink fails here until it is listed and reviewed (S2, R3 of the 5a
 * review).
 */
const STDOUT_ALLOWLIST: Readonly<Record<string, { count: number; source: string }>> = {
  "cli.ts": { count: 2, source: "the one sink: io.stdout of every command, written to process.stdout; whether it is a terminal (rule attest)" },
  "cli-backup-run.ts": { count: 4, source: "jsonLine of the host's answers and the CLI's own run report" },
  "cli-commands.ts": { count: 4, source: "jsonLine of the host's answers and the CLI's own reports" },
  "cli-config.ts": { count: 4, source: "jsonLine, or the CLI's own config path, approval URL and version" },
  "cli-eval.ts": { count: 4, source: "jsonLine of the CLI's own eval reports" },
  "cli-grants.ts": { count: 2, source: "jsonLine of the host's answer; the grant token, printed only in the bearer format" },
  "cli-io.ts": { count: 1, source: "emit: jsonLine of the host's answer" },
  "cli-memory.ts": { count: 1, source: "connector, token and received_at of the verification answer after visible()" },
  "cli-model.ts": { count: 2, source: "jsonLine of the CLI's own model check" },
  "cli-run.ts": { count: 2, source: "report: jsonLine of the host's error body or the CLI's own error" },
  "cli-sealed-create.ts": { count: 2, source: "jsonLine of the CLI's own alarms with host text" },
  "cli-sealed-dates.ts": { count: 1, source: "jsonLine of the CLI's own report" },
  "cli-sealed-manifest.ts": { count: 1, source: "jsonLine of the CLI's own alarm with host text" },
  "cli-sealed-op.ts": { count: 1, source: "jsonLine of the CLI's own error with host text" },
  "cli-sealed-pin.ts": { count: 1, source: "jsonLine of the CLI's own pin report" },
  "cli-sealed-revocations.ts": { count: 2, source: "jsonLine of the CLI's own status and resend reports; holder ids from the pinned chains, state ids checked by StateId" },
  "cli-sealed.ts": { count: 1, source: "the chain export through escapeInvisibleJson" },
  "cli-approval.ts": { count: 35, source: "approval standing-discard list: the standing policy line (id, state and hits as enums, times, the attester's e-mail after visible(), counts) checked by StandingDiscardList; approval standing-discard sample: rule and source ids, exception ids and the statement after visible(), the place of volume a number, checked by StandingSampleAnswer;approval sample judge-status:the switch, the model after visible(), counts, draw and run times, the skip enum keys, the run id and the class counts checked by SampleJudgeStatus; approval rejudge: window, cost, day, budget, agent and left-selection counts checked by ApprovalRejudgeAnswer, supported refs and held reasons after visible(); approval rerun: adopted refs, bases, held bases and the held proposals' current exception and pattern ids, doubt site keys (D466), exception sets and digit-run fields (D474) of the host after visible(), digit-run rules checked by DigitRunTrigger, the fixed keys of the measured duplicates (D481), the standing discard's hits and halt reasons (D480) and counts checked by ApprovalRerunAnswer; discard-policy list and apply: the policy line (ids, enums, dates, source ids after visible()), rejected refs and reasons after visible(), counts checked by DiscardPolicyList and DiscardApplyAnswer" },
  "cli-trust.ts": { count: 2, source: "trust rerun: adopted refs and held reasons of the host after visible(), counts checked by TrustRerunAnswer" },
  "doctor/run.ts": { count: 2, source: "jsonLine of the CLI's own doctor report" },
};

/**
 * Every `stderr(` call, `process.stderr` and `console.error` of `src/ops/**`, by file and count, with where its text comes
 * from. Free host text (a string field of an answer without a fixed format) reaches stderr only through visible(); a new
 * sink fails here until it is listed and reviewed (S2 of the security review of this PR).
 */
const STDERR_ALLOWLIST: Readonly<Record<string, { count: number; source: string }>> = {
  "cli.ts": { count: 3, source: "the one sink: io.stderr of every command, and the CLI's own start error; whether it is a terminal (rule attest)" },
  "cli-trust.ts": {
    count: 12,
    source:
      "rule attest: statement, quote, source, date, filer and the answer after visible(); TRUST_LIMIT, the unchecked hint and the CLI's own refusal; trust weekly: the empty list with the scope and `since` checked by WeeklyList (the list itself through renderHuman), the discard policies' ids, states and counts checked by WeeklyList; trust rerun: the scope checked by ScopeName and the counts checked by TrustRerunAnswer",
  },
  "cli-approval.ts": { count: 22, source: "approval standing-discard attest, revoke, list and sample: the dry run's counts per hit checked by ApprovalRerunAnswer, the standing policy line checked by StandingDiscardState, the sample's counts, hit and seed checked by StandingSampleAnswer, the CLI's own refusal without a terminal;approval rejudge:run id, counts, the halt enum and next_after checked by ApprovalRejudgeAnswer; approval rerun: run id, counts and mode checked by ApprovalRerunAnswer, next_after an integer; approval brake release: scope, time and counts checked by BrakeReleaseAnswer, and the CLI's own refusal without a terminal; discard-policy draft, withdraw, attest, revoke, list and apply: the policy line, the set hash, skip reasons after visible() and counts checked by the discard schemas, the CLI's own refusal without a terminal" },
  "cli-backup-run.ts": { count: 14, source: "run, probe and verify texts of the host after visible(); the CLI's own dead-man lines from groundnote.json" },
  "cli-commands.ts": { count: 11, source: "backup verify after visible(); export and restore lines from the local machine" },
  "cli-config.ts": { count: 3, source: "the CLI's own config file and path" },
  "cli-eval.ts": { count: 11, source: "scope, error, cause, fingerprint and time of the host after visible(); metrics, outcomes and use watch errors are enums, its numbers integers" },
  "cli-feeders.ts": { count: 2, source: "user_code, verification_uri and mailbox of the host after visible()" },
  "cli-grants.ts": { count: 5, source: "grant id, identity, fingerprint and label of the host after visible(); scope names and ids from argv" },
  "cli-holder.ts": { count: 7, source: "the holder's own run report; an alarm detail after visible(); the gate's switch and the seq and time of manifest.json, parsed by its schema, the time after visible()" },
  "cli-import.ts": { count: 3, source: "counts, indexes and the host's error code after visible()" },
  "cli-io.ts": { count: 1, source: "renderHuman: foreign text framed by renderResultForModel" },
  "cli-keyholder.ts": { count: 20, source: "times, fingerprints, codes and channel contacts of the host after visible(); holder ids checked by HolderId" },
  "cli-keys.ts": { count: 8, source: "scope, key_id, recipient and rotated of the host after visible(); local key ids and paths" },
  "cli-memory.ts": { count: 1, source: "the CLI's own line" },
  "cli-model.ts": { count: 2, source: "the CLI's own check of local model files" },
  "cli-run.ts": { count: 9, source: "help texts; usage errors from argv; code and message of a CommandError after visible()" },
  "cli-sealed-create.ts": { count: 3, source: "signed days of the CLI's own statement; alarm messages after visible()" },
  "cli-sealed-dates.ts": { count: 8, source: "the CLI's own report from the pin; host text after visible()" },
  "cli-sealed-first-use.ts": { count: 2, source: "values of the expectation file and of the export checked by the statement schemas" },
  "cli-sealed-manifest.ts": { count: 8, source: "the manifest's diff and the host's heads, every string leaf through visible() (shown()); alarms after visible(); the scopes sign signs for through quoted() and the CLI's own signatures path" },
  "cli-sealed-op.ts": { count: 9, source: "the operation rendered through visible(); alarm details after visible(); pinned fingerprints; holder ids of the pinned chains" },
  "cli-sealed-pin.ts": { count: 24, source: "statements checked by the statement schemas, fingerprints computed here, the draft through printable(); a stop after visible(); holder ids of pinned epochs" },
  "cli-sealed-revocations.ts": { count: 6, source: "holder ids of the pinned chains, state ids checked by StateId, the CLI's own counts, reasons and list hashes" },
  "cli-sealed-setup-check.ts": { count: 1, source: "the CLI's own lines; the forwardagent value, account and path through shown(), the host argument checked to hold no blank, control or format character" },
  "cli-sealed.ts": { count: 18, source: "instance, fingerprints, times and holders of the host after visible(); statements checked by the statement schemas" },
  "cli-setup.ts": { count: 9, source: "the CLI's own paths and next steps; scope names of groundnote.json checked by ScopeName; key ids and grant ids of the host after visible(); the e-mail from argv checked by z.email(); the Access client id from argv checked as visible ASCII by AccessCommonName" },
  "cli-vector-index.ts": { count: 3, source: "scope, model and last_error of the host after visible()" },
  "doctor/run.ts": { count: 4, source: "message and remedy of each finding after visible(); the CLI's own counts" },
};

/**
 * The prompt path to stderr: every `readLine(` and `readSecret(` of `src/ops/**`, by file and count, with where its prompt
 * comes from. A prompt holds no free host text; a new one fails here until it is listed and reviewed (R4 of this PR's review).
 */
const PROMPT_ALLOWLIST: Readonly<Record<string, { count: number; source: string }>> = {
  "cli-config.ts": { count: 1, source: "the CLI's own key name of cli.json" },
  "cli-io.ts": { count: 2, source: "the Stdin interface" },
  "cli-trust.ts": { count: 1, source: "rule attest: a fixed prompt with the rule id and the e-mail checked by their schemas" },
  "cli-approval.ts": { count: 3, source: "approval brake release, discard-policy attest|revoke and standing-discard attest|revoke: a fixed prompt with the scope, the policy id, the dry-run count, the hits checked against STANDING_HITS and the e-mail of --as checked by their schemas" },
  "cli-sealed-manifest.ts": { count: 1, source: "a fixed prompt with the draft's seq and the CLI's own group names" },
  "cli-sealed-create.ts": { count: 1, source: "a fixed prompt" },
  "cli-sealed-op.ts": { count: 1, source: "a fixed prompt" },
  "cli-sealed-pin.ts": { count: 1, source: "ask: fixed prompts, and labels of typed values from a recipient's literal kind and its HolderId of the checked statement" },
  "cli-setup.ts": { count: 1, source: "setup files and setup service: a fixed prompt with the CLI's own flag name" },
  "cli-stdin.ts": { count: 2, source: "the terminal implementation of Stdin" },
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

  it("lists every stderr call, process.stderr and console.error of src/ops by file and count", () => {
    expect(countsOf(/stderr\(|process\.stderr|console\.error/gu)).toEqual(Object.fromEntries(Object.entries(STDERR_ALLOWLIST).map(([file, entry]) => [file, entry.count])));
  });

  it("lists every readLine and readSecret prompt of src/ops by file and count", () => {
    expect(countsOf(/readLine\(|readSecret\(/gu)).toEqual(Object.fromEntries(Object.entries(PROMPT_ALLOWLIST).map(([file, entry]) => [file, entry.count])));
  });

  it("writes to stdout only through the escape", () => {
    for (const file of files) {
      for (const line of source(file).split("\n").filter((l) => l.includes("stdout("))) expect(line, file).not.toContain("JSON.stringify");
    }
    expect(source("cli-sealed.ts")).toContain("io.stdout(escapeInvisibleJson(content));");
  });
});
