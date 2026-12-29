import { generateKeyPairSync } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { StartupError } from "../../src/config/errors.js";
import { parseConfig } from "../../src/config/file.js";
import { validConfig } from "../support/config.js";
import { frontEndKey } from "../support/delegate.js";

const key = frontEndKey();
const second = frontEndKey();

function withDelegate(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const delegate = { aud: "groundnote", keys: [key.jwk], scopes: ["acme"], ...overrides };
  return { ...validConfig(), access: { ...(validConfig().access as Record<string, unknown>), delegate } };
}

function refusal(overrides: Record<string, unknown>): string {
  try {
    parseConfig(withDelegate(overrides));
  } catch (error) {
    if (error instanceof StartupError && error.reason === "config-invalid") return error.message;
    throw error;
  }
  throw new Error("expected the configuration to be refused");
}

describe("access.delegate", () => {
  it("is optional", () => {
    expect(parseConfig(validConfig()).access?.delegate).toBeUndefined();
  });

  it("takes one public key, or two while one replaces the other", () => {
    expect(parseConfig(withDelegate()).access?.delegate).toEqual({ aud: "groundnote", keys: [key.jwk], scopes: ["acme"] });
    expect(parseConfig(withDelegate({ keys: [key.jwk, second.jwk] })).access?.delegate?.keys).toHaveLength(2);
  });

  it("takes the public members alg, use and kid a key file may carry", () => {
    expect(parseConfig(withDelegate({ keys: [{ ...key.jwk, alg: "ES256", use: "sig", kid: "front-end-1" }] })).access?.delegate?.keys).toHaveLength(1);
    expect(refusal({ keys: [{ ...key.jwk, alg: "ES384" }] })).toContain("access.delegate.keys.0.alg");
    expect(refusal({ keys: [{ ...key.jwk, use: "enc" }] })).toContain("access.delegate.keys.0.use");
  });

  it("refuses a private key with a clear message that names no key value", () => {
    const message = refusal({ keys: [key.privateJwk] });
    expect(message).toContain("access.delegate.keys.0");
    expect(message).toContain("private key");
    for (const value of [key.privateJwk.d, key.jwk.x, key.jwk.y]) expect(message).not.toContain(value);
  });

  it("refuses another curve and another key type", () => {
    const p384 = generateKeyPairSync("ec", { namedCurve: "P-384" }).publicKey.export({ format: "jwk" });
    expect(refusal({ keys: [p384] })).toContain("access.delegate.keys.0.crv");
    expect(refusal({ keys: [{ ...key.jwk, crv: "secp256k1" }] })).toContain("access.delegate.keys.0.crv");
    expect(refusal({ keys: [{ ...key.jwk, kty: "OKP" }] })).toContain("access.delegate.keys.0.kty");
  });

  it("refuses a point off the curve without naming its coordinates", () => {
    const message = refusal({ keys: [{ ...key.jwk, y: second.jwk.y }] });
    expect(message).toContain("is not a point on P-256");
    expect(message).not.toContain(key.jwk.x);
    expect(message).not.toContain(second.jwk.y);
  });

  it.each([
    ["too short", (x: string) => x.slice(1)],
    ["padded", (x: string) => `${x}=`],
    ["not canonical", (x: string) => `${x.slice(0, 42)}B`],
  ])("refuses a coordinate that is %s", (_label, change) => {
    expect(refusal({ keys: [{ ...key.jwk, x: change(key.jwk.x) }] })).toContain("must be 32 bytes in base64url");
  });

  it("refuses no key, a third key and the same key twice", () => {
    expect(refusal({ keys: [] })).toContain("access.delegate.keys");
    expect(refusal({ keys: [key.jwk, second.jwk, frontEndKey().jwk] })).toContain("access.delegate.keys");
    expect(refusal({ keys: [key.jwk, { ...key.jwk, kid: "again" }] })).toContain("must not repeat a key");
  });

  it("refuses a scope the instance does not have, as `sealed.scopes` does, and an empty list", () => {
    expect(refusal({ scopes: ["acme", "nowhere"] })).toContain("access.delegate.scopes.1: names no scope of `scopes`");
    expect(refusal({ scopes: [] })).toContain("access.delegate.scopes");
    expect(refusal({ scopes: ["acme", "acme"] })).toContain("access.delegate.scopes: must not repeat a scope");
  });

  it("refuses an empty audience and an unknown key", () => {
    expect(refusal({ aud: "" })).toContain("access.delegate.aud");
    expect(refusal({ audience: "groundnote" })).toContain("audience");
  });

  it("takes the example of docs/configuration.md", () => {
    const doc = readFileSync(join(import.meta.dirname, "../../docs/configuration.md"), "utf8");
    const example = [...doc.matchAll(/```json\n([\s\S]*?)```/g)].map((match) => match[1] ?? "").find((json) => json.includes('"delegate"'));
    const access = (JSON.parse(`{${example ?? ""}}`) as { access: unknown }).access;
    const config = parseConfig({ ...validConfig(), scopes: [{ name: "sales", providers_allowed: [] }], access });
    expect(config.access?.delegate?.scopes).toEqual(["sales"]);
  });
});
