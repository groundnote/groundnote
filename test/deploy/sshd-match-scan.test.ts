import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { DEBIAN_SSHD_CONFIG } from "../support/debian-sshd-config.js";
import { requireReporterTools } from "../support/reporter-tools.js";

/*
 * S2 of the security review of the Match blocks (decided by the orchestrator, 2026-11-16): the reporter's own reading of
 * the sshd configuration (SSHD_PL) against the real `sshd -T -f <file> -C …`. Rule: when sshd gives any of the seven
 * sshd values of the report, or one of the five keywords of how a key or host is accepted, otherwise for some connection
 * than for `user=` alone, the reader stops (exit 9). The corpus
 * holds the four ways of S1, their controls, harmless Address blocks, Match User, Group and All, Includes (relative,
 * with `..`, into a subdirectory), the end of a Match block at the end of an included file (R1) and Debian 12's own
 * sshd_config (R5). sshd's test mode runs without root; where no sshd is found or it refuses the test mode, the test is
 * skipped with its reason, and with GROUNDNOTE_REQUIRE_REPORTER=1 (CI) the skip fails the run (R6). Every value is
 * invented.
 */

const SCRIPT = join(import.meta.dirname, "../../deploy/integrity-reporter/groundnote-integrity-report");
const SSHD_PL = /^readonly SSHD_PL='([^']*)'$/m.exec(readFileSync(SCRIPT, "utf8"))?.[1] ?? "";
const VALUES = ["authorizedkeysfile", "authorizedkeyscommand", "authorizedkeyscommanduser", "trustedusercakeys", "authorizedprincipalsfile", "authorizedprincipalscommand", "authorizedprincipalscommanduser"];
// sshd prints gssapiauthentication only when built with GSSAPI, so the check for every keyword takes the seven alone.
const WATCHED = [...VALUES, "hostbasedauthentication", "ignorerhosts", "ignoreuserknownhosts", "gssapiauthentication", "pubkeyauthentication"];
const VARIANTS = ["addr=203.0.113.5,host=a.invented.example,laddr=192.0.2.1,lport=2222", "addr=198.51.100.7,host=b.invented.invalid,laddr=192.0.2.2,lport=22"];
const USER = userInfo().username;
const GROUP = spawnSync("id", ["-gn"], { encoding: "utf8" }).stdout.trim();
const SSHD = ["/usr/sbin/sshd", "/usr/bin/sshd", "/sbin/sshd"].find((path) => existsSync(path)) ?? null;
const DIR = mkdtempSync(join(tmpdir(), "sshd-scan-"));
const HOST_KEY = join(DIR, "host-key");

/** The twelve watched values as sshd prints them (its keywords in any case), or null when sshd refuses the file. */
function sshdValues(file: string, spec: string): Record<string, string> | null {
  if (SSHD === null) return null;
  const result = spawnSync(SSHD, ["-T", "-f", file, "-C", spec], { encoding: "utf8", timeout: 10_000 });
  if (result.status !== 0) return null;
  const values: Record<string, string> = {};
  for (const line of result.stdout.split("\n")) {
    const space = line.indexOf(" ");
    const key = line.slice(0, space).toLowerCase();
    if (WATCHED.includes(key)) values[key] = line.slice(space + 1);
  }
  return values;
}

function skipReason(): string | null {
  if (SSHD_PL === "") return "needs SSHD_PL in the reporter";
  if (SSHD === null) return "needs sshd (openssh-server)";
  const keygen = spawnSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", HOST_KEY], { encoding: "utf8" });
  if (keygen.status !== 0) return `needs ssh-keygen, which failed: ${keygen.stderr.trim()}`;
  const probe = join(DIR, "probe.conf");
  writeFileSync(probe, `HostKey ${HOST_KEY}\n`);
  const result = spawnSync(SSHD, ["-T", "-f", probe, "-C", `user=${USER}`], { encoding: "utf8", timeout: 10_000 });
  return result.status === 0 ? null : `needs sshd's test mode, which it refuses here: ${result.stderr.trim()}`;
}

const SKIP = requireReporterTools(process.env, skipReason());

afterAll(() => {
  rmSync(DIR, { recursive: true, force: true });
});

/** The reader's verdict on one file, as the reporter runs it: 9 stops the run. */
function scan(file: string): number | null {
  return spawnSync("perl", ["-e", SSHD_PL, "--", file], { input: readFileSync(file), encoding: "utf8" }).status;
}

type Differs = boolean | "either" | "refused";
interface Case {
  /** The main file; `HostKey` goes before it. */
  main: string;
  /** Further files by name, written beside it; `%DIR%` in any text is the directory. */
  more?: Record<string, string>;
  scanner: 0 | 9;
  /**
   * Whether sshd gives another value for some connection; `either` where the host's own files or sshd's version decide;
   * `refused` where sshd refuses `user=` alone (a Match LocalPort wants `lport`), so the reporter's own `sshd -T` stops it.
   */
  sshd: Differs;
  /** Further files whose own reading must pass. */
  passes?: string[];
}

// sshd refuses a keys command without its user.
const KEYS_COMMAND = "AuthorizedKeysCommand /usr/local/bin/invented-keys %u\n  AuthorizedKeysCommandUser nobody\n";
// Single quotes group words only in a newer sshd (10.5 does, Debian 12's 9.2 does not), so those two cases are `either`.
const CORPUS: Record<string, Case> = {
  "S1 1, a single quote and # in a Match line": { main: `Match User '*, #' Address 203.0.113.5\n  ${KEYS_COMMAND}`, scanner: 9, sshd: "either" },
  "S1 2, a line that begins with =": { main: `=Match Address 203.0.113.5\n  ${KEYS_COMMAND}`, scanner: 9, sshd: true },
  "S1 3, a NUL byte in a Match line": { main: `Match \0User *\nAddress 203.0.113.5\n  ${KEYS_COMMAND}`, scanner: 9, sshd: "either" },
  "S1 4, a quote and # in an Include line": { main: "Include /etc/ssh/sshd_config.d/a' #' %DIR%/evil.conf\n", more: { "evil.conf": KEYS_COMMAND }, scanner: 9, sshd: false },
  "control: Match User * Address": { main: `Match User * Address 203.0.113.5\n  ${KEYS_COMMAND}`, scanner: 9, sshd: true },
  "control: an Include outside sshd_config.d": { main: "Include %DIR%/evil.conf\n", more: { "evil.conf": KEYS_COMMAND }, scanner: 9, sshd: false },
  "control: Match User '*' Address": { main: `Match User '*' Address 203.0.113.5\n  ${KEYS_COMMAND}`, scanner: 9, sshd: "either" },
  "a harmless Address block": { main: "Match Address 203.0.113.5\n  PasswordAuthentication yes\n", scanner: 0, sshd: false },
  "Match User": { main: `Match User ${USER}\n  ${KEYS_COMMAND}`, scanner: 0, sshd: false },
  "Match Group with the principals command and its user": { main: `Match Group ${GROUP}\n  AuthorizedPrincipalsCommand /usr/local/bin/invented-principals %u\n  AuthorizedPrincipalsCommandUser nobody\n`, scanner: 0, sshd: false },
  "Match All after an Address block": { main: "Match Address 203.0.113.5\n  PasswordAuthentication yes\nMatch All\n  AuthorizedKeysCommandUser nobody\n", scanner: 0, sshd: false },
  "Match User with Address": { main: `Match User ${USER} Address 203.0.113.5\n  TrustedUserCAKeys /etc/ssh/invented-ca.pub\n`, scanner: 9, sshd: true },
  "Match Host": { main: "Match Host *.invented.example\n  AuthorizedKeysFile /etc/ssh/keys/%u\n", scanner: 9, sshd: true },
  "Match LocalPort": { main: "Match LocalPort 2222\n  AuthorizedPrincipalsFile /etc/ssh/principals/%u\n", scanner: 9, sshd: "refused" },
  "a harmless LocalPort block": { main: "Match LocalPort 2222\n  PasswordAuthentication yes\n", scanner: 0, sshd: "refused" },
  "Match LocalAddress with the keys command's user": { main: "Match LocalAddress 192.0.2.1\n  AuthorizedKeysCommandUser nobody\n", scanner: 9, sshd: true },
  "Match Address with the principals command's user": { main: "Match Address 198.51.100.7\n  AuthorizedPrincipalsCommandUser nobody\n", scanner: 9, sshd: true },
  "a # comment behind Match": { main: `Match User ${USER} # invented\n  ${KEYS_COMMAND}`, scanner: 9, sshd: false },
  "an Include relative to /etc/ssh": { main: "Include sshd_config.d/*.conf\n", scanner: 0, sshd: "either" },
  "an Include with ..": { main: "Include sshd_config.d/../invented-none.conf\n", scanner: 9, sshd: false },
  // RHEL 9 (decided by the coordinator, 2026-11-17): the one Include outside sshd_config.d the reader takes; the reporter
  // reads that file itself through the walk, under the crypto keywords alone.
  "RHEL 9's Include of the crypto policy": { main: "Include /etc/crypto-policies/back-ends/opensshserver.config\n", scanner: 0, sshd: "either" },
  "an Include into a subdirectory": { main: "Include /etc/ssh/sshd_config.d/invented-sub/*.conf\n", scanner: 9, sshd: false },
  "the end of an included file ends its Match block (R1)": {
    main: `Include %DIR%/end.conf\n${KEYS_COMMAND}`,
    more: { "end.conf": "Match Address 203.0.113.5\n  PasswordAuthentication yes\n" },
    scanner: 9,
    sshd: false,
    passes: ["end.conf"],
  },
  "a CR byte": { main: "PasswordAuthentication no\r\n", scanner: 9, sshd: "either" },
  // R5: its one Include reads the host's own sshd_config.d, so what sshd gives is the host's.
  "Debian 12's default sshd_config (R5)": { main: DEBIAN_SSHD_CONFIG, scanner: 0, sshd: "either" },
  "PubkeyAuthentication under Match Address": { main: "Match Address 203.0.113.5\n  PubkeyAuthentication no\n", scanner: 9, sshd: true },
  "HostbasedAuthentication under Match Host": { main: "Match Host *.invented.example\n  HostbasedAuthentication yes\n", scanner: 9, sshd: true },
  "IgnoreRhosts under Match LocalAddress": { main: "Match LocalAddress 192.0.2.1\n  IgnoreRhosts no\n", scanner: 9, sshd: true },
  // sshd refuses this keyword in any Match block; in the reporter the reader stops first (check_sshd_match runs before
  // any sshd -T), with exit 9.
  "IgnoreUserKnownHosts under Match Address": { main: "Match Address 198.51.100.7\n  IgnoreUserKnownHosts yes\n", scanner: 9, sshd: "refused" },
  // Without GSSAPI in the build sshd ignores the keyword, so the value can stay the same.
  "GSSAPIAuthentication under Match Address": { main: "Match Address 203.0.113.5\n  GSSAPIAuthentication yes\n", scanner: 9, sshd: "either" },
};

describe.skipIf(SKIP !== null)(`SSHD_PL against sshd -T${SKIP === null ? "" : ` (skipped: ${SKIP})`}`, () => {
  it.each(Object.entries(CORPUS))("%s", (name, entry) => {
    const dir = mkdtempSync(join(DIR, "case-"));
    const main = join(dir, "main.conf");
    const text = (body: string): string => body.replaceAll("%DIR%", dir);
    writeFileSync(main, `HostKey ${HOST_KEY}\n${text(entry.main)}`);
    for (const [file, body] of Object.entries(entry.more ?? {})) writeFileSync(join(dir, file), text(body));
    const files = [main, ...Object.keys(entry.more ?? {}).map((file) => join(dir, file))];
    const verdicts = files.map(scan);
    for (const verdict of verdicts) expect([0, 9], name).toContain(verdict);
    const scanner = verdicts.includes(9) ? 9 : 0;
    const base = sshdValues(main, `user=${USER}`);
    // The reporter stops at a keyword sshd -T lacks (exit 9); this sshd prints all seven, in whatever case.
    if (base !== null) expect(Object.keys(base).filter((key) => VALUES.includes(key)).sort(), `${name}: keywords`).toEqual([...VALUES].sort());
    const differs = base === null ? null : VARIANTS.some((variant) => {
      const other = sshdValues(main, `user=${USER},${variant}`);
      return other === null || WATCHED.some((key) => other[key] !== base[key]);
    });
    if (differs === true) expect(scanner, `${name}: sshd gives another value for some connection`).toBe(9);
    expect(scanner, name).toBe(entry.scanner);
    if (entry.sshd !== "either") expect(differs ?? "refused", `${name}: sshd`).toBe(entry.sshd);
    for (const file of entry.passes ?? []) expect(scan(join(dir, file)), file).toBe(0);
    // The run's own tally of what this sshd did, for a review that compares two machines.
    const summary = process.env.GROUNDNOTE_SSHD_SCAN_SUMMARY;
    if (summary !== undefined) appendFileSync(summary, `${name}\tscanner ${String(scanner)}\tsshd ${String(differs ?? "refused")}\n`);
  });
});
