import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { spawnRunner } from "../../src/backup/runner.js";
import { failure } from "../../src/ops/cli-http.js";
import type { CommandIo } from "../../src/ops/cli-io.js";
import { pinFirstLook, readDatePins, sealedDates, type CheckDates } from "../../src/ops/cli-sealed-dates.js";
import { canonicalJson, epochSha256, verifyScopeStatement } from "../../src/sealed/chain.js";
import type { SealedDatesView } from "../../src/sealed/meta.js";
import type { RecipientSet, SealedDates } from "../../src/sealed/statements.js";
import { sshKey, sshSign, type SshTestKey } from "../helpers/sealed-keys.js";
import { tempDir } from "../support/db.js";
import { chainKeys, standardSet, strictSet, type ChainKeys } from "../support/sealed-chain.js";
import { run, stdinOf, TOKEN, URL_BASE } from "./support/cli-harness.js";

// `groundnote sealed dates` (architecture.md §16.14 4e-4) against a stubbed API: an ed25519 test signer of the pinned
// strict chain, invented days and blob hashes. Nothing here is real.

const DATES = "groundnote-sealed-dates";
const REF = "groundnote:sealed/acme/s0001@1";
const BLOB = "a".repeat(64);
const AT = "2026-11-12T08:00:00Z";

let keys: ChainKeys;
let stranger: SshTestKey;
beforeAll(async () => {
  keys = await chainKeys();
  stranger = sshKey("ed25519");
});

const setSha = (set: RecipientSet): string => epochSha256(canonicalJson(set));

/** A pin store as `sealed chain pin` leaves it, with the given epochs of each tier in order. */
function pinStore(sets: RecipientSet[]): string {
  const root = tempDir("groundnote-pins-");
  writePins(root, sets);
  return root;
}

function pinDir(root: string): string {
  return join(root, "inst-a", "acme");
}

function writePins(root: string, sets: RecipientSet[]): void {
  mkdirSync(pinDir(root), { recursive: true, mode: 0o700 });
  for (const tier of ["strict", "standard"] as const) {
    const own = sets.filter((set) => set.tier === tier);
    if (own.length > 0) writeFileSync(join(pinDir(root), `${tier}.jsonl`), own.map((set) => `${JSON.stringify({ tier, epoch: set.epoch, sha256: setSha(set), set })}\n`).join(""), { mode: 0o600 });
  }
}

function datesFile(root: string): string {
  return join(pinDir(root), "dates.jsonl");
}

function pinned(root: string): string | null {
  return existsSync(datesFile(root)) ? readFileSync(datesFile(root), "utf8") : null;
}

function statement(change: Partial<SealedDates> = {}): SealedDates {
  return { v: 1, instance: "inst-a", scope: "acme", sid: "s0001", n: 1, blob_sha256: BLOB, strict_epoch: 1, valid_until: "2027-01-31", document_date: null, at: AT, ...change };
}

function signed(change: Partial<SealedDates> = {}, key: SshTestKey = keys.recovery, text?: string): { statement: string; signature: string } {
  const bytes = text ?? canonicalJson(statement(change));
  return { statement: bytes, signature: sshSign(key, DATES, Buffer.from(bytes, "utf8")) };
}

function view(change: Partial<SealedDatesView> = {}): SealedDatesView {
  return {
    contract: "groundnote-sealed/1", ref: REF, origin: "client", valid_until: "2027-01-31", document_date: null,
    blob: { sha256: BLOB, tier: "strict", epoch: 1 }, dates: signed(), ...change,
  };
}

const UNDATED: Partial<SealedDatesView> = { valid_until: null, dates: null };

async function dates(root: string, answer: unknown, options: { status?: number; env?: Record<string, string>; ref?: string } = {}) {
  const argv = ["sealed", "dates", options.ref ?? REF, "--instance", "inst-a", "--pin-dir", root, "--json"];
  const r = await run(argv, { answer, ...(options.status === undefined ? {} : { status: options.status }), env: { GROUNDNOTE_URL: URL_BASE, GROUNDNOTE_API_TOKEN: TOKEN, ...options.env } });
  const lines = r.out.split("\n").filter((line) => line !== "");
  return { ...r, lines, json: lines.length === 1 ? (JSON.parse(lines[0] ?? "") as Record<string, unknown>) : null };
}

const outcome = (r: { code: number; json: Record<string, unknown> | null }): unknown[] => [r.code, r.json?.alarm ?? r.json?.stopped ?? r.json?.unbound ?? r.json?.binding];

describe("groundnote sealed dates (16.14 4e-4)", () => {
  it("checks a bound version against the pin, shows the days from the signed bytes and pins them at the first look", async () => {
    const root = pinStore([strictSet(keys, 1)]);
    const first = await dates(root, view());
    expect([first.code, first.lines.length]).toEqual([0, 1]);
    expect(first.json).toEqual({
      ref: REF, binding: "signer", valid_until: "2027-01-31", document_date: null, origin: "client",
      signer: { fingerprint: expect.stringMatching(/^SHA256:/) as unknown, strict_epoch: 1, at: AT, in_newest_pin: true }, pinned: "new", alarm: null, unbound: null, stopped: null,
    });
    expect(first.calls.map((call) => `${call.method} ${call.url.pathname}${call.url.search}`)).toEqual([`GET /v1/sealed/dates?ref=${encodeURIComponent(REF)}`]);
    const sha = createHash("sha256").update(view().dates?.statement ?? "").digest("hex");
    expect(pinned(root)).toBe(`${JSON.stringify({ v: 1, sid: "s0001", n: 1, statement_sha256: sha, valid_until: "2027-01-31", document_date: null })}\n`);
    const second = await dates(root, view());
    expect([second.code, second.json?.pinned]).toEqual([0, "same"]);
    expect(first.err).toContain("bound by signer");
  });

  it("raises the alarm with exit 3 and pins nothing for each changed field, another instance, a foreign signer, an epoch below the blob's and a non-canonical statement", async () => {
    const cases: [string, Partial<SealedDatesView>, unknown][] = [
      ["valid_until", { valid_until: "2027-02-01" }, { code: "sealed-dates-mismatch", reason: "fields" }],
      ["document_date", { document_date: "2026-10-01" }, { code: "sealed-dates-mismatch", reason: "fields" }],
      ["blob", { blob: { sha256: "b".repeat(64), tier: "strict", epoch: 1 } }, { code: "sealed-dates-mismatch", reason: "fields" }],
      ["sid", { dates: signed({ sid: "s0002" }) }, { code: "sealed-dates-mismatch", reason: "fields" }],
      ["scope", { dates: signed({ scope: "beta" }) }, { code: "sealed-dates-mismatch", reason: "fields" }],
      ["n", { dates: signed({ n: 2 }) }, { code: "sealed-dates-mismatch", reason: "fields" }],
      ["instance", { dates: signed({ instance: "inst-b" }) }, { code: "sealed-instance-mismatch", reason: null }],
      ["foreign signer", { dates: signed({}, stranger) }, { code: "sealed-dates-mismatch", reason: "signature" }],
      ["signature over other bytes", { dates: { statement: signed().statement, signature: signed({ at: "2026-11-12T08:00:01Z" }).signature } }, { code: "sealed-dates-mismatch", reason: "signature" }],
      ["not canonical", { dates: signed({}, keys.recovery, JSON.stringify(statement(), null, 1)) }, { code: "sealed-dates-mismatch", reason: "statement" }],
      ["below the blob", { blob: { sha256: BLOB, tier: "strict", epoch: 2 } }, { code: "sealed-dates-mismatch", reason: "epoch" }],
    ];
    for (const [name, change, alarm] of cases) {
      const root = pinStore([strictSet(keys, 1), strictSet(keys, 2)]);
      const r = await dates(root, view(change));
      expect(outcome(r), name).toEqual([3, alarm]);
      expect(pinned(root), name).toBeNull();
      expect(r.err, name).toContain("ALARM");
    }
  });

  it("raises the alarm for a strict epoch at or below the pin that a rebase voided, and stops with exit 1 above the pin until it is pinned", async () => {
    const first = strictSet(keys, 1);
    const voided = strictSet(keys, 2);
    const rebase = { ...strictSet(keys, 3), supersedes: { base: 1, base_sha256: setSha(first), voided: [setSha(voided)] } } as RecipientSet;
    const root = pinStore([first, rebase]);
    expect(outcome(await dates(root, view({ dates: signed({ strict_epoch: 2 }) })))).toEqual([3, { code: "sealed-dates-mismatch", reason: "epoch" }]);
    expect(outcome(await dates(root, view({ blob: { sha256: BLOB, tier: "strict", epoch: 2 } })))).toEqual([3, { code: "sealed-dates-mismatch", reason: "epoch" }]);

    const behind = pinStore([strictSet(keys, 1)]);
    const ahead = view({ dates: signed({ strict_epoch: 2 }) });
    expect(outcome(await dates(behind, ahead))).toEqual([1, { code: "sealed-pin-behind" }]);
    const standard = view({ blob: { sha256: BLOB, tier: "standard", epoch: 1 } });
    expect(outcome(await dates(behind, standard))).toEqual([1, { code: "sealed-pin-behind" }]);
    expect(pinned(behind)).toBeNull();
    writePins(behind, [strictSet(keys, 1), strictSet(keys, 2), standardSet(keys, 1, 1)]);
    expect(outcome(await dates(behind, ahead))).toEqual([0, "signer"]);
  });

  it("checks a standard blob against the strict epoch its pinned standard epoch names", async () => {
    const root = pinStore([strictSet(keys, 1), strictSet(keys, 2), standardSet(keys, 1, 2)]);
    const blob = { sha256: BLOB, tier: "standard" as const, epoch: 1 };
    expect(outcome(await dates(root, view({ blob })))).toEqual([3, { code: "sealed-dates-mismatch", reason: "epoch" }]);
    expect(outcome(await dates(root, view({ blob, dates: signed({ strict_epoch: 2 }) })))).toEqual([0, "signer"]);
  });

  it("answers exit 4 for a day without a statement with the origin as reason, and 0 with the text of S1 for an undated version, both pinned", async () => {
    for (const [origin, reason] of [["client", "client"], ["person", "host"], ["intake", "host"]] as const) {
      const root = pinStore([strictSet(keys, 1)]);
      const r = await dates(root, view({ origin, dates: null }));
      expect([r.code, r.json?.unbound, r.json?.binding, r.json?.pinned], origin).toEqual([4, { reason }, "host", "new"]);
      expect(r.err, origin).toContain(`sealed-dates-unbound (${reason})`);
      expect(r.err, origin).toContain("stated by the host");
      expect(JSON.parse(pinned(root) ?? "{}"), origin).toMatchObject({ statement_sha256: null, valid_until: "2027-01-31" });
    }
    const root = pinStore([strictSet(keys, 1)]);
    const r = await dates(root, view(UNDATED));
    expect([r.code, r.json?.binding, r.json?.pinned]).toEqual([0, "none", "new"]);
    expect(r.err).toContain("no day, as stated by the host (an absent day is never signed)");
    expect(JSON.parse(pinned(root) ?? "{}")).toEqual({ v: 1, sid: "s0001", n: 1, statement_sha256: null, valid_until: null, document_date: null });
  });

  it("raises the alarm reason pin and keeps the pin for every change after a first look, a 404 of the pinned version included", async () => {
    const bound = view();
    const unbound = view({ dates: null });
    const cases: [string, SealedDatesView, { answer: unknown; status?: number }][] = [
      ["statement removed", bound, { answer: view({ dates: null }) }],
      ["statement and day removed", bound, { answer: view(UNDATED) }],
      ["another validly signed statement", bound, { answer: view({ dates: signed({ at: "2026-11-12T09:00:00Z" }) }) }],
      ["a changed day", bound, { answer: view({ valid_until: "2027-03-01", dates: signed({ valid_until: "2027-03-01" }) }) }],
      ["a statement added to an unbound version", unbound, { answer: bound }],
      ["a day added to an undated version", view(UNDATED), { answer: unbound }],
      ["a statement added to an undated version", view(UNDATED), { answer: bound }],
      ["404 of the pinned version", bound, { answer: { error: "version-unknown" }, status: 404 }],
      ["404 of the pinned entry", bound, { answer: { error: "sealed-unknown" }, status: 404 }],
    ];
    for (const [name, first, later] of cases) {
      const root = pinStore([strictSet(keys, 1)]);
      expect((await dates(root, first)).code, name).not.toBe(3);
      const before = pinned(root);
      const r = await dates(root, later.answer, later.status === undefined ? {} : { status: later.status });
      expect(outcome(r), name).toEqual([3, { code: "sealed-dates-mismatch", reason: "pin" }]);
      expect(pinned(root), name).toBe(before);
    }
    const fresh = pinStore([strictSet(keys, 1)]);
    expect(outcome(await dates(fresh, { error: "version-unknown" }, { status: 404 }))).toEqual([1, { code: "version-unknown" }]);
  });

  it("raises the alarm reason ref for another ref answered", async () => {
    const root = pinStore([strictSet(keys, 1)]);
    const r = await dates(root, view({ ref: "groundnote:sealed/acme/s0002@1" }));
    expect(outcome(r)).toEqual([3, { code: "sealed-dates-mismatch", reason: "ref" }]);
    expect(pinned(root)).toBeNull();
  });

  it("marks a signer the newest pinned strict epoch no longer names and stays on exit 0", async () => {
    const second = { ...strictSet(keys, 2), signers: [{ key: keys.online.publicKey, role: "online" as const }, { key: stranger.publicKey, role: "recovery" as const }] };
    const root = pinStore([strictSet(keys, 1), second]);
    const r = await dates(root, view());
    expect([r.code, (r.json?.signer as { in_newest_pin?: boolean } | null)?.in_newest_pin]).toEqual([0, false]);
    expect(r.err).toContain("not a signer of the newest pinned strict epoch 2");
  });

  it("stops with exit 1 for dates.jsonl open to others, unparsable or pinning one version twice, and calls the host only after the pin store opened", async () => {
    const line = `${JSON.stringify({ v: 1, sid: "s0001", n: 1, statement_sha256: null, valid_until: null, document_date: null })}\n`;
    const cases: [string, string, number, string][] = [
      ["open", line, 0o644, "sealed-pin-store-permissions"],
      ["not JSON", "kein JSON\n", 0o600, "sealed-pin-store-corrupt"],
      ["no pin", `${JSON.stringify({ v: 1, sid: "s0001" })}\n`, 0o600, "sealed-pin-store-corrupt"],
      ["twice", `${line}${line}`, 0o600, "sealed-pin-store-corrupt"],
    ];
    for (const [name, text, mode, code] of cases) {
      const root = pinStore([strictSet(keys, 1)]);
      writeFileSync(datesFile(root), text, { mode });
      chmodSync(datesFile(root), mode);
      const r = await dates(root, view(UNDATED));
      expect(outcome(r), name).toEqual([1, { code }]);
    }
    const empty = await dates(pinStore([]), view());
    expect([outcome(empty), empty.calls.length]).toEqual([[1, { code: "sealed-pin-behind" }], 0]);
    const open = join(tempDir("groundnote-keygen-"), "ssh-keygen");
    writeFileSync(open, "#!/bin/sh\nexit 0\n");
    chmodSync(open, 0o777);
    const untrusted = await run(["sealed", "dates", REF, "--instance", "inst-a", "--pin-dir", pinStore([strictSet(keys, 1)]), "--ssh-keygen", open, "--json"], { answer: view() });
    expect([untrusted.code, untrusted.calls.length, untrusted.err.split(":")[0]]).toEqual([1, 0, "sealed-ssh-keygen-untrusted"]);
  });

  it("decides by a line a second run wrote between the look and the lock (S3)", async () => {
    for (const other of [null, "2027-12-31"]) {
      const root = pinStore([strictSet(keys, 1)]);
      const answer = view();
      const sha = createHash("sha256").update(answer.dates?.statement ?? "").digest("hex");
      const race: CheckDates = async (ctx, strict, signedBytes) => {
        const checked = await verifyScopeStatement(ctx, strict, DATES, signedBytes);
        expect(pinFirstLook(pinDir(root), { v: 1, sid: "s0001", n: 1, statement_sha256: sha, valid_until: other ?? "2027-01-31", document_date: null })).toBe("new");
        return checked;
      };
      const out: string[] = [];
      const io: CommandIo = {
        env: { GROUNDNOTE_URL: URL_BASE, GROUNDNOTE_API_TOKEN: TOKEN },
        stdout: (text) => out.push(text),
        stderr: () => undefined,
        fetch: () => Promise.resolve(Response.json(answer)),
        runner: spawnRunner,
        cwd: tempDir("groundnote-cli-cwd-"),
        home: tempDir("groundnote-cli-home-"),
        stdin: stdinOf(""),
      };
      const code = await sealedDates([REF, "--instance", "inst-a", "--pin-dir", root, "--json"], io, race);
      const report = JSON.parse(out.join("")) as Record<string, unknown>;
      expect([code, report.pinned, report.alarm], String(other)).toEqual(other === null ? [0, "same", null] : [3, null, { code: "sealed-dates-mismatch", reason: "pin" }]);
      expect(readDatePins(pinDir(root)), String(other)).toHaveLength(1);
    }
  });

  it("warns in an SSH session and still checks", async () => {
    const r = await dates(pinStore([strictSet(keys, 1)]), view(), { env: { SSH_CONNECTION: "192.0.2.1 50000 192.0.2.2 22" } });
    expect(r.code).toBe(0);
    expect(r.err).toContain("warning: this runs in an SSH session; a pin store on the host checks nothing against the host");
  });

  it("refuses a ref without @n or out of form and a missing --instance as usage errors, and --help names the five exit codes", async () => {
    const root = pinStore([strictSet(keys, 1)]);
    for (const ref of ["groundnote:sealed/acme/s0001", "acme/s0001@1"]) {
      const r = await dates(root, view(), { ref });
      expect([r.code, r.calls.length], ref).toEqual([2, 0]);
    }
    const noInstance = await run(["sealed", "dates", REF, "--pin-dir", root], { answer: view() });
    expect(noInstance.code).toBe(2);
    const help = await run(["sealed", "dates", "--help"]);
    expect(help.code).toBe(0);
    for (const text of ["Exit codes: 0 bound", "1 a failed call", "2 usage", "3 the alarm sealed-dates-mismatch", "4 sealed-dates-unbound"]) expect(help.err).toContain(text);
    const huge = await dates(root, view(), { ref: "groundnote:sealed/acme/s0001@99999999999999999999" });
    expect([huge.code, huge.calls.length]).toEqual([2, 0]);
  });

  it("ends a pin store or file system error read anywhere with exit 1 and its one line (review R1, S4)", async () => {
    const open = pinStore([strictSet(keys, 1), standardSet(keys, 1, 1)]);
    chmodSync(join(pinDir(open), "standard.jsonl"), 0o644);
    const standard = await dates(open, view({ blob: { sha256: BLOB, tier: "standard", epoch: 1 } }));
    expect([outcome(standard), standard.lines.length, standard.err]).toEqual([[1, { code: "sealed-pin-store-permissions" }], 1, expect.stringMatching(/^sealed-pin-store-permissions: .*open to group or others/) as unknown]);
    expect(standard.err).not.toContain("    at ");

    const unreadable = pinStore([strictSet(keys, 1)]);
    writeFileSync(datesFile(unreadable), "", { mode: 0o200 });
    chmodSync(datesFile(unreadable), 0o200);
    const io = await dates(unreadable, view());
    expect([outcome(io), io.lines.length, io.err.trim()]).toEqual([[1, { code: "internal" }], 1, "internal: unexpected error (EACCES)"]);
  });

  it("prints a host's error made visible and takes a code out of form as unexpected-response (S1)", async () => {
    const root = pinStore([strictSet(keys, 1)]);
    const steering = await dates(root, { error: "erfunden-kaputt", message: "a\u001b[2Jb\r\nc‮" }, { status: 500 });
    expect([outcome(steering), steering.err]).toEqual([[1, { code: "erfunden-kaputt" }], "erfunden-kaputt: a[U+001B][2Jb[U+000D][U+000A]c[U+202E]\n"]);
    const code = await dates(root, { error: "x\u001b[31m", message: "erfunden" }, { status: 409 });
    expect([outcome(code), code.err]).toEqual([[1, { code: "unexpected-response" }], "unexpected-response: HTTP 409 with an error code out of form\n"]);
    const other = await run(["status"], { status: 409, answer: { error: "erfunden-kaputt", message: "\u001b]0;titel\u0007" } });
    expect([other.code, other.err.split("\n")[0]]).toEqual([1, "erfunden-kaputt: [U+001B]]0;titel[U+0007]"]);
    // Every control character but the line break that ends each line, and the bidi mark of the host's message.
    const raw = (text: string): boolean => Array.from(text).some((ch) => (/\p{Cc}/u.test(ch) && ch !== "\n") || ch === "‮");
    for (const r of [steering, code, other]) expect(raw(r.err)).toBe(false);
  });

  it("S1 at each place: failure() itself, report() for a CLI message with a path, and the stop of sealed dates", async () => {
    const taken = failure(409, { error: "erfunden-kaputt", message: "\u001b[2J" });
    expect([taken.code, taken.message]).toEqual(["erfunden-kaputt", "[U+001B][2J"]);
    expect(failure(409, { error: "Erfunden", message: "m" }).code).toBe("unexpected-response");

    const dir = tempDir("groundnote-submit-");
    const file = join(dir, "kaputt\u001b[2J.json");
    writeFileSync(file, Buffer.from([0xff, 0xfe]));
    const submit = await run(["sealed", "chain", "submit", "acme", file]);
    expect([submit.code, submit.err.split("\n")[0]]).toEqual([1, `sealed-statement-not-canonical: ${dir}/kaputt[U+001B][2J.json is not UTF-8`]);

    const root = join(tempDir("groundnote-pins-"), "pins\u001b[2J");
    mkdirSync(join(root, "inst-a", "acme"), { recursive: true, mode: 0o755 });
    chmodSync(join(root, "inst-a", "acme"), 0o755);
    const stop = await dates(root, view());
    expect([outcome(stop), stop.err]).toEqual([[1, { code: "sealed-pin-store-permissions" }], expect.stringContaining("pins[U+001B][2J") as unknown]);
    for (const r of [submit, stop]) expect(r.err).not.toContain("\u001b");
  });

  it("names no binding after an alarm or a stop and keeps the days as the host stated them (S3)", async () => {
    const alarm = await dates(pinStore([strictSet(keys, 1)]), view({ dates: signed({}, stranger) }));
    expect([alarm.code, alarm.json?.binding, alarm.json?.valid_until]).toEqual([3, null, "2027-01-31"]);
    const stop = await dates(pinStore([strictSet(keys, 1)]), view({ dates: signed({ strict_epoch: 2 }) }));
    expect([stop.code, stop.json?.binding, stop.json?.valid_until]).toEqual([1, null, "2027-01-31"]);
  });
});
