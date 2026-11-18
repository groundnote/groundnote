import { BlockList, isIP } from "node:net";
import { posix } from "node:path";
import { z } from "zod";
import { EntityType } from "../graph/config.js";
import { ScopeName } from "./scope-name.js";

/**
 * The `sealed` block of `groundnote.json` (architecture.md §16.3, D421), with the keys PR 2b needs: the tier of each
 * scope, the form, floor and `valid_until` of each kind, the entity types a subject may have (PR 3b) and the body limit of a
 * document (PR 3d). The host's `ssh-keygen` is the image path and has no key (D420, D421).
 * Without the block nothing is sealed, no scope has a tier and every `sealed` route answers `sealed-off`. Detection stays
 * `off` until PR 9 brings a detector.
 */

/** The kind of a sealed entry: a key of `sealed.kinds`, named in envelopes and in the strict chain's `kind_floors`. */
export const SealedKind = z.string().regex(/^[a-z][a-z0-9-]{1,39}$/);
/** The key of `sealed.purposes` (16.3, admitted with its reader in 4b); a signed operation names one (16.8). */
export const PurposeCode = z.string().regex(/^[a-z][a-z0-9-]{1,39}$/);

const SealedScope = z
  .object({
    tier: z.enum(["standard", "strict"]).meta({
      description: "Which recipient chains the scope has: `strict` only the strict chain, `standard` also the standard chain with one always-on holder.",
    }),
    detection: z.literal("off").default("off").meta({ description: "Detection of sealed values at intake; only `off` until detectors are built." }),
  })
  .strict();

const SealedKindConfig = z
  .object({
    form: z.enum(["value", "document"]).meta({
      description: "`value` for a short value such as a tax ID, `document` for a file such as an ID card scan; a `document` kind needs `min_tier: \"strict\"`.",
    }),
    min_tier: z.literal("strict").optional().meta({
      description:
        "`strict` keeps the kind off the standard chain in every scope; drafts of the strict chain carry it as `kind_floors`. Required for a `document` kind.",
    }),
    valid_until: z.boolean().optional().meta({ description: "`true` lets an entry of the kind carry a `valid_until` day, such as the expiry of an ID card." }),
  })
  .strict()
  .superRefine((kind, ctx) => {
    // A document never goes to the standard chain, so the floor (O5) is the signed `kind_floors` the holders enforce (16.13 3d).
    if (kind.form === "document" && kind.min_tier !== "strict") ctx.addIssue({ code: "custom", path: ["min_tier"], message: "a `document` kind needs `min_tier: \"strict\"`" });
  });

const SealedPurpose = z
  .object({
    basis: z.enum(["art-6-1-b", "art-6-1-c", "art-6-1-f", "art-2-2-c"]).meta({ description: "The legal basis of the purpose under the GDPR." }),
    scopes: z.array(ScopeName).optional().meta({ description: "Scopes the purpose may be used in; every scope under `sealed.scopes` unless set." }),
  })
  .strict();

/**
 * The ceiling of `release.operation_max_days`: the bound signer tool and holder hold themselves (`OPERATION_MAX_DAYS` of
 * `src/sealed/operation.ts`, D427). Repeated here because the config may not import `src/sealed`; a test ties both.
 */
export const OPERATION_MAX_DAYS_CEILING = 7;
/** The default and the ceiling of `release.auto_wait_s`: how long a release request waits for the holder's outcome (16.17 4g-2). */
export const AUTO_WAIT_S_DEFAULT = 20;
export const AUTO_WAIT_S_CEILING = 30;
/** The default and the ceiling of `release.delivery_ttl_s`: how long the host holds a `caller` value for its grant (16.17 4g-4). */
export const CALLER_TTL_S_DEFAULT = 30;
export const CALLER_TTL_S_CEILING = 120;

const SealedRelease = z
  .object({
    operation_max_days: z
      .number()
      .int()
      .min(1)
      .max(OPERATION_MAX_DAYS_CEILING)
      .default(OPERATION_MAX_DAYS_CEILING)
      .meta({ description: "Days an operation may run after it was drafted and after its signer's clock; only lowers the bound of 7 days the signer tool and the holders hold." }),
    auto_wait_s: z
      .number()
      .int()
      .min(0)
      .max(AUTO_WAIT_S_CEILING)
      .default(AUTO_WAIT_S_DEFAULT)
      .meta({ description: "Seconds a release request waits for the key holder's outcome before it answers `202 release-pending`; 0 answers at once. 20 unless set, never more than 30." }),
    delivery_ttl_s: z
      .number()
      .int()
      .min(1)
      .max(CALLER_TTL_S_CEILING)
      .default(CALLER_TTL_S_DEFAULT)
      .meta({ description: "Seconds the host holds a value released to the sink `caller` in memory for the requesting grant's one fetch; then it is zeroed. 30 unless set, never more than 120." }),
  })
  .strict();

const PRIVATE = new BlockList();
PRIVATE.addSubnet("127.0.0.0", 8, "ipv4");
PRIVATE.addSubnet("10.0.0.0", 8, "ipv4");
PRIVATE.addSubnet("172.16.0.0", 12, "ipv4");
PRIVATE.addSubnet("192.168.0.0", 16, "ipv4");
PRIVATE.addSubnet("100.64.0.0", 10, "ipv4");
PRIVATE.addAddress("::1", "ipv6");
PRIVATE.addSubnet("fc00::", 7, "ipv6");

/** The key-holder channel binds only a literal address of a private interface: loopback, RFC 1918, 100.64.0.0/10, fc00::/7 (16.14 4d-1). */
export function privateListenAddress(host: string): boolean {
  const family = isIP(host);
  if (family === 0) return false;
  return PRIVATE.check(host, family === 4 ? "ipv4" : "ipv6");
}

const SealedChannel = z
  .object({
    listen: z
      .object({
        host: z.string().refine(privateListenAddress, { message: "must be a literal address of a private interface: loopback, RFC 1918, 100.64.0.0/10 or fc00::/7" }).meta({
          description: "Address the key-holder channel binds: loopback, RFC 1918, 100.64.0.0/10 or fc00::/7; any other address is refused. Under Docker publish the port on this private address only.",
        }),
        port: z.number().int().min(1).max(65535).meta({ description: "TCP port of the key-holder channel (HTTPS)." }),
      })
      .strict()
      .meta({ description: "Where the key-holder channel listens; it opens only with the TLS key of `groundnote keyholder channel init`." }),
  })
  .strict();

/** An absolute, normalized path inside the container, without a trailing slash, never the root: what `/proc/self/mountinfo` names. */
function containerDir(path: string): boolean {
  return posix.isAbsolute(path) && posix.normalize(path) === path && path !== "/" && !path.endsWith("/");
}

const SealedIntegrity = z
  .object({
    report_dir: z.string().refine(containerDir, { message: "must be an absolute, normalized path inside the container, without a trailing slash and not `/`" }).meta({
      description:
        "Directory inside the container that holds the reporter's `report.json`, mounted read-only (`-v <dir>:<dir>:ro`); the service reads the report from it at each request and refuses it unless the directory is a read-only mount and the file belongs to root.",
    }),
  })
  .strict();

/** The default and the ceiling of `max_document_bytes`: the memory one request may hold, base64 and envelope aside (16.13 3d). */
export const MAX_DOCUMENT_BYTES = 20 * 1024 * 1024;

export const SealedConfig = z
  .object({
    scopes: z.record(ScopeName, SealedScope).meta({ description: "Scopes with sealed entries and their tier; a scope not listed has none." }),
    kinds: z.record(SealedKind, SealedKindConfig).meta({ description: "Kinds of sealed entries by name, such as `tax-id`, with their form and floor." }),
    subject_types: z
      .array(EntityType)
      .min(1)
      .default(["person", "organisation"])
      .meta({ description: "Entity types a sealed entry may name as its subject; `person` and `organisation` unless set." }),
    max_document_bytes: z
      .number()
      .int()
      .min(1)
      .max(MAX_DOCUMENT_BYTES)
      .default(MAX_DOCUMENT_BYTES)
      .meta({
        description: "Largest document in bytes on `POST /v1/sealed`; its multipart body may be 16 KiB larger, a JSON value keeps 256 KiB. 20 MiB unless set, never more.",
      }),
    purposes: z
      .record(PurposeCode, SealedPurpose)
      .default({})
      .meta({ description: "Purposes an operation may name, by code, such as `tax-filing`; an operation with a code not listed is refused. None unless set." }),
    release: SealedRelease.default({ operation_max_days: OPERATION_MAX_DAYS_CEILING, auto_wait_s: AUTO_WAIT_S_DEFAULT, delivery_ttl_s: CALLER_TTL_S_DEFAULT }).meta({ description: "Bounds of releases under signed operations." }),
    channel: SealedChannel.optional().meta({ description: "The key-holder channel on a private interface (HTTPS, holders pin its key); closed unless set." }),
    integrity: SealedIntegrity.optional().meta({
      description: "The host's integrity report, written by the root-owned reporter on the host (architecture.md §16.16); not read unless set, and doctor fails while `channel` is set without it.",
    }),
  })
  .strict();
export type SealedConfig = z.infer<typeof SealedConfig>;

/** Every scope under `sealed.scopes` must be one of `scopes`. */
export function checkSealed(config: { scopes: readonly { name: string }[]; sealed?: SealedConfig | undefined }, ctx: z.core.$RefinementCtx): void {
  for (const scope of Object.keys(config.sealed?.scopes ?? {})) {
    if (config.scopes.some((s) => s.name === scope)) continue;
    ctx.addIssue({ code: "custom", path: ["sealed", "scopes", scope], message: "names no scope of `scopes`" });
  }
}

/** The scope is under `sealed.scopes`; without the block no scope is. */
export function isSealedScope(sealed: SealedConfig | undefined, scope: string): boolean {
  return sealed !== undefined && Object.hasOwn(sealed.scopes, scope);
}
