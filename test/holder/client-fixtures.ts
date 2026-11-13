import { join } from "node:path";
import type { HolderConfig } from "../../src/holder/config.js";
import { KEYGEN, type SshTestKey } from "../helpers/sealed-keys.js";
import { tempDir } from "../support/db.js";

/** The config of an invented always-on holder that dials `url` and pins `pin`. */
export function holderConfig(holder: string, auth: SshTestKey, url: string, pin: string): HolderConfig {
  return {
    instance: "inst-a",
    holder,
    kind: "always-on",
    host: { url, channel_spki_sha256: pin },
    auth_key: auth.path,
    signing_key: auth.path,
    ssh_keygen: KEYGEN,
    identity: "/invented/holder/identity",
    age: { bin: "/invented/libexec/age", plugin: "/invented/libexec/age-plugin-se" },
    state_dir: join(tempDir("holder-client-"), "state"),
    heartbeat: { deadman_url: "https://127.0.0.1:9/ping" },
    notifier_url: "https://127.0.0.1:9/events",
  };
}
