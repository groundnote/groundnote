#!/usr/bin/env node
/**
 * Release checklist §4 "Test data and history": looks for personal data in test data, in the working
 * tree and in every version the history holds, since the history becomes public with the repository.
 * Kinds: mail addresses, phone numbers, IBANs, postal addresses (street and number, postcode and
 * town) and person names (a common first name before a capitalised word). Each finding is classed:
 * `invented` where the value shows it (reserved domain, failing IBAN check digits, a pattern such as
 * Muster or 0123456), `technical` where an address form names no person (an OpenSSH algorithm, a
 * Teams chat id, a service account) and `check` where only a person can tell. Digits inside an IBAN
 * are no phone number, and the user part of a URL is no mail address.
 *
 *   node scripts/scan-test-data.mjs                    eval/ and test/, all refs, Markdown to stdout
 *   node scripts/scan-test-data.mjs --paths a,b        other paths
 *   node scripts/scan-test-data.mjs --json             one JSON object per finding instead
 *
 * The output names kind, class, commit, path and line, never the value, so it may go into a pull
 * request. Exit 0: no finding of class `check`. Exit 1: findings of class `check`. Exit 2: the scan
 * itself could not run.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";

const MAX_BLOB = 4 * 1024 * 1024;

const RESERVED_MAIL = /(?:^|\.)(?:example\.(?:org|com|net)|example|test|invalid|localhost|local|groundnote\.dev|users\.noreply\.github\.com)$/i;
const TECHNICAL_MAIL = /(?:^|\.)(?:openssh\.com|unq\.gbl\.spaces|iam\.gserviceaccount\.com)$/i;
const MAIL = /[A-Za-z0-9._%+-]+@([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,})(?![A-Za-z0-9-])/g;

const PHONE = /(?<![\w.:/#=-])(?:\+\d{1,3}[ \-/]?(?:\(0\))?|00\d{2}[ \-/]|0)\(?\d{2,5}\)?(?:[ \-/]\d{2,8}){1,4}(?![\w.:-])/g;
const DATE_LIKE = /^\d{2}[-/.]\d{2}[-/.]\d{2,4}$/;
const PATTERN_DIGITS = /0123456|1234567|2345678|3456789|9876543|(\d)\1{5,}|555\d{0,1}01\d\d/;

const IBAN = /\b[A-Z]{2}\d{2}(?: ?[A-Z0-9]{4}){2,7}(?: ?[A-Z0-9]{1,4})?\b/g;
const KNOWN_EXAMPLE_IBANS = new Set([
  "DE89370400440532013000",
  "DE02120300000000202051",
  "DE75512108001245126199",
  "DE12500105170648489890",
  "GB82WEST12345698765432",
  "AT611904300234573201",
  "GB29NWBK60161331926819",
  "GB33BUKB20201555555555",
  "FR1420041010050500013M02606",
]);

const STREET =
  /\b[A-ZÄÖÜ][a-zäöüß]+(?:-[A-ZÄÖÜ][a-zäöüß]+)*(?:straße|strasse|str\.|weg|allee|platz|gasse|ring|damm|ufer|chaussee)\s+\d{1,4}[a-z]?\b/g;
const POSTCODE_TOWN = /\b\d{5}\s+[A-ZÄÖÜ][a-zäöüß]{2,}(?:\s(?:am|an der|im|in der|bei)\s[A-ZÄÖÜ][a-zäöüß]+)?\b/g;
const INVENTED_WORD = /muster|beispiel|erfunden|example|fake|fiktiv|test|demo|placeholder|dummy|foo|bar|acme/i;

const FIRST_NAMES = (
  "Anna Anne Andrea Angelika Barbara Birgit Brigitte Carina Christa Christina Christine Claudia Daniela Doris Elena Elisabeth " +
  "Emma Erika Eva Franziska Gabriele Gisela Hanna Hannah Heike Helga Ines Ingrid Jana Jasmin Johanna Julia Jutta Karin " +
  "Katharina Katja Kerstin Klara Laura Lea Lena Lisa Maria Marie Marion Martina Melanie Mia Monika Nadine Nicole Nina Petra " +
  "Renate Sabine Sandra Sara Sarah Silke Simone Sofia Sonja Stefanie Susanne Tanja Ursula Ute Vanessa Yvonne " +
  "Alexander Andreas Bernd Christian Christoph Daniel David Dennis Dieter Dirk Elias Felix Florian Frank Georg Gerhard " +
  "Günter Hans Harald Heinz Helmut Jan Jens Jonas Jörg Jürgen Kai Karl Klaus Lars Leon Lukas Manfred Marcel Marco Mario " +
  "Markus Martin Matthias Max Maximilian Michael Moritz Niklas Noah Oliver Patrick Paul Peter Philipp Ralf Robert Rolf " +
  "Sascha Sebastian Simon Stefan Stephan Sven Thomas Tim Tobias Torsten Uwe Volker Werner Wolfgang " +
  "John Jane James Mary Robert Linda William Elizabeth Richard Susan Joseph Jessica Charles Karen Emily Olivia Sophie"
).split(" ");
const NAME = new RegExp(
  `\\b(?:${[...new Set(FIRST_NAMES)].join("|")})\\s+(?:(?:von|van|de|zu)\\s+)?([A-ZÄÖÜ][a-zäöüß]{2,}(?:-[A-ZÄÖÜ][a-zäöüß]+)?)\\b`,
  "g",
);
const INVENTED_SURNAME =
  /^(?:Muster|Mustermann|Musterfrau|Beispiel|Doe|Example|Test|Tester|Probe|Erfunden|Fiktiv|Demo|Dummy|Placeholder)$/;

function ibanChecks(raw) {
  const s = raw.replace(/ /g, "");
  const moved = s.slice(4) + s.slice(0, 4);
  let rest = 0;
  for (const ch of moved) {
    const v = /[A-Z]/.test(ch) ? String(ch.charCodeAt(0) - 55) : ch;
    for (const d of v) rest = (rest * 10 + Number(d)) % 97;
  }
  return rest === 1;
}

/** Every finding of one line: kind, class and the value, which only feeds the key and never leaves. */
function scanLine(line) {
  const out = [];
  for (const m of line.matchAll(MAIL)) {
    if (/:\/\/[^\s/]*$/.test(line.slice(0, m.index))) continue;
    const cls = RESERVED_MAIL.test(m[1]) ? "invented" : TECHNICAL_MAIL.test(m[1]) ? "technical" : "check";
    out.push({ kind: "mail", value: m[0], cls });
  }
  const ibanSpans = [...line.matchAll(IBAN)].map((m) => [m.index, m.index + m[0].length]);
  for (const m of line.matchAll(PHONE)) {
    if (ibanSpans.some(([from, to]) => m.index < to && m.index + m[0].length > from)) continue;
    const digits = m[0].replace(/\D/g, "");
    if (digits.length < 8 || digits.length > 15 || DATE_LIKE.test(m[0])) continue;
    out.push({ kind: "phone", value: digits, cls: PATTERN_DIGITS.test(digits) ? "invented" : "check" });
  }
  for (const m of line.matchAll(IBAN)) {
    const s = m[0].replace(/ /g, "");
    if (s.length < 15 || s.length > 34 || !/\d{6,}/.test(s.slice(4))) continue;
    const cls = KNOWN_EXAMPLE_IBANS.has(s) || !ibanChecks(s) ? "invented" : "check";
    out.push({ kind: "iban", value: s, cls });
  }
  for (const re of [STREET, POSTCODE_TOWN]) {
    for (const m of line.matchAll(re)) {
      out.push({ kind: "address", value: m[0], cls: INVENTED_WORD.test(m[0]) ? "invented" : "check" });
    }
  }
  for (const m of line.matchAll(NAME)) {
    out.push({ kind: "name", value: m[0], cls: INVENTED_SURNAME.test(m[1]) ? "invented" : "check" });
  }
  return out;
}

function git(args, input) {
  return execFileSync("git", args, { input, maxBuffer: 1 << 30 });
}

/** The commit that first brought each blob under the paths, walking all refs oldest first. */
function firstCommits(paths) {
  const log = git(["log", "--all", "--reverse", "-m", "--no-renames", "--raw", "--no-abbrev", "--format=C %H", "--", ...paths])
    .toString("utf8")
    .split("\n");
  const first = new Map();
  let commit = "";
  for (const line of log) {
    if (line.startsWith("C ")) {
      commit = line.slice(2);
      continue;
    }
    const m = /^:\d+ \d+ [0-9a-f]+ ([0-9a-f]+) [AMT]\t(.+)$/.exec(line);
    if (m && !first.has(m[1])) first.set(m[1], { commit, path: m[2] });
  }
  return first;
}

function readBlobs(shas) {
  const raw = git(["cat-file", "--batch"], shas.join("\n") + "\n");
  const blobs = new Map();
  let at = 0;
  while (at < raw.length) {
    const nl = raw.indexOf(10, at);
    const [sha, type, size] = raw.subarray(at, nl).toString().split(" ");
    const len = Number(size);
    if (type === "blob") blobs.set(sha, raw.subarray(nl + 1, nl + 1 + len));
    at = nl + 1 + len + 1;
  }
  return blobs;
}

function headBlobs(paths) {
  const ls = git(["ls-tree", "-r", "HEAD", "--", ...paths]).toString("utf8").trim().split("\n");
  const map = new Map();
  for (const line of ls) {
    const m = /^\d+ blob ([0-9a-f]+)\t(.+)$/.exec(line);
    if (m) map.set(m[2], m[1]);
  }
  return map;
}

function keyOf(f, path) {
  return createHash("sha256").update(`${f.kind}\0${path}\0${f.value}`).digest("hex").slice(0, 16);
}

function scanBlob(buf) {
  if (buf.length > MAX_BLOB || buf.includes(0)) return [];
  const found = [];
  buf
    .toString("utf8")
    .split("\n")
    .forEach((line, i) => {
      for (const f of scanLine(line)) found.push({ ...f, line: i + 1 });
    });
  return found;
}

function scan(paths) {
  const first = firstCommits(paths);
  const head = headBlobs(paths);
  const shas = [...new Set([...first.keys(), ...head.values()])];
  const blobs = readBlobs(shas);
  const findings = new Map();
  for (const [path, sha] of head) {
    for (const f of scanBlob(blobs.get(sha) ?? Buffer.alloc(0))) {
      const key = keyOf(f, path);
      if (!findings.has(key)) findings.set(key, { kind: f.kind, cls: f.cls, path, line: f.line, commit: "HEAD", inHead: true, key });
    }
  }
  for (const [sha, { commit, path }] of first) {
    for (const f of scanBlob(blobs.get(sha) ?? Buffer.alloc(0))) {
      const key = keyOf(f, path);
      const known = findings.get(key);
      if (known?.inHead) {
        if (known.commit === "HEAD") known.commit = commit.slice(0, 8);
        continue;
      }
      if (!known) findings.set(key, { kind: f.kind, cls: f.cls, path, line: f.line, commit: commit.slice(0, 8), inHead: false, key });
    }
  }
  return { findings: [...findings.values()], blobs: shas.length, commits: new Set([...first.values()].map((v) => v.commit)).size };
}

const KIND_DE = { mail: "Mailadresse", phone: "Telefonnummer", iban: "IBAN", address: "Anschrift", name: "Name" };

function markdown({ findings, blobs, commits }, paths) {
  const rows = [];
  rows.push(`Gescannt: ${paths.join(", ")}, ${blobs} Dateiversionen aus ${commits} Commits (alle Refs) und HEAD.`, "");
  rows.push(
    "| Art | erfunden (HEAD) | erfunden (nur Historie) | technisch | prüfen (HEAD) | prüfen (nur Historie) |",
    "|---|---|---|---|---|---|",
  );
  for (const kind of Object.keys(KIND_DE)) {
    const n = (cls, inHead) => findings.filter((f) => f.kind === kind && f.cls === cls && (inHead === undefined || f.inHead === inHead)).length;
    rows.push(
      `| ${KIND_DE[kind]} | ${n("invented", true)} | ${n("invented", false)} | ${n("technical")} | ${n("check", true)} | ${n("check", false)} |`,
    );
  }
  const check = findings
    .filter((f) => f.cls === "check")
    .sort((a, b) => a.kind.localeCompare(b.kind) || a.path.localeCompare(b.path) || a.line - b.line);
  rows.push("", "Fundstellen der Klasse „prüfen“ (Zeile im Commit der ersten Fassung; bei HEAD die heutige Zeile):", "");
  rows.push("| Art | Commit | Pfad | Zeile | in HEAD |", "|---|---|---|---|---|");
  for (const f of check) {
    rows.push(`| ${KIND_DE[f.kind]} | \`${f.commit}\` | \`${f.path}\` | ${f.line} | ${f.inHead ? "ja" : "nein"} |`);
  }
  return rows.join("\n");
}

function main(argv) {
  const at = argv.indexOf("--paths");
  const paths = at >= 0 ? argv[at + 1].split(",") : ["eval", "test"];
  const result = scan(paths);
  if (argv.includes("--json")) {
    for (const f of result.findings) process.stdout.write(JSON.stringify(f) + "\n");
  } else {
    process.stdout.write(markdown(result, paths) + "\n");
  }
  return result.findings.some((f) => f.cls === "check") ? 1 : 0;
}

try {
  process.exitCode = main(process.argv.slice(2));
} catch (error) {
  process.stderr.write(`scan-test-data: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 2;
}
