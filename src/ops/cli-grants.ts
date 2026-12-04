import { parseArgs } from "node:util";
import { z } from "zod";
import { hasBearerFormat } from "../config/bearer-format.js";
import { ScopeName } from "../config/file.js";
import { AGENT_MAX_DAYS } from "../db/ops-store.js";
import { intFlag, JSON_FLAG, none, one, required } from "./cli-args.js";
import { failure } from "./cli-http.js";
import { CommandError, CommandUsageError, emit, EXIT, jsonLine, type CommandIo, type OpsCall, visible } from "./cli-io.js";
import { CLI_ROUTES, routeTarget, type RouteName, type RouteRequest } from "./cli-routes.js";
import { GrantList, type GrantOut } from "./schemas.js";

/** Ops commands over the ops socket (cli.md §5): `scope create`, `grants list|add|disable`. */

export type OpsHandler = (args: string[], io: CommandIo, ops: () => OpsCall) => Promise<number> | number;

/** One ops call of the route table; non-2xx is `CommandError` with the listener's error body. */
export async function callOps(ops: () => OpsCall, route: RouteName, request: RouteRequest & { body?: unknown } = {}): Promise<unknown> {
  const def = CLI_ROUTES[route];
  if (def.channel !== "ops") throw new Error(`${route} is not an ops route`);
  const reply = await ops()(def.method, routeTarget(route, request), request.body);
  if (reply.status < 200 || reply.status > 299) throw failure(reply.status, reply.body);
  return reply.body;
}

function scopeArg(value: string | undefined, flag: string): string {
  const parsed = ScopeName.safeParse(value);
  if (!parsed.success) throw new CommandUsageError(`a valid scope name is required (${flag})`);
  return parsed.data;
}

const Created = z.object({ id: z.string(), token: z.string().optional(), expires_at: z.iso.datetime().optional() });

const scopeCreate: OpsHandler = async (args, io, ops) => {
  const { values, positionals: rest } = parseArgs({ args, strict: true, allowPositionals: true, options: { ...JSON_FLAG } });
  const name = one(rest, "<name>");
  const body = await callOps(ops, "scopeCreate", { body: { name: scopeArg(name, "<name>") } });
  emit(io, values.json, body, () => {
    io.stderr(`created scope ${name}\n`);
  });
  return EXIT.ok;
};

interface GrantFlags {
  kind?: string | undefined;
  email?: string | undefined;
  scope?: string[] | undefined;
  rights?: string | undefined;
  label?: string | undefined;
  "access-common-name"?: string | undefined;
  "expires-in"?: string | undefined;
}

/** An agent always holds exactly `read` and always expires (architecture.md §5.4): no `--rights`, `--expires-in` 1 to 90. */
function agentBody(values: GrantFlags, base: Record<string, unknown>): Record<string, unknown> {
  if (values.rights !== undefined) throw new CommandUsageError("--rights is not for agents: an agent grant always holds read");
  if (values.email !== undefined) throw new CommandUsageError("--email is for persons");
  const days = intFlag(required(values["expires-in"], "--expires-in (for --kind agent)"), "--expires-in");
  if (days === undefined || days < 1 || days > AGENT_MAX_DAYS) throw new CommandUsageError(`--expires-in must be a whole number of days from 1 to ${String(AGENT_MAX_DAYS)}`);
  const cn = values["access-common-name"];
  return { kind: "agent", ...(cn === undefined ? { auth: "agent-bearer" } : { auth: "access-agent", common_name: cn }), ...base, expires_in_days: days };
}

export function grantBody(values: GrantFlags): Record<string, unknown> {
  const base = {
    scopes: (values.scope ?? []).map((s) => scopeArg(s, "--scope")),
    ...(values.label === undefined ? {} : { label: values.label }),
  };
  if (values.kind === "agent") return agentBody(values, base);
  if (values.kind !== "person" && values.kind !== "service") throw new CommandUsageError("--kind must be person, service or agent");
  if (values["expires-in"] !== undefined) throw new CommandUsageError("--expires-in is for agents");
  const rights = required(values.rights, "--rights");
  const common = { ...base, rights: rights.split(",").map((r) => r.trim()) };
  if (values.kind === "person") {
    if (values["access-common-name"] !== undefined) throw new CommandUsageError("--access-common-name is for services");
    return { kind: "person", email: required(values.email, "--email (for --kind person)"), ...common };
  }
  if (values.email !== undefined) throw new CommandUsageError("--email is for persons");
  const cn = values["access-common-name"];
  return { kind: "service", ...(cn === undefined ? { auth: "bearer" } : { auth: "access-service", common_name: cn }), ...common };
}

/** The answer of `POST /ops/grants`; a token is only ever handed on in the bearer format (§5.1), never other host text. */
export function createdGrant(answer: unknown): z.infer<typeof Created> {
  const parsed = Created.safeParse(answer);
  if (!parsed.success) throw new CommandError("unexpected-response", "the grant answer has an unknown shape");
  if (parsed.data.token !== undefined && !hasBearerFormat(parsed.data.token)) {
    throw new CommandError("unexpected-response", `the grant answer holds a token outside the bearer format (gn_ or gna_ and 43 characters); grant ${visible(parsed.data.id)} exists: disable it with grants disable`);
  }
  return parsed.data;
}

const grantsAdd: OpsHandler = async (args, io, ops) => {
  const { values, positionals: rest } = parseArgs({
    args,
    strict: true,
    allowPositionals: true,
    options: {
      ...JSON_FLAG,
      kind: { type: "string" },
      email: { type: "string" },
      scope: { type: "string", multiple: true },
      rights: { type: "string" },
      label: { type: "string" },
      "access-common-name": { type: "string" },
      "expires-in": { type: "string" },
    },
  });
  none(rest);
  const answer = await callOps(ops, "grantsAdd", { body: grantBody(values) });
  const created = createdGrant(answer);
  if (values.json === true) {
    io.stdout(`${jsonLine(answer)}\n`);
    return EXIT.ok;
  }
  const expiry = created.expires_at === undefined ? "" : `, expires ${created.expires_at}`;
  io.stderr(`created grant ${visible(created.id)}${expiry}\n`);
  // The bearer plaintext (`gn_` or `gna_`) exists only in this answer: stdout, once, alone (cli.md §1).
  if (created.token !== undefined) io.stdout(`${created.token}\n`);
  return EXIT.ok;
};

const grantsDisable: OpsHandler = async (args, io, ops) => {
  const { values, positionals: rest } = parseArgs({ args, strict: true, allowPositionals: true, options: { ...JSON_FLAG } });
  const id = one(rest, "<grant-id>");
  const body = await callOps(ops, "grantsDisable", { params: { id } });
  emit(io, values.json, body, () => {
    io.stderr(`disabled grant ${id}\n`);
  });
  return EXIT.ok;
};

/** Id, identity, fingerprint and label are free host text: made visible, so they cannot steer the terminal (S1 of 4e-4). */
function grantLine(g: GrantOut): string {
  const who = visible(g.auth === "bearer" || g.auth === "agent-bearer" ? (g.fingerprint ?? g.auth) : (g.identity ?? ""));
  const dates = g.disabled_at === null ? `since ${g.created_at}` : `${g.created_at} – disabled ${g.disabled_at}`;
  const label = g.label === null ? "" : ` "${visible(g.label)}"`;
  const expiry = g.expires_at === null ? "" : g.expired ? ` expired ${g.expires_at}` : ` expires ${g.expires_at}`;
  return `${g.active ? "active  " : "disabled"} ${visible(g.id)} ${g.auth} ${who} scopes=${g.scopes.join(",")} rights=${g.rights.join(",")}${label} ${dates}${expiry}\n`;
}

const grantsList: OpsHandler = async (args, io, ops) => {
  const { values, positionals: rest } = parseArgs({ args, strict: true, allowPositionals: true, options: { ...JSON_FLAG, scope: { type: "string" }, all: { type: "boolean" } } });
  none(rest);
  const query = { scope: values.scope === undefined ? undefined : scopeArg(values.scope, "--scope"), all: values.all === true ? "true" : undefined };
  const answer = await callOps(ops, "grantsList", { query });
  const parsed = GrantList.safeParse(answer);
  if (!parsed.success) throw new CommandError("unexpected-response", "the grant list has an unknown shape");
  emit(io, values.json, answer, () => {
    for (const g of parsed.data.grants) io.stderr(grantLine(g));
    if (parsed.data.grants.length === 0) io.stderr("no grant\n");
  });
  return EXIT.ok;
};

export const OPS_COMMANDS: Readonly<Record<string, OpsHandler>> = {
  "scope create": scopeCreate,
  "grants list": grantsList,
  "grants add": grantsAdd,
  "grants disable": grantsDisable,
};
