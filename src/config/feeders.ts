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
    id: FeederId,
    kind: z.literal("jamie"),
    key_scope: z.enum(["me", "workspace"]),
    routes: z.array(z.object({ tag: z.string().min(1).max(200), scope: z.string() }).strict()).max(200).default([]),
    default_scope: z.string().optional(),
    link_template: z.string().refine(isLinkTemplate, { message: "feeder-link-template-invalid" }).optional(),
  })
  .strict();

const GraphMailbox = z
  .object({
    address: Address,
    scope: z.string(),
    folders: z.array(z.enum(["inbox", "sentitems"])).min(1).max(2),
    chats: z.boolean().default(false),
  })
  .strict();

const GraphFeeder = z
  .object({
    id: FeederId,
    kind: z.literal("graph"),
    tenant_id: z.uuid(),
    client_id: z.uuid(),
    mailboxes: z.array(GraphMailbox).min(1).max(100),
  })
  .strict();

export const FeedersConfig = z.array(z.discriminatedUnion("kind", [JamieFeeder, GraphFeeder])).max(20);
export type FeedersConfig = z.infer<typeof FeedersConfig>;
export type FeederConfig = FeedersConfig[number];
export type JamieFeederConfig = Extract<FeederConfig, { kind: "jamie" }>;
export type GraphFeederConfig = Extract<FeederConfig, { kind: "graph" }>;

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
    else checkGraph(feeder, path, owner, known, mailboxes, ctx);
  });
}

export interface JamieSecrets {
  kind: "jamie";
  apiKey: string;
  webhookSecret: string;
}

export interface GraphSecrets {
  kind: "graph";
  clientSecret: string;
  clientState: string;
}

/** The secrets of every configured feeder, by feeder id; never logged. */
export type FeederSecrets = ReadonlyMap<string, JamieSecrets | GraphSecrets>;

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

/** Reads and checks the secrets of docs/feeders.md §4; a missing, short or reused one refuses the start. */
/** The variables a feeder needs; for `doctor`, which only asks whether they are set. */
export function feederSecretNames(feeder: { id: string; kind: "jamie" | "graph" }): string[] {
  const suffixes = feeder.kind === "jamie" ? ["API_KEY", "WEBHOOK_SECRET"] : ["CLIENT_SECRET", "CLIENT_STATE"];
  return suffixes.map((suffix) => secretName(feeder.id, suffix));
}

export function feederSecrets(config: { feeders: FeedersConfig }, env: Readonly<Record<string, string | undefined>>): FeederSecrets {
  const secrets = new Map<string, JamieSecrets | GraphSecrets>();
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
    const clientSecret = read(feeder.id, "CLIENT_SECRET");
    const clientState = read(feeder.id, "CLIENT_STATE");
    if (clientState.length < CLIENT_STATE_LENGTH.min || clientState.length > CLIENT_STATE_LENGTH.max) {
      throw new StartupError("feeder-secret-too-short", `${secretName(feeder.id, "CLIENT_STATE")} must be ${String(CLIENT_STATE_LENGTH.min)} to ${String(CLIENT_STATE_LENGTH.max)} characters`);
    }
    secrets.set(feeder.id, { kind: "graph", clientSecret, clientState });
  }
  refuseReuse(env, named);
  return secrets;
}
