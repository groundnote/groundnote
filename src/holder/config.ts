import { readFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import { z } from "zod";
import { ScopeName } from "../config/scope-name.js";
import { DirectListen } from "../sealed/direct.js";
import { HolderId, Sha256 } from "../sealed/statements.js";

/**
 * The holder's file `groundnote-holder.json` (docs/architecture.md §16.14 4d-2), read on the always-on holder's machine
 * only. Strict: a key is admitted in the sub-PR that reads it (R11); `identity` and `age` are read by the verification
 * of 4e-2, `integrity_gate` by the integrity gate of 16.16 4f-1e-2, `direct` by the listener of the direct path (4h),
 * `release` by the decision of 16.18 4i-2 (`caps`) and 4i-4 (`endpoints`); `pre_release_check` is no key (b4). Paths are
 * absolute; `state_dir` holds the durable state.
 */

export type HolderCode =
  | "sealed-holder-config-invalid"
  | "sealed-holder-machine-unknown"
  | "sealed-holder-channel-failed"
  | "sealed-channel-key-mismatch"
  | "sealed-holder-state-busy"
  | "sealed-holder-state-corrupt"
  | "sealed-holder-state-permissions"
  | "sealed-holder-state-released"
  | "sealed-holder-journal-broken"
  | "sealed-holder-outcome-unsigned"
  | "sealed-holder-delivery-unsigned"
  | "sealed-holder-release-twice"
  | "sealed-holder-outcome-spool-broken"
  | "sealed-holder-run-ended"
  | "sealed-hash-pin-conflict"
  | "sealed-holder-fresh-unlisted"
  | "sealed-first-use-mismatch"
  | "sealed-first-use-no-bootstrap"
  | "sealed-ssh-keygen-missing"
  | "sealed-ssh-keygen-untrusted"
  | "sealed-age-missing"
  | "sealed-age-untrusted";

export class HolderError extends Error {
  constructor(
    readonly code: HolderCode,
    /** The message without the code; never a value of the state, a URL or a key. */
    readonly detail: string,
  ) {
    super(`${code}: ${detail}`);
  }
}

const AbsolutePath = z.string().min(1).max(1024).refine(isAbsolute, { message: "must be an absolute path" });

function parsedUrl(value: string): URL | null {
  try {
    return new URL(value);
  } catch (error) {
    if (error instanceof TypeError) return null;
    throw error;
  }
}

/** Only `https`, without credentials or fragment: a heartbeat or event travels encrypted or not at all (V5). */
const HttpsUrl = z
  .string()
  .max(2048)
  .refine((value) => {
    const url = parsedUrl(value);
    return url !== null && url.protocol === "https:" && url.username === "" && url.password === "" && url.hash === "";
  }, { message: "must be an https URL without credentials or fragment" });

/** The channel's origin: `https://<address>:<port>` and nothing after it, since the holder builds every path itself. */
const HostUrl = HttpsUrl.refine((value) => {
  const url = parsedUrl(value);
  return url !== null && url.pathname === "/" && url.search === "";
}, { message: "must be an https origin without path or query" });

/** The caps of proposal §5.7 in 24 hours: the defaults, and the ceiling a holder file may raise them to (b5 of 16.18). */
export const RELEASE_CAPS = { entry: 3, scope: 20 } as const;
export const RELEASE_CAP_CEILING = { entry: 10, scope: 100 } as const;

/**
 * An `endpoint:<id>` sink the holder may send to: its https URL and the SHA-256 of the endpoint's TLS public key
 * (16.14 4i), read by 4i-4.
 */
const Endpoint = z
  .object({ id: z.string().regex(/^[a-z][a-z0-9-]{1,39}$/), url: HttpsUrl, spki_sha256: Sha256 })
  .strict();

const ReleaseBlock = z
  .object({
    caps: z
      .object({
        entry: z.number().int().min(1).max(RELEASE_CAP_CEILING.entry).default(RELEASE_CAPS.entry),
        scope: z.number().int().min(1).max(RELEASE_CAP_CEILING.scope).default(RELEASE_CAPS.scope),
      })
      .strict()
      .default({ ...RELEASE_CAPS }),
    endpoints: z
      .array(Endpoint)
      .max(10)
      .refine((list) => new Set(list.map((endpoint) => endpoint.id)).size === list.length, { message: "names an endpoint id twice" }),
  })
  .strict();
export type ReleaseBlock = z.infer<typeof ReleaseBlock>;

export const HolderConfig = z
  .object({
    // The instance name of groundnote.json: it names a directory under `pins/`, so no `/` and no `..`.
    instance: ScopeName,
    holder: HolderId,
    kind: z.literal("always-on"),
    host: z.object({ url: HostUrl, channel_spki_sha256: Sha256 }).strict(),
    auth_key: AbsolutePath,
    signing_key: AbsolutePath,
    ssh_keygen: AbsolutePath,
    // The holder's `age-plugin-se` identity file and the binaries that decrypt with it (16.14 4e-2).
    identity: AbsolutePath,
    age: z.object({ bin: AbsolutePath, plugin: AbsolutePath }).strict(),
    state_dir: AbsolutePath,
    // `fail_url`: the dead-man check's fail endpoint, pinged instead while verification is off (16.14 4e-2).
    heartbeat: z.object({ deadman_url: HttpsUrl, fail_url: HttpsUrl.optional() }).strict(),
    notifier_url: HttpsUrl,
    // The integrity gate of 16.16 4f-1e-2, off unless `true`: the host answers a holder without `sealed.integrity`
    // with `503 absent`, which stops it (S4), so the person turns it on once the host reports (decided by the orchestrator, 2026-11-15).
    integrity_gate: z.boolean().optional(),
    // The listener of the direct path signer tool → holder on one private interface (16.9, 16.14 4h); without it the
    // holder takes revocations only from the host's relay.
    direct: z.object({ listen: DirectListen }).strict().optional(),
    // Release on this holder (16.18 4i-2, b2): without the block the holder decides no release.
    release: ReleaseBlock.optional(),
  })
  .strict()
  .superRefine((config, ctx) => {
    // b3 of 16.18: no release without the integrity gate, so `integrityGate()` never answers `off` for a release.
    if (config.release !== undefined && config.integrity_gate !== true) ctx.addIssue({ code: "custom", path: ["release"], message: "needs integrity_gate: true" });
  });
export type HolderConfig = z.infer<typeof HolderConfig>;

/** Reads and checks the holder's file; a refusal names the paths of the wrong keys, never their values (a URL may hold a token). */
export function loadHolderConfig(path: string): HolderConfig {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    if (error instanceof SyntaxError) throw new HolderError("sealed-holder-config-invalid", `${path} is not JSON`);
    if (error instanceof Error && "code" in error) throw new HolderError("sealed-holder-config-invalid", `${path} cannot be read (${String(error.code)})`);
    throw error;
  }
  const parsed = HolderConfig.safeParse(raw);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((issue) => `${issue.path.map(String).join(".") || "(file)"}: ${issue.message}`);
    throw new HolderError("sealed-holder-config-invalid", `${path}: ${issues.join("; ")}`);
  }
  return parsed.data;
}

/** Host and port of the channel from `host.url`, the brackets of an IPv6 literal removed. */
export function channelAddress(config: HolderConfig): { host: string; port: number } {
  const url = new URL(config.host.url);
  return { host: url.hostname.replace(/^\[(.*)\]$/, "$1"), port: url.port === "" ? 443 : Number(url.port) };
}
