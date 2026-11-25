import { spawnSync } from "node:child_process";
import { createHash, createPrivateKey, generateKeyPairSync, X509Certificate } from "node:crypto";
import { chmodSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { channelCertificate, ChannelTlsBusy, ChannelTlsExists, generateChannelTls, readChannelTls, spkiSha256, writeChannelTls } from "../../src/keys/channel-tls.js";
import { KeyDirectory } from "../../src/keys/directory.js";

// The channel's TLS key (16.14 4d-1, D439): every key is made here in a tmpdir; nothing is real.
const NOW = new Date("2026-11-12T10:00:00.000Z");
const DAY_MS = 24 * 60 * 60_000;

function keyDir(): KeyDirectory {
  return new KeyDirectory(join(mkdtempSync(join(tmpdir(), "channel-tls-")), "keys"));
}

describe("the channel certificate in minimal DER", () => {
  it("parses as X.509 v3, is self-signed by its own key and names the key it was made for", () => {
    const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
    const cert = new X509Certificate(channelCertificate(privateKey, NOW, 30));
    expect(cert.verify(cert.publicKey)).toBe(true);
    expect(cert.checkPrivateKey(privateKey)).toBe(true);
    expect(cert.publicKey.export({ type: "spki", format: "der" })).toEqual(publicKey.export({ type: "spki", format: "der" }));
    expect(cert.subject).toBe("CN=groundnote-keyholder-channel");
    expect(cert.issuer).toBe(cert.subject);
    expect(cert.validFromDate.toISOString()).toBe(NOW.toISOString());
    expect(cert.validToDate.toISOString()).toBe(new Date(NOW.getTime() + 30 * DAY_MS).toISOString());
    expect(cert.ca).toBe(false);
    expect(cert.keyUsage).toEqual(["1.3.6.1.5.5.7.3.1"]);
  });

  it("is refused by another key and after one flipped byte of the signature", () => {
    const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
    const other = generateKeyPairSync("ec", { namedCurve: "P-256" });
    const der = channelCertificate(privateKey, NOW, 30);
    const cert = new X509Certificate(der);
    expect(cert.verify(other.publicKey)).toBe(false);
    const broken = Buffer.from(der);
    const last = broken.length - 1;
    broken[last] = (broken[last] ?? 0) ^ 0x01;
    expect(new X509Certificate(broken).verify(cert.publicKey)).toBe(false);
  });

  it("dates from 2050 on as GeneralizedTime", () => {
    const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
    const cert = new X509Certificate(channelCertificate(privateKey, new Date("2049-12-31T00:00:00.000Z"), 2));
    expect(cert.validToDate.toISOString()).toBe("2050-01-02T00:00:00.000Z");
  });

  it("openssl reads it as a v3 ECDSA certificate (test only; openssl is never used at run time)", () => {
    const tls = generateChannelTls(NOW);
    const file = join(mkdtempSync(join(tmpdir(), "channel-tls-openssl-")), "tls.crt");
    writeFileSync(file, tls.certPem);
    const result = spawnSync("openssl", ["x509", "-in", file, "-text", "-noout"], { encoding: "utf8" });
    expect(result.error, "openssl must be installed for this test; it is not skipped").toBeUndefined();
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("Version: 3 (0x2)");
    expect(result.stdout).toContain("Signature Algorithm: ecdsa-with-SHA256");
    // LibreSSL (macOS) prints `CN=…`, OpenSSL 3 (the CI runner) `CN = …`.
    expect(result.stdout).toMatch(/Subject: CN ?= ?groundnote-keyholder-channel\n/);
    expect(result.stdout).toContain("NIST CURVE: P-256");
    expect(result.stdout).toMatch(/X509v3 Basic Constraints: critical\s+CA:FALSE/);
    expect(result.stdout).toMatch(/X509v3 Key Usage: critical\s+Digital Signature\n/);
    expect(result.stdout).toMatch(/X509v3 Extended Key Usage: \s*TLS Web Server Authentication\n/);
  });

  it("the pin is the SHA-256 of the SubjectPublicKeyInfo and stays the same over reads and certificates of one key", () => {
    const tls = generateChannelTls(NOW);
    const cert = new X509Certificate(tls.certPem);
    expect(tls.spki_sha256).toBe(createHash("sha256").update(cert.publicKey.export({ type: "spki", format: "der" })).digest("hex"));
    expect(spkiSha256(new X509Certificate(tls.certPem))).toBe(tls.spki_sha256);
    const again = new X509Certificate(channelCertificate(createPrivateKey(tls.keyPem), new Date(NOW.getTime() + DAY_MS)));
    expect(spkiSha256(again)).toBe(tls.spki_sha256);
    expect(again.serialNumber).not.toBe(cert.serialNumber);
  });
});

describe("writing and reading the pair in the key directory", () => {
  it("writes 0600 files in 0700 directories and reads them back as a valid pair", () => {
    const keys = keyDir();
    const tls = generateChannelTls(NOW);
    const directory = writeChannelTls(keys, tls, false);
    expect(statSync(directory).mode & 0o777).toBe(0o700);
    for (const name of ["tls.key", "tls.crt"]) expect(statSync(join(directory, name)).mode & 0o777).toBe(0o600);
    expect(readChannelTls(keys, NOW)).toEqual({ ok: true, tls });
  });

  it("never overwrites a pair without replace, and replaces it with replace", () => {
    const keys = keyDir();
    const first = generateChannelTls(NOW);
    writeChannelTls(keys, first, false);
    expect(() => writeChannelTls(keys, generateChannelTls(NOW), false)).toThrow(ChannelTlsExists);
    expect(readChannelTls(keys, NOW)).toEqual({ ok: true, tls: first });
    const second = generateChannelTls(NOW);
    writeChannelTls(keys, second, true);
    expect(readChannelTls(keys, NOW)).toEqual({ ok: true, tls: second });
  });

  it("is missing without the files or the key directory", () => {
    expect(readChannelTls(keyDir(), NOW)).toMatchObject({ ok: false, code: "sealed-channel-tls-missing" });
    expect(readChannelTls(new KeyDirectory(undefined), NOW)).toMatchObject({ ok: false, code: "sealed-channel-tls-missing" });
  });

  it("is unreadable with wider rights or a certificate of another key", () => {
    const keys = keyDir();
    const directory = writeChannelTls(keys, generateChannelTls(NOW), false);
    chmodSync(join(directory, "tls.key"), 0o644);
    expect(readChannelTls(keys, NOW)).toMatchObject({ ok: false, code: "sealed-channel-tls-unreadable" });
    chmodSync(join(directory, "tls.key"), 0o600);
    chmodSync(directory, 0o755);
    expect(readChannelTls(keys, NOW)).toMatchObject({ ok: false, code: "sealed-channel-tls-unreadable" });
    chmodSync(directory, 0o700);
    writeFileSync(join(directory, "tls.crt"), generateChannelTls(NOW).certPem);
    expect(readChannelTls(keys, NOW)).toMatchObject({ ok: false, code: "sealed-channel-tls-unreadable" });
    writeFileSync(join(directory, "tls.crt"), "not a certificate\n");
    expect(readChannelTls(keys, NOW)).toMatchObject({ ok: false, code: "sealed-channel-tls-unreadable" });
  });

  it("is unreadable, never missing, behind a key directory or channel directory it may not read", () => {
    const keys = keyDir();
    const directory = writeChannelTls(keys, generateChannelTls(NOW), false);
    const root = keys.root ?? "";
    chmodSync(root, 0o000);
    try {
      expect(readChannelTls(keys, NOW)).toMatchObject({ ok: false, code: "sealed-channel-tls-unreadable" });
    } finally {
      chmodSync(root, 0o700);
    }
    chmodSync(directory, 0o000);
    try {
      expect(readChannelTls(keys, NOW)).toMatchObject({ ok: false, code: "sealed-channel-tls-unreadable" });
    } finally {
      chmodSync(directory, 0o700);
    }
    expect(readChannelTls(keys, NOW).ok).toBe(true);
  });

  it("refuses a second writer while init holds the lock", () => {
    const keys = keyDir();
    const directory = writeChannelTls(keys, generateChannelTls(NOW), false);
    writeFileSync(join(directory, "init.lock"), "", { mode: 0o600 });
    expect(() => writeChannelTls(keys, generateChannelTls(NOW), true)).toThrow(ChannelTlsBusy);
  });

  it("is expired after its last day and not valid before its first", () => {
    const keys = keyDir();
    const tls = generateChannelTls(NOW, 2);
    writeChannelTls(keys, tls, false);
    expect(readChannelTls(keys, new Date(NOW.getTime() + 2 * DAY_MS)).ok).toBe(true);
    expect(readChannelTls(keys, new Date(NOW.getTime() + 2 * DAY_MS + 1000))).toMatchObject({ ok: false, code: "sealed-channel-tls-expired" });
    expect(readChannelTls(keys, new Date(NOW.getTime() - 1000))).toMatchObject({ ok: false, code: "sealed-channel-tls-expired" });
    expect(readFileSync(join(keys.root ?? "", "channel", "tls.key"), "utf8")).toContain("PRIVATE KEY");
  });
});
