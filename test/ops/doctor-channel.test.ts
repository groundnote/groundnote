import { describe, expect, it } from "vitest";
import { SealedConfig } from "../../src/config/sealed.js";
import type { KeyholderList } from "../../src/ops/cli-keyholder.js";
import { BUSY_SECOND_POLL_WARN, BUSY_WINDOW_WARN, checkKeyholderChannel, type ChannelListFetch } from "../../src/ops/doctor/channel-checks.js";

// Doctor of the key-holder channel (16.14 4d-1, D439) from invented `keyholder list` answers.
const PIN = "d".repeat(64);
type Busy = NonNullable<KeyholderList["holders"][number]["channel"]>["busy"];

function config(channel: boolean): { sealed: SealedConfig } {
  return { sealed: SealedConfig.parse({ scopes: { acme: { tier: "strict" } }, kinds: {}, ...(channel ? { channel: { listen: { host: "10.0.0.2", port: 8443 } } } : {}) }) };
}

function holder(id: string, seen: { same_machine?: "peer-loopback" | "peer-own-address" | "machine-id" | null; duplicate?: boolean; verify?: "on" | "off" | null; integrity?: "on" | "off" | null; release?: "on" | "off" | null; busy?: Partial<Busy> } | null, unreported: KeyholderList["holders"][number]["unreported"] = { count: 0, releases: [], unreadable: [] }): KeyholderList["holders"][number] {
  return {
    id,
    kind: "always-on",
    recipient_fingerprint: "r",
    auth_key_fingerprint: "a",
    enrolled_at: "2026-11-01T00:00:00.000Z",
    revoked_at: null,
    status: "active",
    channel: seen === null ? null : { last_contact: "2026-11-12T10:00:00.000Z", peer: "10.0.0.9", machine: "m", process: "1".repeat(32), state_id: "e".repeat(32), same_machine: seen.same_machine ?? null, duplicate: seen.duplicate ?? false, verify: seen.verify ?? null, integrity: seen.integrity ?? null, release: seen.release ?? null, busy: { window: 0, reseal: 0, second_poll: 0, ...seen.busy } },
    unreported,
  };
}

function list(channel: KeyholderList["channel"], holders: KeyholderList["holders"] = []): ChannelListFetch {
  return { ok: true, list: { holders, channel } };
}

const statuses = (findings: { id: string; status: string }[]): Record<string, string> => Object.fromEntries(findings.map((f) => [f.id, f.status]));

describe("doctor sealed-channel, sealed-holder-same-machine, sealed-holder-duplicate", () => {
  it("skips away from the host, without the sealed block and without an answer", () => {
    for (const facts of [{ host: false, config: config(true), list: null }, { host: true, config: undefined, list: null }, { host: true, config: config(true), list: null }]) {
      expect(statuses(checkKeyholderChannel(facts))).toEqual({ "sealed-channel": "skip", "sealed-holder-same-machine": "skip", "sealed-holder-duplicate": "skip", "sealed-holder-verify-off": "skip", "sealed-holder-integrity": "skip", "sealed-holder-release": "skip", "sealed-holder-release-unreported": "skip", "sealed-holder-busy": "skip" });
    }
  });

  it("is ok with the pin while the channel is open, and skips the channel without sealed.channel", () => {
    const open = checkKeyholderChannel({ host: true, config: config(true), list: list({ state: "open", listen: "10.0.0.2:8443", spki_sha256: PIN, not_after: "2031-11-11T00:00:00.000Z" }) });
    expect(open[0]).toMatchObject({ id: "sealed-channel", status: "ok" });
    expect(open[0]?.message).toContain(PIN);
    expect(checkKeyholderChannel({ host: true, config: config(false), list: list({ state: "off" }) })[0]).toMatchObject({ id: "sealed-channel", status: "skip" });
  });

  it("fails red with its own fix when the channel is closed or the service runs without the config's channel", () => {
    const missing = checkKeyholderChannel({ host: true, config: config(true), list: list({ state: "closed", code: "sealed-channel-tls-missing" }) })[0];
    expect(missing).toMatchObject({ id: "sealed-channel", status: "fail" });
    expect(missing?.remedy).toContain("groundnote keyholder channel init");
    const expired = checkKeyholderChannel({ host: true, config: config(true), list: list({ state: "closed", code: "sealed-channel-tls-expired" }) })[0];
    expect(expired?.remedy).toContain("--force");
    const unreadable = checkKeyholderChannel({ host: true, config: config(true), list: list({ state: "closed", code: "sealed-channel-tls-unreadable" }) })[0];
    expect(unreadable?.remedy).toContain("0600");
    const restart = checkKeyholderChannel({ host: true, config: config(true), list: list({ state: "off" }) })[0];
    expect(restart).toMatchObject({ status: "fail", remedy: "restart the service with this groundnote.json" });
  });

  it("warns only, naming the signal, for a holder on the host's machine and for two processes", () => {
    const findings = checkKeyholderChannel({
      host: true,
      config: config(true),
      list: list({ state: "open", listen: "10.0.0.2:8443", spki_sha256: PIN, not_after: "2031-11-11T00:00:00.000Z" }, [holder("h-00000001", { same_machine: "peer-loopback" }), holder("h-00000002", { duplicate: true, verify: "off" }), holder("h-00000003", null)]),
    });
    expect(statuses(findings)).toEqual({ "sealed-channel": "ok", "sealed-holder-same-machine": "warn", "sealed-holder-duplicate": "warn", "sealed-holder-verify-off": "fail", "sealed-holder-integrity": "ok", "sealed-holder-release": "ok", "sealed-holder-release-unreported": "ok", "sealed-holder-busy": "ok" });
    expect(findings.find((finding) => finding.id === "sealed-holder-verify-off")?.message).toContain("h-00000002");
    expect(findings[1]?.message).toBe("key holder on the host's machine: h-00000001 (peer-loopback)");
    expect(findings[2]?.message).toContain("h-00000002");
    const quiet = checkKeyholderChannel({ host: true, config: config(true), list: list({ state: "off" }, [holder("h-00000001", {})]) });
    expect(quiet[1]?.status).toBe("ok");
    expect(quiet[2]?.status).toBe("ok");
  });

  it("warns with the code when the service gives no list", () => {
    expect(statuses(checkKeyholderChannel({ host: true, config: config(true), list: { ok: false, code: "sealed-off" } }))).toEqual({ "sealed-channel": "warn", "sealed-holder-same-machine": "warn", "sealed-holder-duplicate": "warn", "sealed-holder-verify-off": "warn", "sealed-holder-integrity": "warn", "sealed-holder-release": "warn", "sealed-holder-release-unreported": "warn", "sealed-holder-busy": "warn" });
  });
});

describe("doctor sealed-holder-release (16.18 4i-6c, w21)", () => {
  const OPEN = { state: "open", listen: "10.0.0.2:8443", spki_sha256: PIN, not_after: "2031-11-11T00:00:00.000Z" } as const;
  const row = (holders: KeyholderList["holders"]) => checkKeyholderChannel({ host: true, config: config(true), list: list(OPEN, holders) }).find((finding) => finding.id === "sealed-holder-release");

  it("warns while a holder's last hello says release on, naming only that holder and the removal of the block", () => {
    const finding = row([holder("h-00000001", { release: "on" }), holder("h-00000002", { release: "off" }), holder("h-00000003", null)]);
    expect(finding).toMatchObject({ status: "warn" });
    expect(finding?.message).toContain("h-00000001");
    expect(finding?.message).not.toContain("h-00000002");
    expect(finding?.remedy).toContain("remove the release block");
  });

  it("is ok while every holder says off, none said release yet or none was seen", () => {
    for (const holders of [[holder("h-00000001", { release: "off" })], [holder("h-00000001", {})], []]) expect(row(holders)?.status).toBe("ok");
  });
});

describe("doctor sealed-holder-integrity (16.16 4f-1e-2b-2 point 4, decided by the coordinator, 2026-11-17)", () => {
  const OPEN = { state: "open", listen: "10.0.0.2:8443", spki_sha256: PIN, not_after: "2031-11-11T00:00:00.000Z" } as const;
  const withReport = (): { sealed: SealedConfig } => ({ sealed: SealedConfig.parse({ ...config(true).sealed, integrity: { report_dir: "/run/groundnote-integrity" } }) });
  const row = (sealed: { sealed: SealedConfig }, holders: KeyholderList["holders"]) => checkKeyholderChannel({ host: true, config: sealed, list: list(OPEN, holders) }).find((finding) => finding.id === "sealed-holder-integrity");

  it("fails where a holder says on and groundnote.json has no sealed.integrity, naming the holder", () => {
    const finding = row(config(true), [holder("h-00000001", { integrity: "on" }), holder("h-00000002", { integrity: "off" })]);
    expect(finding).toMatchObject({ status: "fail" });
    expect(finding?.message).toContain("h-00000001");
    expect(finding?.message).not.toContain("h-00000002");
  });

  it("warns where groundnote.json has sealed.integrity and a holder says off", () => {
    const finding = row(withReport(), [holder("h-00000001", { integrity: "on" }), holder("h-00000002", { integrity: "off" })]);
    expect(finding).toMatchObject({ status: "warn" });
    expect(finding?.message).toContain("h-00000002");
  });

  it("is ok where both agree, saying every only for holders seen", () => {
    const both = row(withReport(), [holder("h-00000001", { integrity: "on" }), holder("h-00000002", null)]);
    expect(both).toMatchObject({ status: "ok" });
    expect(both?.message).toContain("every key holder seen (1)");
    expect(row(config(true), [holder("h-00000001", { integrity: "off" })])?.status).toBe("ok");
  });

  it("without sealed.integrity a holder seen without a hello or none seen stays ok, as built", () => {
    expect(row(config(true), [holder("h-00000001", {})])?.status).toBe("ok");
    expect(row(config(true), [holder("h-00000001", null)])?.status).toBe("ok");
    expect(row(config(true), [])?.status).toBe("ok");
  });

  it("with sealed.integrity warns for a holder seen whose gate no hello reported yet (S1/R5, decided by the coordinator, 2026-11-17)", () => {
    const finding = row(withReport(), [holder("h-00000001", { integrity: "on" }), holder("h-00000002", {})]);
    expect(finding).toMatchObject({ status: "warn" });
    expect(finding?.message).toContain("h-00000002 has not reported its integrity gate");
    expect(finding?.message).not.toContain("h-00000001");
  });

  it("with sealed.integrity warns while no holder was seen, with its own text", () => {
    for (const holders of [[], [holder("h-00000001", null)]]) {
      const finding = row(withReport(), holders);
      expect(finding).toMatchObject({ status: "warn" });
      expect(finding?.message).toContain("no key holder was seen");
    }
  });
});

describe("doctor sealed-holder-release-unreported (issue #411)", () => {
  const open = { state: "open", listen: "10.0.0.2:8443", spki_sha256: PIN, not_after: "2031-11-11T00:00:00.000Z" } as const;
  const finding = (holders: KeyholderList["holders"]) => checkKeyholderChannel({ host: true, config: config(true), list: list(open, holders) }).find((found) => found.id === "sealed-holder-release-unreported");

  it("is ok while every holder's endpoint releases have their report", () => {
    expect(finding([holder("h-00000001", { release: "on" })])).toMatchObject({ status: "ok" });
  });

  it("warns per holder with the count and the oldest releases, and names the events that tell why", () => {
    const named = Array.from({ length: 10 }, (_, index) => `acme/rel-${String(index).padStart(12, "0")}`);
    const found = finding([holder("h-00000001", { release: "on" }, { count: 1, releases: ["acme/rel-aaaaaaaaaaaa"], unreadable: [] }), holder("h-00000002", null, { count: 12, releases: named, unreadable: [] })]);
    expect(found).toMatchObject({ status: "warn" });
    expect(found?.message).toContain("h-00000001: 1 (acme/rel-aaaaaaaaaaaa)");
    expect(found?.message).toContain(`h-00000002: 12 (${named.join(", ")}, …)`);
    expect(found?.remedy).toContain("sealed-release-unreported");
    expect(found?.remedy).toContain("sealed-release-report-refused");
    expect(found?.remedy).toContain("spool/reports.jsonl");
  });

  it("warns for a scope it could not read, its reports unknown, never passing it over (R6 of the #413 review)", () => {
    const found = finding([holder("h-00000001", { release: "on" }, { count: 0, releases: [], unreadable: [{ scope: "beta", reason: "quick-check-failed" }] })]);
    expect(found).toMatchObject({ status: "warn" });
    expect(found?.message).toBe("scopes not readable, their delivery reports unknown: beta (quick-check-failed)");
    expect(found?.remedy).toContain("groundnote status");
  });
});

describe("doctor sealed-holder-busy (#417, D462)", () => {
  const open = { state: "open", listen: "10.0.0.2:8443", spki_sha256: PIN, not_after: "2031-11-11T00:00:00.000Z" } as const;
  const finding = (holders: KeyholderList["holders"]) => checkKeyholderChannel({ host: true, config: config(true), list: list(open, holders) }).find((found) => found.id === "sealed-holder-busy");

  it("warns from BUSY_SECOND_POLL_WARN second polls, naming the holder, its count and sealed-holder-duplicate", () => {
    expect(BUSY_SECOND_POLL_WARN).toBe(3);
    expect(finding([holder("h-00000001", { busy: { second_poll: BUSY_SECOND_POLL_WARN - 1 } }), holder("h-00000002", null)])).toMatchObject({ status: "ok" });
    const found = finding([holder("h-00000001", { busy: { second_poll: BUSY_SECOND_POLL_WARN } }), holder("h-00000002", { busy: { second_poll: 1, window: 1 } })]);
    expect(found).toMatchObject({ status: "warn", message: expect.stringContaining(`second long poll of key holder h-00000001 (${String(BUSY_SECOND_POLL_WARN)})`) as unknown });
    expect(found?.message).toContain("second process");
    expect(found?.message).not.toContain("h-00000002");
    expect(found?.remedy).toContain("sealed-holder-duplicate");
  });

  it("warns from BUSY_WINDOW_WARN window refusals outside a re-seal, never for those in a re-seal's hours", () => {
    expect(BUSY_WINDOW_WARN).toBe(100);
    expect(finding([holder("h-00000001", { busy: { window: BUSY_WINDOW_WARN - 1 } })])).toMatchObject({ status: "ok" });
    const found = finding([holder("h-00000001", { busy: { window: BUSY_WINDOW_WARN } })]);
    expect(found).toMatchObject({ status: "warn", message: expect.stringContaining(`h-00000001 (${String(BUSY_WINDOW_WARN)})`) as unknown });
    expect(found?.message).not.toContain("second long poll");
    expect(finding([holder("h-00000001", { busy: { window: BUSY_WINDOW_WARN - 1, reseal: 2880 } })])).toMatchObject({ status: "ok" });
  });
});
