import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, sign, X509Certificate, type KeyObject } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { FileExists, FileLockBusy, withLock, writeAtomically } from "../sealed/atomic-file.js";
import { checkOwnerAndMode, DIRECTORY_MODES, ensurePrivateDirectory, errno, FILE_MODES, KeyFileRefused, type KeyDirectory } from "./directory.js";

/**
 * The TLS key of the key-holder channel (docs/architecture.md §16.14 4d-1, D439): an ECDSA P-256 key and a self-signed
 * X.509 certificate, made once by `groundnote keyholder channel init` into `<key dir>/channel/` and only read by the
 * service. Holders pin the host by the SHA-256 of the certificate's SubjectPublicKeyInfo, never by a CA or a name, so
 * the certificate is the minimal DER TLS needs plus the extensions that bind it to a TLS server, built here with
 * `node:crypto` and no dependency.
 */

export const CHANNEL_DIRECTORY = "channel";
export const CHANNEL_KEY_FILE = "tls.key";
export const CHANNEL_CERT_FILE = "tls.crt";
/** Five years: a new certificate is a new key and a new pin on every holder, so it is rare by design. */
export const CHANNEL_CERT_DAYS = 1825;
const DAY_MS = 24 * 60 * 60_000;
const COMMON_NAME = "groundnote-keyholder-channel";
const OID_ECDSA_SHA256 = "1.2.840.10045.4.3.2";
const OID_COMMON_NAME = "2.5.4.3";
const OID_BASIC_CONSTRAINTS = "2.5.29.19";
const OID_KEY_USAGE = "2.5.29.15";
const OID_EXT_KEY_USAGE = "2.5.29.37";
const OID_SERVER_AUTH = "1.3.6.1.5.5.7.3.1";

function derLength(length: number): Buffer {
  if (length < 0x80) return Buffer.from([length]);
  const bytes: number[] = [];
  for (let rest = length; rest > 0; rest = Math.floor(rest / 256)) bytes.unshift(rest % 256);
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

/** One DER element: tag, definite length, content. */
function der(tag: number, ...content: Buffer[]): Buffer {
  const body = Buffer.concat(content);
  return Buffer.concat([Buffer.from([tag]), derLength(body.length), body]);
}

function oid(dotted: string): Buffer {
  const [first = 0, second = 0, ...rest] = dotted.split(".").map(Number);
  const bytes = [40 * first + second];
  for (const arc of rest) {
    const groups: number[] = [];
    for (let value = arc; ; value = Math.floor(value / 128)) {
      groups.unshift((value % 128) | (groups.length === 0 ? 0 : 0x80));
      if (value < 128) break;
    }
    bytes.push(...groups);
  }
  return der(0x06, Buffer.from(bytes));
}

/** UTCTime until 2049, GeneralizedTime from 2050 (RFC 5280 4.1.2.5); whole seconds. */
function derTime(at: Date): Buffer {
  const digits = at.toISOString().replace(/\.\d{3}Z$/, "Z").replace(/[-:T]/g, "");
  return at.getUTCFullYear() < 2050 ? der(0x17, Buffer.from(digits.slice(2), "ascii")) : der(0x18, Buffer.from(digits, "ascii"));
}

/** A positive 16-byte serial: the top bit cleared so the INTEGER needs no sign byte, the low bit set so it is never zero. */
function serial(): Buffer {
  const bytes = randomBytes(16);
  bytes[0] = ((bytes[0] ?? 0) & 0x7f) | 0x01;
  return der(0x02, bytes);
}

function extension(id: string, critical: boolean, value: Buffer): Buffer {
  return der(0x30, oid(id), ...(critical ? [der(0x01, Buffer.from([0xff]))] : []), der(0x04, value));
}

/**
 * The extensions that keep the certificate from being anything but a TLS server's (security review 4d-1, S2):
 * `basicConstraints` critical with `cA` false (DER omits the default, so an empty SEQUENCE), `keyUsage` critical with
 * `digitalSignature` only (bit 0: one byte, seven unused bits), `extKeyUsage` `serverAuth`.
 */
function extensions(): Buffer {
  return der(
    0xa3,
    der(
      0x30,
      extension(OID_BASIC_CONSTRAINTS, true, der(0x30)),
      extension(OID_KEY_USAGE, true, der(0x03, Buffer.from([0x07, 0x80]))),
      extension(OID_EXT_KEY_USAGE, false, der(0x30, oid(OID_SERVER_AUTH))),
    ),
  );
}

/** The self-signed v3 certificate of the private `key` in DER, valid from `now` for `days` days, for a TLS server only. */
export function channelCertificate(key: KeyObject, now: Date, days: number = CHANNEL_CERT_DAYS): Buffer {
  const algorithm = der(0x30, oid(OID_ECDSA_SHA256));
  const name = der(0x30, der(0x31, der(0x30, oid(OID_COMMON_NAME), der(0x0c, Buffer.from(COMMON_NAME, "utf8")))));
  const spki = createPublicKey(key).export({ type: "spki", format: "der" });
  const validity = der(0x30, derTime(now), derTime(new Date(now.getTime() + days * DAY_MS)));
  const tbs = der(0x30, der(0xa0, der(0x02, Buffer.from([2]))), serial(), algorithm, name, validity, name, spki, extensions());
  return der(0x30, tbs, algorithm, der(0x03, Buffer.from([0]), sign("sha256", tbs, key)));
}

/** The pin: SHA-256 of the certificate's SubjectPublicKeyInfo in DER, lower-case hex. */
export function spkiSha256(cert: X509Certificate): string {
  return createHash("sha256").update(cert.publicKey.export({ type: "spki", format: "der" })).digest("hex");
}

export interface ChannelTls {
  keyPem: string;
  certPem: string;
  spki_sha256: string;
  not_after: string;
}

function pem(label: string, body: Buffer): string {
  const lines = body.toString("base64").match(/.{1,64}/g) ?? [];
  return `-----BEGIN ${label}-----\n${lines.join("\n")}\n-----END ${label}-----\n`;
}

/** A new key and its certificate. */
export function generateChannelTls(now: Date, days: number = CHANNEL_CERT_DAYS): ChannelTls {
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const certPem = pem("CERTIFICATE", channelCertificate(privateKey, now, days));
  const cert = new X509Certificate(certPem);
  return { keyPem: privateKey.export({ type: "pkcs8", format: "pem" }).toString(), certPem, spki_sha256: spkiSha256(cert), not_after: cert.validToDate.toISOString() };
}

export class ChannelTlsExists extends Error {}
/** Another `keyholder channel init` holds the lock of the directory, or one crashed (then remove `init.lock`). */
export class ChannelTlsBusy extends Error {}

/**
 * The CLI's half of `keyholder channel init`: writes key and certificate (0600, directories 0700) through the shared
 * atomic writer, under the lock `init.lock` of the directory so that two runs with `--force` never mix their halves.
 * An existing pair stays unless `replace`, since a new key is a new pin on every holder. Returns the directory.
 */
export function writeChannelTls(keys: KeyDirectory, tls: ChannelTls, replace: boolean): string {
  if (keys.root === undefined) throw new Error("GROUNDNOTE_KEY_DIR is not set");
  ensurePrivateDirectory(keys.root);
  const directory = join(keys.root, CHANNEL_DIRECTORY);
  ensurePrivateDirectory(directory);
  try {
    withLock(directory, "init", () => {
      if (!replace) {
        for (const name of [CHANNEL_KEY_FILE, CHANNEL_CERT_FILE]) if (existsSync(join(directory, name))) throw new ChannelTlsExists(`${join(directory, name)} exists`);
      }
      writeAtomically(directory, CHANNEL_KEY_FILE, tls.keyPem, { exclusive: !replace });
      writeAtomically(directory, CHANNEL_CERT_FILE, tls.certPem, { exclusive: !replace });
    });
  } catch (error) {
    if (error instanceof FileExists) throw new ChannelTlsExists(error.message);
    if (error instanceof FileLockBusy) throw new ChannelTlsBusy(`${error.lock} exists: another keyholder channel init runs, or one crashed (then remove the file)`);
    throw error;
  }
  return directory;
}

export type ChannelTlsCode = "sealed-channel-tls-missing" | "sealed-channel-tls-unreadable" | "sealed-channel-tls-expired";
export type LoadedChannelTls = { ok: true; tls: ChannelTls } | { ok: false; code: ChannelTlsCode; detail: string };

/** Whether `path` exists; a path that cannot be looked at (`EACCES` on a parent) throws, so it never reads as missing. */
function present(path: string): boolean {
  return statSync(path, { throwIfNoEntry: false }) !== undefined;
}

/** Reads the pair, or null when a file or directory of it does not exist; a path it may not read throws. */
function readPair(root: string, directory: string, keyPath: string, certPath: string): { keyPem: string; certPem: string } | null {
  if (!present(root)) return null;
  checkOwnerAndMode(root, DIRECTORY_MODES, "directory");
  if (!present(directory)) return null;
  checkOwnerAndMode(directory, DIRECTORY_MODES, "directory");
  if (!present(keyPath) || !present(certPath)) return null;
  checkOwnerAndMode(keyPath, FILE_MODES, "file");
  checkOwnerAndMode(certPath, FILE_MODES, "file");
  return { keyPem: readFileSync(keyPath, "utf8"), certPem: readFileSync(certPath, "utf8") };
}

/**
 * The service's half: reads key and certificate with the rights of every key file, and checks they form a valid pair.
 * Only a file or directory that does not exist is `missing`; one that cannot be read, also behind a directory without
 * rights, is `unreadable`, so the fix doctor names is never a new key where rights are wrong.
 */
export function readChannelTls(keys: KeyDirectory, now: Date): LoadedChannelTls {
  if (keys.root === undefined) return { ok: false, code: "sealed-channel-tls-missing", detail: "GROUNDNOTE_KEY_DIR is not set" };
  const directory = join(keys.root, CHANNEL_DIRECTORY);
  const keyPath = join(directory, CHANNEL_KEY_FILE);
  const certPath = join(directory, CHANNEL_CERT_FILE);
  let tls: ChannelTls;
  let cert: X509Certificate;
  try {
    const pair = readPair(keys.root, directory, keyPath, certPath);
    if (pair === null) return { ok: false, code: "sealed-channel-tls-missing", detail: `${directory} holds no ${CHANNEL_KEY_FILE} and ${CHANNEL_CERT_FILE}` };
    cert = new X509Certificate(pair.certPem);
    if (!cert.checkPrivateKey(createPrivateKey(pair.keyPem)) || !cert.verify(cert.publicKey)) throw new KeyFileRefused(`${certPath} is not the self-signed certificate of ${keyPath}`);
    tls = { keyPem: pair.keyPem, certPem: pair.certPem, spki_sha256: spkiSha256(cert), not_after: cert.validToDate.toISOString() };
  } catch (error) {
    if (error instanceof KeyFileRefused || errno(error) !== undefined) return { ok: false, code: "sealed-channel-tls-unreadable", detail: error instanceof Error ? error.message : String(error) };
    throw error;
  }
  if (now < cert.validFromDate || now > cert.validToDate) return { ok: false, code: "sealed-channel-tls-expired", detail: `${certPath} is valid from ${cert.validFromDate.toISOString()} to ${tls.not_after}` };
  return { ok: true, tls };
}
