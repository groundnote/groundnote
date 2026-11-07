import { describe, expect, it } from "vitest";
import { checkOpsSocketPath, parseEnv, socketPathTooLong, type RawEnv } from "../../src/config/env.js";
import { StartupError, type StartupRefusal } from "../../src/config/errors.js";
import { randomSecret } from "../support/secrets.js";

function accessEnv(extra: RawEnv = {}): Record<string, string | undefined> {
  return {
    GROUNDNOTE_AUTH_MODE: "cloudflare-access",
    GROUNDNOTE_OPS_TOKEN: randomSecret(),
    GROUNDNOTE_SESSION_SECRET: randomSecret(),
    ...extra,
  };
}

function devEnv(extra: RawEnv = {}): Record<string, string | undefined> {
  return {
    GROUNDNOTE_AUTH_MODE: "dev-token",
    GROUNDNOTE_OPS_TOKEN: randomSecret(),
    GROUNDNOTE_SESSION_SECRET: randomSecret(),
    GROUNDNOTE_DEV_MCP_TOKEN: randomSecret(),
    GROUNDNOTE_DEV_APPROVAL_TOKEN: randomSecret(),
    GROUNDNOTE_DEV_IDENTITY: "Dev@Example.org",
    ...extra,
  };
}

const SECRET_NAMES = [
  "GROUNDNOTE_OPS_TOKEN",
  "GROUNDNOTE_SESSION_SECRET",
  "GROUNDNOTE_DEV_MCP_TOKEN",
  "GROUNDNOTE_DEV_APPROVAL_TOKEN",
];

function refusal(raw: RawEnv): StartupError {
  try {
    parseEnv(raw);
  } catch (error) {
    if (error instanceof StartupError) {
      for (const name of SECRET_NAMES) {
        const value = raw[name];
        if (value !== undefined && value !== "") expect(error.message).not.toContain(value);
      }
      return error;
    }
    throw error;
  }
  throw new Error("expected parseEnv to refuse");
}

describe("parseEnv", () => {
  it("applies the documented defaults", () => {
    const env = parseEnv(accessEnv());
    expect(env).toMatchObject({
      authMode: "cloudflare-access",
      configPath: "./groundnote.json",
      dataDir: "./data",
      host: "127.0.0.1",
      port: 8794,
      opsSocket: "data/ops.sock",
    });
  });

  it("reads dev-token mode with a lowercased identity", () => {
    const env = parseEnv(devEnv({ GROUNDNOTE_PORT: "9000", GROUNDNOTE_DATA_DIR: "/srv/gn" }));
    expect(env.authMode).toBe("dev-token");
    expect(env.port).toBe(9000);
    expect(env.opsSocket).toBe("/srv/gn/ops.sock");
    if (env.authMode === "dev-token") {
      expect(env.dev.identity).toBe("dev@example.org");
      expect(env.dev.allowNonLoopback).toBe(false);
    }
  });

  it("allows a non-loopback host in dev-token mode only with the explicit flag", () => {
    const env = parseEnv(
      devEnv({ GROUNDNOTE_HOST: "0.0.0.0", GROUNDNOTE_DEV_ALLOW_NON_LOOPBACK: "true" }),
    );
    expect(env.host).toBe("0.0.0.0");
  });

  it("allows any host in cloudflare-access mode", () => {
    expect(parseEnv(accessEnv({ GROUNDNOTE_HOST: "0.0.0.0" })).host).toBe("0.0.0.0");
  });

  const tooShort = "x".repeat(31);
  const shared = randomSecret();
  const cases: [string, RawEnv, StartupRefusal][] = [
    ["mode missing", { ...accessEnv(), GROUNDNOTE_AUTH_MODE: undefined }, "auth-mode-missing"],
    ["mode empty", accessEnv({ GROUNDNOTE_AUTH_MODE: "" }), "auth-mode-missing"],
    ["mode unknown", accessEnv({ GROUNDNOTE_AUTH_MODE: "basic" }), "auth-mode-unknown"],
    ["ops token missing", { ...accessEnv(), GROUNDNOTE_OPS_TOKEN: undefined }, "secret-missing"],
    ["ops token short", accessEnv({ GROUNDNOTE_OPS_TOKEN: tooShort }), "secret-too-short"],
    ["session secret missing", { ...accessEnv(), GROUNDNOTE_SESSION_SECRET: undefined }, "secret-missing"],
    ["session secret short", accessEnv({ GROUNDNOTE_SESSION_SECRET: tooShort }), "secret-too-short"],
    [
      "ops token equals session secret",
      accessEnv({ GROUNDNOTE_OPS_TOKEN: shared, GROUNDNOTE_SESSION_SECRET: shared }),
      "secrets-equal",
    ],
    [
      "dev variable in access mode",
      accessEnv({ GROUNDNOTE_DEV_IDENTITY: "dev@example.org" }),
      "dev-variable-in-access-mode",
    ],
    [
      "empty dev variable in access mode",
      accessEnv({ GROUNDNOTE_DEV_ALLOW_NON_LOOPBACK: "" }),
      "dev-variable-in-access-mode",
    ],
    ["dev mcp token missing", { ...devEnv(), GROUNDNOTE_DEV_MCP_TOKEN: undefined }, "secret-missing"],
    ["dev approval token short", devEnv({ GROUNDNOTE_DEV_APPROVAL_TOKEN: tooShort }), "secret-too-short"],
    [
      "dev tokens equal",
      devEnv({ GROUNDNOTE_DEV_MCP_TOKEN: shared, GROUNDNOTE_DEV_APPROVAL_TOKEN: shared }),
      "secrets-equal",
    ],
    [
      "dev token equals ops token",
      devEnv({ GROUNDNOTE_DEV_MCP_TOKEN: shared, GROUNDNOTE_OPS_TOKEN: shared }),
      "secrets-equal",
    ],
    ["dev identity missing", { ...devEnv(), GROUNDNOTE_DEV_IDENTITY: undefined }, "invalid-env"],
    ["dev identity not an email", devEnv({ GROUNDNOTE_DEV_IDENTITY: "dev" }), "invalid-env"],
    ["dev non-loopback host", devEnv({ GROUNDNOTE_HOST: "0.0.0.0" }), "non-loopback-host"],
    [
      "dev non-loopback host with flag false",
      devEnv({ GROUNDNOTE_HOST: "192.168.1.5", GROUNDNOTE_DEV_ALLOW_NON_LOOPBACK: "false" }),
      "non-loopback-host",
    ],
    ["allow flag not boolean", devEnv({ GROUNDNOTE_DEV_ALLOW_NON_LOOPBACK: "yes" }), "invalid-env"],
    ["port not a number", accessEnv({ GROUNDNOTE_PORT: "http" }), "invalid-env"],
    ["removed ops port still set", accessEnv({ GROUNDNOTE_OPS_PORT: "8795" }), "invalid-env"],
  ];

  it.each(cases)("refuses: %s", (_name, raw, reason) => {
    expect(refusal(raw).reason).toBe(reason);
  });

  it("accepts loopback hosts in dev-token mode", () => {
    for (const host of ["127.0.0.1", "::1", "localhost"]) {
      expect(parseEnv(devEnv({ GROUNDNOTE_HOST: host })).host).toBe(host);
    }
  });
});

describe("socketPathTooLong", () => {
  it("counts UTF-8 bytes plus the null byte against 104 on macOS and 108 on Linux", () => {
    expect(socketPathTooLong(`/${"a".repeat(102)}`, "darwin")).toBeNull();
    expect(socketPathTooLong(`/${"a".repeat(103)}`, "darwin")).toEqual({ bytes: 105, limit: 104 });
    expect(socketPathTooLong(`/${"a".repeat(106)}`, "linux")).toBeNull();
    expect(socketPathTooLong(`/${"a".repeat(107)}`, "linux")).toEqual({ bytes: 109, limit: 108 });
    expect(socketPathTooLong(`/${"ä".repeat(52)}`, "darwin")).toEqual({ bytes: 106, limit: 104 });
  });

  it("checkOpsSocketPath refuses with ops-socket-path-too-long, length, limit and the hint", () => {
    const path = `/${"d".repeat(110)}/ops.sock`;
    expect(() => {
      checkOpsSocketPath(path, "linux");
    }).toThrow(new StartupError("ops-socket-path-too-long", `${path} is 121 bytes with the terminating null byte, over the 108-byte Unix socket limit on linux; choose a shorter GROUNDNOTE_DATA_DIR`));
    expect(() => {
      checkOpsSocketPath("/srv/groundnote/ops.sock", "darwin");
    }).not.toThrow();
  });
});
