import { createPrivateKey, createHash, X509Certificate, type KeyObject } from "node:crypto";
import { z } from "zod";
import { Address } from "./approval.js";
import { StartupError } from "./errors.js";

/**
 * Feeders of an instance (docs/feeders.md §4): who delivers sources into which scope. Secrets are read
 * from the environment only, and a refusal names the variable, never its value.
 */

const FeederId = z.string().regex(/^[a-z][a-z0-9-]{0,38}[a-z0-9]$/);

/** `https`, with `{id}` outside the host, so the meeting id can never choose where a link points. */
function isLinkTemplate(template: string): boolean {
  if (!template.includes("{id}")) return false;
  const [a, b] = [template.replaceAll("{id}", "a"), template.replaceAll("{id}", "b")];
  if (!URL.canParse(a) || !URL.canParse(b)) return false;
  const url = new URL(a);
  return url.protocol === "https:" && url.host === new URL(b).host;
}

const JamieFeeder = z
  .object({
    id: FeederId.meta({ description: "Unique id of the feeder; names its secrets as `GROUNDNOTE_FEEDER_<ID>_…` (upper case, `-` → `_`)." }),
    kind: z.literal("jamie").meta({ description: "Meetings from Jamie, delivered by webhook." }),
    key_scope: z.enum(["me", "workspace"]).meta({
      description: "Scope of the Jamie API key: `me` for your own meetings, `workspace` (admin) for everyone's; must match the key.",
    }),
    routes: z
      .array(
        z
          .object({
            tag: z.string().min(1).max(200).meta({ description: "Jamie tag of a meeting." }),
            scope: z.string().meta({ description: "Configured scope that meetings with this tag go to." }),
          })
          .strict(),
      )
      .max(200)
      .default([])
      .meta({ description: "Which tag sends a meeting into which scope; a meeting matching several scopes is stored nowhere (`unrouted`)." }),
    default_scope: z.string().optional().meta({ description: "Scope for meetings without a matching tag; without it they stay `unrouted`." }),
    link_template: z
      .string()
      .refine(isLinkTemplate, { message: "feeder-link-template-invalid" })
      .optional()
      .meta({ description: "`https` link to a meeting with `{id}` outside the host; without it a meeting source has no link." }),
  })
  .strict();

const GraphMailbox = z
  .object({
    address: Address.meta({ description: "Address of the mailbox, lower case." }),
    scope: z.string().meta({ description: "Configured scope the mail of this mailbox goes to." }),
    folders: z.array(z.enum(["inbox", "sentitems"])).min(1).max(2).meta({ description: "Mail folders read." }),
    chats: z.boolean().default(false).meta({ description: "`true` also reads the Teams chats of this mailbox's user." }),
  })
  .strict();

const GraphFeeder = z
  .object({
    id: FeederId.meta({ description: "Unique id of the feeder; names its secrets as `GROUNDNOTE_FEEDER_<ID>_…` (upper case, `-` → `_`)." }),
    kind: z.literal("graph").meta({ description: "Mailboxes of a Microsoft 365 tenant over an app of its own, with webhooks (docs/m365.md, way 1)." }),
    tenant_id: z.uuid().meta({ description: "Microsoft Entra tenant id." }),
    client_id: z.uuid().meta({ description: "Application (client) id of the app; it proves itself with `CLIENT_SECRET` or `CLIENT_CERTIFICATE`." }),
    mailboxes: z.array(GraphMailbox).min(1).max(100).meta({ description: "Mailboxes read and the scope of each; a mailbox may appear only once." }),
  })
  .strict();

/**
 * Way 2 of docs/m365.md: one person's own mailbox over an app the company already has, signed in once by
 * device code (`feeders login <id>`). Polls with delta queries; no webhook, so no `public_url` needed.
 */
const GraphDelegatedFeeder = z
  .object({
    id: FeederId.meta({ description: "Unique id of the feeder; names its secrets as `GROUNDNOTE_FEEDER_<ID>_…` (upper case, `-` → `_`)." }),
    kind: z.literal("graph-delegated").meta({
      description: "One person's own Microsoft 365 mailbox, signed in once with `groundnote feeders login <id>` (docs/m365.md, way 2).",
    }),
    tenant_id: z.uuid().meta({ description: "Microsoft Entra tenant id." }),
    client_id: z.uuid().meta({ description: "Application (client) id of an app the company already has." }),
    mailbox: Address.meta({ description: "Address of the signed-in person's mailbox, lower case." }),
    scope: z.string().meta({ description: "Configured scope the mail goes to." }),
    folders: z
      .array(z.enum(["inbox", "sentitems"]))
      .min(1)
      .max(2)
      .default(["inbox", "sentitems"])
      .meta({ description: "Mail folders read." }),
    chats: z.boolean().default(false).meta({ description: "`true` also reads the person's Teams chats." }),
    poll_minutes: z.number().int().min(1).max(1440).default(15).meta({ description: "Minutes between two polls of the mailbox." }),
  })
  .strict();

/** A Gmail label id: system labels are upper case (`INBOX`, `SENT`), user labels `Label_<n>`. */
const GmailLabel = z.string().regex(/^(?:[A-Z_]{2,40}|Label_[0-9]{1,20})$/);

/** One mailbox over the Gmail API, `gmail.readonly` only (docs/memory.md §8, §11). */
const GmailFeeder = z
  .object({
    id: FeederId.meta({ description: "Unique id of the feeder; names its secrets as `GROUNDNOTE_FEEDER_<ID>_…` (upper case, `-` → `_`)." }),
    kind: z.literal("gmail").meta({ description: "One mailbox over the Gmail API with `gmail.readonly` only." }),
    mailbox: Address.meta({ description: "Address of the Gmail mailbox, lower case." }),
    scope: z.string().meta({ description: "Configured scope the mail goes to." }),
    labels: z
      .array(GmailLabel)
      .min(1)
      .max(10)
      .default(["INBOX", "SENT"])
      .meta({ description: "Label ids read: system labels in upper case (`INBOX`, `SENT`), user labels as `Label_<n>`." }),
    client_id: z.string().regex(/^[0-9A-Za-z._-]{10,200}\.apps\.googleusercontent\.com$/).meta({
      description: "OAuth client id of the installed app; its secret and the refresh token come from the environment.",
    }),
    topic: z
      .string()
      .regex(/^projects\/[a-z][a-z0-9-]{4,28}[a-z0-9]\/topics\/[A-Za-z][A-Za-z0-9._~%+-]{2,254}$/)
      .optional()
      .meta({ description: "Pub/Sub topic `projects/<p>/topics/<t>` that `users.watch` publishes to; without it the feeder only polls." }),
    push_service_account: Address.optional().meta({ description: "Service account that signs the push of the subscription (OIDC); required with `topic`." }),
    poll_minutes: z.number().int().min(1).max(1440).default(15).meta({ description: "Minutes between two polls of the mailbox." }),
  })
  .strict();

/** Loopback only: the Bridge listens there, and a password must never cross a network (docs/memory.md §11). */
const LOOPBACK_HOSTS = ["127.0.0.1", "::1", "localhost"] as const;

/** Proton over the Proton Mail Bridge: `EXAMINE` and `BODY.PEEK` only (docs/memory.md §8). */
const ImapFeeder = z
  .object({
    id: FeederId.meta({ description: "Unique id of the feeder; names its secrets as `GROUNDNOTE_FEEDER_<ID>_…` (upper case, `-` → `_`)." }),
    kind: z.literal("imap").meta({ description: "Proton Mail over the Proton Mail Bridge, read-only (`EXAMINE`, `BODY.PEEK`)." }),
    mailbox: Address.meta({ description: "Address of the Proton mailbox, lower case." }),
    host: z.enum(LOOPBACK_HOSTS).default("127.0.0.1").meta({ description: "Loopback host the Bridge listens on; a password never crosses a network." }),
    port: z.number().int().min(1).max(65535).default(1143).meta({ description: "IMAP port of the Bridge." }),
    tls: z.enum(["starttls", "none"]).default("starttls").meta({
      description: "`starttls` with the Bridge's own certificate; `none` only for a loopback test server.",
    }),
    username: z.string().min(1).max(320).meta({ description: "IMAP user name the Bridge shows; the password comes from the environment." }),
    folders: z
      .array(
        z
          .object({
            path: z.string().min(1).max(200).meta({ description: "IMAP folder path." }),
            scope: z.string().meta({ description: "Configured scope the mail of this folder goes to." }),
            role: z.enum(["received", "sent"]).default("received").meta({
              description: "`sent` for the folder of mail sent from this mailbox, the signal of the trust ground `operator-self`; otherwise `received`.",
            }),
          })
          .strict(),
      )
      .min(1)
      .max(20)
      .meta({ description: "Folders read and the scope of each." }),
    poll_minutes: z.number().int().min(1).max(1440).default(5).meta({ description: "Minutes between two polls of the mailbox." }),
  })
  .strict();

/** `https`, or `http` to a loopback host: a token is sent with every call. */
function isServiceUrl(text: string): boolean {
  if (!URL.canParse(text)) return false;
  const url = new URL(text);
  if (url.username !== "" || url.password !== "" || url.search !== "" || url.hash !== "") return false;
  return url.protocol === "https:" || (url.protocol === "http:" && ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname));
}

/** Text of scanned documents from Paperless-ngx, for attachments that carry `external: paperless:<n>` (docs/memory.md §12). */
const PaperlessFeeder = z
  .object({
    id: FeederId.meta({ description: "Unique id of the feeder; names its secrets as `GROUNDNOTE_FEEDER_<ID>_…` (upper case, `-` → `_`)." }),
    kind: z.literal("paperless").meta({
      description: "Texts of scanned documents from Paperless-ngx, for attachments that carry `external: paperless:<n>`.",
    }),
    base_url: z.string().refine(isServiceUrl, { message: "feeder-base-url-invalid" }).meta({
      description: "Paperless-ngx URL: `https`, or `http` to a loopback host, without credentials, query or fragment.",
    }),
    scopes: z.array(z.string()).min(1).max(100).meta({ description: "Configured scopes whose attachments may get texts from Paperless." }),
    /**
     * The token sees every document, so any other caller naming an id could pull a text into a scope it
     * reads; for them nothing is fetched.
     */
    grants: z.array(z.string().regex(/^service:\d{1,9}$/)).min(1).max(20).meta({
      description: "Service grants (`service:<n>`) allowed to name a Paperless document; for any other caller nothing is fetched.",
    }),
  })
  .strict();

export const FeedersConfig = z.array(z.discriminatedUnion("kind", [JamieFeeder, GraphFeeder, GraphDelegatedFeeder, GmailFeeder, ImapFeeder, PaperlessFeeder])).max(20);
export type FeedersConfig = z.infer<typeof FeedersConfig>;
export type FeederConfig = FeedersConfig[number];
export type JamieFeederConfig = Extract<FeederConfig, { kind: "jamie" }>;
export type GraphFeederConfig = Extract<FeederConfig, { kind: "graph" }>;
export type GraphDelegatedFeederConfig = Extract<FeederConfig, { kind: "graph-delegated" }>;
export type GmailFeederConfig = Extract<FeederConfig, { kind: "gmail" }>;
export type ImapFeederConfig = Extract<FeederConfig, { kind: "imap" }>;
export type PaperlessFeederConfig = Extract<FeederConfig, { kind: "paperless" }>;
/** The feeders `feederWorker` runs and `/ops/feeders` reports; the others have runners of their own. */
export type ProviderFeederConfig = JamieFeederConfig | GraphFeederConfig;
export function isProviderFeeder(feeder: FeederConfig): feeder is ProviderFeederConfig {
  return feeder.kind === "jamie" || feeder.kind === "graph";
}

interface FeedersOwner {
  feeders: FeedersConfig;
  scopes: readonly { name: string }[];
  public_url: string;
}

function checkJamie(feeder: JamieFeederConfig, path: (string | number)[], known: ReadonlySet<string>, ctx: z.RefinementCtx): void {
  if (feeder.routes.length === 0 && feeder.default_scope === undefined) ctx.addIssue({ code: "custom", path, message: "feeder-no-route" });
  if (feeder.default_scope !== undefined && !known.has(feeder.default_scope)) {
    ctx.addIssue({ code: "custom", path: [...path, "default_scope"], message: "feeder-scope-unknown" });
  }
  const tags = new Set<string>();
  feeder.routes.forEach((route, r) => {
    const routePath = [...path, "routes", r];
    if (!known.has(route.scope)) ctx.addIssue({ code: "custom", path: [...routePath, "scope"], message: "feeder-scope-unknown" });
    const tag = route.tag.normalize("NFC");
    if (tags.has(tag)) ctx.addIssue({ code: "custom", path: [...routePath, "tag"], message: "feeder-tag-duplicate" });
    tags.add(tag);
  });
}

function checkGraph(feeder: GraphFeederConfig, path: (string | number)[], owner: FeedersOwner, known: ReadonlySet<string>, mailboxes: Set<string>, ctx: z.RefinementCtx): void {
  if (!owner.public_url.startsWith("https:")) ctx.addIssue({ code: "custom", path, message: "feeder-public-url-not-https" });
  feeder.mailboxes.forEach((mailbox, m) => {
    const mailboxPath = [...path, "mailboxes", m];
    if (!known.has(mailbox.scope)) ctx.addIssue({ code: "custom", path: [...mailboxPath, "scope"], message: "feeder-scope-unknown" });
    if (mailboxes.has(mailbox.address)) ctx.addIssue({ code: "custom", path: [...mailboxPath, "address"], message: "feeder-mailbox-duplicate" });
    mailboxes.add(mailbox.address);
  });
}

function checkMemoryFeeder(feeder: GmailFeederConfig | GraphDelegatedFeederConfig | ImapFeederConfig | PaperlessFeederConfig, path: (string | number)[], known: ReadonlySet<string>, mailboxes: Set<string>, ctx: z.RefinementCtx): void {
  const single = feeder.kind === "gmail" || feeder.kind === "graph-delegated";
  const scopes = single ? [feeder.scope] : feeder.kind === "imap" ? feeder.folders.map((f) => f.scope) : feeder.scopes;
  scopes.forEach((scope, i) => {
    const where = single ? [...path, "scope"] : feeder.kind === "imap" ? [...path, "folders", i, "scope"] : [...path, "scopes", i];
    if (!known.has(scope)) ctx.addIssue({ code: "custom", path: where, message: "feeder-scope-unknown" });
  });
  if (feeder.kind === "paperless") {
    if (new Set(feeder.scopes).size !== feeder.scopes.length) ctx.addIssue({ code: "custom", path: [...path, "scopes"], message: "feeder-scope-duplicate" });
    return;
  }
  // One reader per mailbox (docs/memory.md §8): a second feeder on the same address would store each mail twice.
  if (mailboxes.has(feeder.mailbox)) ctx.addIssue({ code: "custom", path: [...path, "mailbox"], message: "feeder-mailbox-duplicate" });
  mailboxes.add(feeder.mailbox);
  if (feeder.kind === "gmail" && (feeder.topic === undefined) !== (feeder.push_service_account === undefined)) {
    ctx.addIssue({ code: "custom", path: [...path, "push_service_account"], message: "feeder-push-incomplete" });
  }
  if (feeder.kind === "imap" && new Set(feeder.folders.map((f) => f.path)).size !== feeder.folders.length) {
    ctx.addIssue({ code: "custom", path: [...path, "folders"], message: "feeder-folder-duplicate" });
  }
  // INBOX is where foreign mail arrives (RFC 3501 §5.1): never the sent folder of a trust sighting (architecture.md §17.3).
  if (feeder.kind === "imap") {
    feeder.folders.forEach((folder, f) => {
      if (folder.role === "sent" && folder.path.toUpperCase() === "INBOX") ctx.addIssue({ code: "custom", path: [...path, "folders", f, "role"], message: "feeder-sent-folder-inbox" });
    });
  }
}

/** The start refusals of docs/feeders.md §4, each with its config path. */
export function checkFeeders(owner: FeedersOwner, ctx: z.RefinementCtx): void {
  const known = new Set(owner.scopes.map((s) => s.name));
  const ids = new Set<string>();
  const mailboxes = new Set<string>();
  owner.feeders.forEach((feeder, i) => {
    const path = ["feeders", i];
    if (ids.has(feeder.id)) ctx.addIssue({ code: "custom", path: [...path, "id"], message: "feeder-id-duplicate" });
    ids.add(feeder.id);
    if (feeder.kind === "jamie") checkJamie(feeder, path, known, ctx);
    else if (feeder.kind === "graph") checkGraph(feeder, path, owner, known, mailboxes, ctx);
    else checkMemoryFeeder(feeder, path, known, mailboxes, ctx);
  });
}

export interface JamieSecrets {
  kind: "jamie";
  apiKey: string;
  webhookSecret: string;
}

/** How a `graph` feeder's app proves itself: a client secret or a certificate (recommended, docs/m365.md). */
export type GraphCredential = { kind: "secret"; secret: string } | { kind: "certificate"; privateKey: KeyObject; x5tS256: string };

export interface GraphSecrets {
  kind: "graph";
  credential: GraphCredential;
  clientState: string;
}

export interface GmailSecrets {
  kind: "gmail";
  clientSecret: string;
  refreshToken: string;
}

export interface ImapSecrets {
  kind: "imap";
  password: string;
}

export interface PaperlessSecrets {
  kind: "paperless";
  apiToken: string;
}

export type AnyFeederSecrets = JamieSecrets | GraphSecrets | GmailSecrets | ImapSecrets | PaperlessSecrets;

/**
 * A `CLIENT_CERTIFICATE` value: base64 of one PEM file with the private key and the certificate, as
 * `scripts/m365/setup-app.sh` prints it. Refused when either part is missing or they do not belong together;
 * the message never shows the value.
 */
function certificateOf(name: string, value: string): GraphCredential {
  const pem = Buffer.from(value, "base64").toString("utf8");
  try {
    const privateKey = createPrivateKey(pem);
    // The client assertion is PS256, which needs an RSA key.
    if (privateKey.asymmetricKeyType !== "rsa") throw new Error("not rsa");
    const certificate = new X509Certificate(pem);
    if (!certificate.checkPrivateKey(privateKey)) throw new Error("mismatch");
    const x5tS256 = createHash("sha256").update(certificate.raw).digest().toString("base64url");
    return { kind: "certificate", privateKey, x5tS256 };
  } catch {
    throw new StartupError("feeder-secret-invalid", `${name} must be base64 of one PEM with an RSA private key and its certificate`);
  }
}

/** The secrets of every configured feeder, by feeder id; never logged. */
export type FeederSecrets = ReadonlyMap<string, AnyFeederSecrets>;

const MIN_WEBHOOK_SECRET = 16;
/** Graph's limits for `clientState`. */
const CLIENT_STATE_LENGTH = { min: 32, max: 128 };
/** The service's own secrets: a feeder's must differ from them as well. */
const SERVICE_SECRETS = ["GROUNDNOTE_OPS_TOKEN", "GROUNDNOTE_SESSION_SECRET"];

function secretName(id: string, suffix: string): string {
  return `GROUNDNOTE_FEEDER_${id.toUpperCase().replaceAll("-", "_")}_${suffix}`;
}

function required(env: Readonly<Record<string, string | undefined>>, name: string): string {
  const value = env[name];
  if (value === undefined || value === "") throw new StartupError("feeder-secret-missing", `${name} is required`);
  return value;
}

function refuseReuse(env: Readonly<Record<string, string | undefined>>, secrets: readonly (readonly [string, string])[]): void {
  const seen = new Map<string, string>();
  for (const name of SERVICE_SECRETS) {
    const value = env[name];
    if (value !== undefined && value !== "") seen.set(value, name);
  }
  for (const [name, value] of secrets) {
    const other = seen.get(value);
    if (other !== undefined) throw new StartupError("feeder-secret-reused", `${name} must differ from ${other}`);
    seen.set(value, name);
  }
}

const SECRET_SUFFIXES: Readonly<Record<FeederConfig["kind"], readonly string[]>> = {
  jamie: ["API_KEY", "WEBHOOK_SECRET"],
  // CLIENT_SECRET or CLIENT_CERTIFICATE: `missingFeederSecrets` checks the pair.
  graph: ["CLIENT_STATE"],
  "graph-delegated": [],
  gmail: ["CLIENT_SECRET", "REFRESH_TOKEN"],
  imap: ["PASSWORD"],
  paperless: ["API_TOKEN"],
};

/** The variables a feeder needs; for `doctor`, which only asks whether they are set. */
export function feederSecretNames(feeder: Pick<FeederConfig, "id" | "kind">): string[] {
  return SECRET_SUFFIXES[feeder.kind].map((suffix) => secretName(feeder.id, suffix));
}

/** A `graph` feeder proves itself by secret or certificate. */
function graphCredentialNames(id: string): { secret: string; certificate: string } {
  return { secret: secretName(id, "CLIENT_SECRET"), certificate: secretName(id, "CLIENT_CERTIFICATE") };
}

/** For `doctor`: the names of required variables that are not set; a `graph` feeder needs its secret or its certificate. */
export function missingFeederSecrets(feeders: readonly Pick<FeederConfig, "id" | "kind">[], env: Readonly<Record<string, string | undefined>>): string[] {
  const unset = (name: string): boolean => (env[name] ?? "") === "";
  return feeders.flatMap((feeder) => {
    const missing = feederSecretNames(feeder).filter(unset);
    if (feeder.kind !== "graph") return missing;
    const names = graphCredentialNames(feeder.id);
    return unset(names.secret) && unset(names.certificate) ? [`${names.secret} or ${names.certificate}`, ...missing] : missing;
  });
}

/** Exactly one of `CLIENT_SECRET` and `CLIENT_CERTIFICATE`: two would leave open which one the app proves itself with. */
function graphCredential(env: Readonly<Record<string, string | undefined>>, id: string, named: (readonly [string, string])[]): GraphCredential {
  const names = graphCredentialNames(id);
  const secret = env[names.secret] ?? "";
  const certificate = env[names.certificate] ?? "";
  if (secret !== "" && certificate !== "") throw new StartupError("feeder-secret-ambiguous", `set ${names.secret} or ${names.certificate}, not both`);
  if (certificate !== "") {
    named.push([names.certificate, certificate]);
    return certificateOf(names.certificate, certificate);
  }
  if (secret === "") throw new StartupError("feeder-secret-missing", `${names.secret} or ${names.certificate} is required`);
  named.push([names.secret, secret]);
  return { kind: "secret", secret };
}

/** Reads and checks the secrets of docs/feeders.md §4; a missing, short or reused one refuses the start. */
export function feederSecrets(config: { feeders: FeedersConfig }, env: Readonly<Record<string, string | undefined>>): FeederSecrets {
  const secrets = new Map<string, AnyFeederSecrets>();
  const named: (readonly [string, string])[] = [];
  const read = (id: string, suffix: string): string => {
    const name = secretName(id, suffix);
    const value = required(env, name);
    named.push([name, value]);
    return value;
  };
  for (const feeder of config.feeders) {
    if (feeder.kind === "jamie") {
      const apiKey = read(feeder.id, "API_KEY");
      const webhookSecret = read(feeder.id, "WEBHOOK_SECRET");
      if (webhookSecret.length < MIN_WEBHOOK_SECRET) {
        throw new StartupError("feeder-secret-too-short", `${secretName(feeder.id, "WEBHOOK_SECRET")} must be at least ${String(MIN_WEBHOOK_SECRET)} characters`);
      }
      secrets.set(feeder.id, { kind: "jamie", apiKey, webhookSecret });
      continue;
    }
    if (feeder.kind === "gmail") {
      secrets.set(feeder.id, { kind: "gmail", clientSecret: read(feeder.id, "CLIENT_SECRET"), refreshToken: read(feeder.id, "REFRESH_TOKEN") });
      continue;
    }
    if (feeder.kind === "imap") {
      secrets.set(feeder.id, { kind: "imap", password: read(feeder.id, "PASSWORD") });
      continue;
    }
    if (feeder.kind === "paperless") {
      secrets.set(feeder.id, { kind: "paperless", apiToken: read(feeder.id, "API_TOKEN") });
      continue;
    }
    // Way 2 keeps its refresh token in the encrypted token file, never in the environment (docs/m365.md).
    if (feeder.kind === "graph-delegated") continue;
    const credential = graphCredential(env, feeder.id, named);
    const clientState = read(feeder.id, "CLIENT_STATE");
    if (clientState.length < CLIENT_STATE_LENGTH.min || clientState.length > CLIENT_STATE_LENGTH.max) {
      throw new StartupError("feeder-secret-too-short", `${secretName(feeder.id, "CLIENT_STATE")} must be ${String(CLIENT_STATE_LENGTH.min)} to ${String(CLIENT_STATE_LENGTH.max)} characters`);
    }
    secrets.set(feeder.id, { kind: "graph", credential, clientState });
  }
  refuseReuse(env, named);
  return secrets;
}
