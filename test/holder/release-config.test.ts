import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadHolderConfig, RELEASE_CAP_CEILING, RELEASE_CAPS, type HolderConfig } from "../../src/holder/config.js";
import { tempDir } from "../support/db.js";

// The block `release` of the holder's file (architecture.md §16.18 4i-2, b2–b5). Every path, URL and key is invented.

const base = {
  instance: "inst-a",
  holder: "h-abcd1234",
  kind: "always-on",
  host: { url: "https://10.0.0.2:8443", channel_spki_sha256: "a".repeat(64) },
  auth_key: "/invented/auth",
  signing_key: "/invented/signing",
  ssh_keygen: "/usr/bin/ssh-keygen",
  identity: "/invented/identity",
  age: { bin: "/invented/libexec/age", plugin: "/invented/libexec/age-plugin-se" },
  state_dir: "/invented/state",
  heartbeat: { deadman_url: "https://10.0.0.9/ping/abc" },
  notifier_url: "https://10.0.0.8/hook",
};
const endpoint = { id: "tax-office", url: "https://10.0.0.7/intake/secret-path", spki_sha256: "b".repeat(64) };

function load(value: unknown): HolderConfig | string {
  const path = join(tempDir("holder-release-config-"), "groundnote-holder.json");
  writeFileSync(path, JSON.stringify(value));
  try {
    return loadHolderConfig(path);
  } catch (error) {
    return error instanceof Error ? error.message : "";
  }
}

describe("the release block of the holder's file", () => {
  it("is absent by default: an existing holder file stays valid and has no release", () => {
    const config = load(base);
    expect(typeof config === "string" ? config : config.release).toBeUndefined();
  });

  it("needs integrity_gate true (b3)", () => {
    expect(load({ ...base, release: { endpoints: [] } })).toContain("release: needs integrity_gate: true");
    expect(load({ ...base, integrity_gate: false, release: { endpoints: [] } })).toContain("needs integrity_gate: true");
    const config = load({ ...base, integrity_gate: true, release: { endpoints: [endpoint] } });
    expect(typeof config === "string" ? config : config.release).toEqual({ caps: { ...RELEASE_CAPS }, endpoints: [endpoint] });
  });

  it("caps default to 3 and 20, may be lowered freely and raised only up to the ceiling (b5)", () => {
    const withCaps = (caps: unknown): HolderConfig | string => load({ ...base, integrity_gate: true, release: { caps, endpoints: [] } });
    const lowered = withCaps({ entry: 1, scope: 1 });
    expect(typeof lowered === "string" ? lowered : lowered.release?.caps).toEqual({ entry: 1, scope: 1 });
    const ceiling = withCaps({ ...RELEASE_CAP_CEILING });
    expect(typeof ceiling === "string" ? ceiling : ceiling.release?.caps).toEqual({ ...RELEASE_CAP_CEILING });
    expect(withCaps({ entry: RELEASE_CAP_CEILING.entry + 1 })).toContain("release.caps.entry");
    expect(withCaps({ scope: RELEASE_CAP_CEILING.scope + 1 })).toContain("release.caps.scope");
    expect(withCaps({ entry: 0 })).toContain("release.caps.entry");
    expect(withCaps({ entry: 2.5 })).toContain("release.caps.entry");
    expect(withCaps({ per_operation: 5 })).toContain("sealed-holder-config-invalid");
  });

  it("refuses an endpoint over http, an id twice, an id that is no sink name, and never prints a URL", () => {
    const withEndpoints = (endpoints: unknown): HolderConfig | string => load({ ...base, integrity_gate: true, release: { endpoints } });
    const http = withEndpoints([{ ...endpoint, url: "http://10.0.0.7/intake/secret-path" }]);
    expect(http).toContain("release.endpoints.0.url");
    expect(http).not.toContain("secret-path");
    expect(withEndpoints([endpoint, { ...endpoint, url: "https://10.0.0.6/other" }])).toContain("names an endpoint id twice");
    expect(withEndpoints([{ ...endpoint, id: "Tax_Office" }])).toContain("release.endpoints.0.id");
    expect(withEndpoints([{ ...endpoint, spki_sha256: "short" }])).toContain("release.endpoints.0.spki_sha256");
    expect(withEndpoints(Array.from({ length: 11 }, (_, i) => ({ ...endpoint, id: `office-${String(i)}` })))).toContain("release.endpoints");
  });

  it("admits no pre_release_check, at the top or in the block (b4)", () => {
    expect(load({ ...base, integrity_gate: true, pre_release_check: "/invented/check" })).toContain("sealed-holder-config-invalid");
    expect(load({ ...base, integrity_gate: true, release: { endpoints: [], pre_release_check: "/invented/check" } })).toContain("sealed-holder-config-invalid");
    expect(load({ ...base, caps: {} })).toContain("sealed-holder-config-invalid");
  });
});
