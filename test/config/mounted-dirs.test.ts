import { describe, expect, it } from "vitest";
import { parseEnv, type RawEnv } from "../../src/config/env.js";
import { StartupError } from "../../src/config/errors.js";
import { parseConfig } from "../../src/config/file.js";
import { checkKeyDir, onRootDevice } from "../../src/config/startup.js";
import { validConfig } from "../support/config.js";
import { randomSecret } from "../support/secrets.js";

const raw = (extra: RawEnv): RawEnv => ({
  GROUNDNOTE_AUTH_MODE: "cloudflare-access",
  GROUNDNOTE_DATA_DIR: "/srv/data",
  GROUNDNOTE_OPS_TOKEN: randomSecret(),
  GROUNDNOTE_SESSION_SECRET: randomSecret(),
  GROUNDNOTE_KEY_DIR: "/keys",
  ...extra,
});
const config = parseConfig(validConfig());
const refusal = (env: RawEnv, onRoot: () => boolean): string | undefined => {
  try {
    checkKeyDir(parseEnv(env), config, onRoot);
    return undefined;
  } catch (error) {
    if (error instanceof StartupError) return error.reason;
    throw error;
  }
};

describe("GROUNDNOTE_REQUIRE_MOUNTED_DIRS and the key folder", () => {
  it("off: a folder on the device of / starts as before", () => {
    expect(parseEnv(raw({})).requireMountedDirs).toBe(false);
    expect(refusal(raw({}), () => true)).toBeUndefined();
    expect(refusal(raw({ GROUNDNOTE_REQUIRE_MOUNTED_DIRS: "0" }), () => true)).toBeUndefined();
  });

  it("on and the device of /: refuses the start with key-dir-invalid", () => {
    expect(refusal(raw({ GROUNDNOTE_REQUIRE_MOUNTED_DIRS: "1" }), () => true)).toBe("key-dir-invalid");
    expect(() => {
      checkKeyDir(parseEnv(raw({ GROUNDNOTE_REQUIRE_MOUNTED_DIRS: "1" })), config, () => true);
    }).toThrow("lies on the same device as /");
  });

  it("on and another device: starts; without a key folder there is nothing to check", () => {
    expect(refusal(raw({ GROUNDNOTE_REQUIRE_MOUNTED_DIRS: "1" }), () => false)).toBeUndefined();
    expect(refusal(raw({ GROUNDNOTE_REQUIRE_MOUNTED_DIRS: "1", GROUNDNOTE_KEY_DIR: "" }), () => true)).toBeUndefined();
  });
});

describe("onRootDevice on the real file system", () => {
  it("says yes for / and a missing folder, no for a real mount", () => {
    expect(onRootDevice("/")).toBe(true);
    expect(onRootDevice("/nonexistent-groundnote-mount")).toBe(true);
    // /dev is its own file system on macOS and Linux, also inside a container.
    expect(onRootDevice("/dev")).toBe(false);
  });
});
