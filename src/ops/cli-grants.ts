import { parseArgs } from "node:util";
import { z } from "zod";
import { ScopeName } from "../config/file.js";
import { JSON_FLAG, none, one, required } from "./cli-args.js";
import { failure } from "./cli-http.js";
import { CommandError, CommandUsageError, emit, EXIT, type CommandIo, type OpsCall } from "./cli-io.js";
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

const Created = z.object({ id: z.string(), token: z.string().optional() });

const scopeCreate: OpsHandler = async (args, io, ops) => {
  const { values, positionals: rest } = parseArgs({ args, strict: true, allowPositionals: true, options: { ...JSON_FLAG } });
  const name = one(rest, "<name>");
  const body = await callOps(ops, "scopeCreate", { body: { name: scopeArg(name, "<name>") } });
  emit(io, values.json, body, () => {
    io.stderr(`created scope ${name}\n`);
  });
  return EXIT.ok;
};

function grantBody(values: { kind?: string | undefined; email?: string | undefined; scope?: string[] | undefined; rights?: string | undefined; label?: string | undefined; "access-common-name"?: string | undefined }): Record<string, unknown> {
  const rights = required(values.rights, "--rights");
  const common = {
    scopes: (values.scope ?? []).map((s) => scopeArg(s, "--scope")),
    rights: rights.split(",").map((r) => r.trim()),
    ...(values.label === undefined ? {} : { label: values.label }),
  };
  if (values.kind === "person") {
    if (values["access-common-name"] !== undefined) throw new CommandUsageError("--access-common-name is for services");
    return { kind: "person", email: required(values.email, "--email (for --kind person)"), ...common };
  }
  if (values.kind === "service") {
    if (values.email !== undefined) throw new CommandUsageError("--email is for persons");
    const cn = values["access-common-name"];
    return { kind: "service", ...(cn === undefined ? { auth: "bearer" } : { auth: "access-service", common_name: cn }), ...common };
  }
  throw new CommandUsageError("--kind must be person or service");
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
    },
  });
  none(rest);
  const answer = await callOps(ops, "grantsAdd", { body: grantBody(values) });
  const parsed = Created.safeParse(answer);
  if (!parsed.success) throw new CommandError("unexpected-response", "the grant answer has an unknown shape");
  if (values.json === true) {
    io.stdout(`${JSON.stringify(answer)}\n`);
    return EXIT.ok;
  }
  io.stderr(`created grant ${parsed.data.id}\n`);
  // The bearer plaintext exists only in this answer: stdout, once, alone (cli.md §1).
  if (parsed.data.token !== undefined) io.stdout(`${parsed.data.token}\n`);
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

function grantLine(g: GrantOut): string {
  const who = g.auth === "bearer" ? (g.fingerprint ?? "bearer") : (g.identity ?? "");
  const dates = g.disabled_at === null ? `since ${g.created_at}` : `${g.created_at} – disabled ${g.disabled_at}`;
  const label = g.label === null ? "" : ` "${g.label}"`;
  return `${g.active ? "active  " : "disabled"} ${g.id} ${g.auth} ${who} scopes=${g.scopes.join(",")} rights=${g.rights.join(",")}${label} ${dates}\n`;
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
