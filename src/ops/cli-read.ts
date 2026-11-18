import { parseArgs } from "node:util";
import { z } from "zod";
import { parseRuleRef } from "../domain/ids.js";
import { ChatId, JamieId, MailId, RuleRefInput, ScopeName } from "../domain/schemas.js";
import { SourceQuery } from "../domain/source-schemas.js";
import { EntityId, ListLinksInput, ResolveInput } from "../graph/schemas.js";
import { Page } from "../graph/page.js";
import { SearchRequest } from "../search/schemas.js";
import { BODY_FLAG, intFlag, JSON_FLAG, none, one, optionalPositional, readBody, relationFlag, required, setField, validate } from "./cli-args.js";
import { apiCredential } from "./cli-credentials.js";
import { callApi, type ApiRequest } from "./cli-http.js";
import { CommandError, CommandUsageError, emit, EXIT, isRecord, renderHuman, type CommandIo } from "./cli-io.js";
import type { RouteName } from "./cli-routes.js";

/** Read commands of the api channel (cli.md §4): right `read`, `sources get` right `propose`. */

export type Handler = (args: string[], io: CommandIo) => Promise<number>;

/** Sends one call and prints `pick(answer)`: verbatim under `--json`, framed on stderr otherwise. */
async function answer(io: CommandIo, json: boolean | undefined, route: RouteName, request: ApiRequest, pick?: (body: unknown) => unknown): Promise<number> {
  const credential = apiCredential(io);
  const reply = await callApi(io, credential, route, request);
  const out = pick === undefined ? reply.body : pick(reply.body);
  emit(io, json, out, () => {
    renderHuman(io, isRecord(out) ? out : { items: out });
  });
  return EXIT.ok;
}

function field(name: string): (body: unknown) => unknown {
  return (body) => {
    if (!isRecord(body) || !(name in body)) throw new CommandError("unexpected-response", `the answer has no ${name}`);
    return body[name];
  };
}

/** The argument as the schema reads it, so either form of a ref reaches the route as the bare id. */
function idArg(value: string | undefined, schema: z.ZodType<string>, what: string): string {
  const parsed = value === undefined ? undefined : schema.safeParse(value);
  if (parsed?.success !== true) throw new CommandUsageError(`a valid ${what} is required`);
  return parsed.data;
}

function scopeFlag(value: string | undefined): string {
  return idArg(required(value, "--scope"), ScopeName, "scope name (--scope)");
}

const search: Handler = async (args, io) => {
  const { values, positionals: rest } = parseArgs({
    args,
    strict: true,
    allowPositionals: true,
    options: {
      ...JSON_FLAG,
      ...BODY_FLAG,
      scope: { type: "string", multiple: true },
      "cross-scope": { type: "boolean" },
      term: { type: "string", multiple: true },
      relation: { type: "string" },
      "as-of": { type: "string" },
      "include-proposals": { type: "boolean" },
      "confirmed-only": { type: "boolean" },
      limit: { type: "string" },
      entity: { type: "string" },
    },
  });
  const body = await readBody(io, values.body);
  setField(body, "text", "<text>", optionalPositional(rest, "search text"));
  setField(body, "scopes", "--scope", values.scope);
  setField(body, "cross_scope", "--cross-scope", values["cross-scope"]);
  setField(body, "terms", "--term", values.term);
  if (values.relation !== undefined) {
    const { kind, name } = relationFlag(values.relation);
    setField(body, "relation", "--relation", { kind, name });
  }
  setField(body, "as_of", "--as-of", values["as-of"]);
  setField(body, "include_proposals", "--include-proposals", values["include-proposals"]);
  // Proposals come back by default (architecture.md §17.10 V1); this is the way to leave them out.
  setField(body, "include_proposals", "--confirmed-only", values["confirmed-only"] === true ? false : undefined);
  setField(body, "limit", "--limit", intFlag(values.limit, "--limit"));
  setField(body, "entity", "--entity", values.entity);
  validate(SearchRequest, body);
  return answer(io, values.json, "search", { body });
};

function ruleRead(route: RouteName, pick?: (body: unknown) => unknown): Handler {
  return async (args, io) => {
    const { values, positionals: rest } = parseArgs({ args, strict: true, allowPositionals: true, options: { ...JSON_FLAG, version: { type: "string" } } });
    const id = one(rest, "<rule-id>");
    const flag = intFlag(values.version, "--version");
    if (flag !== undefined && flag < 1) throw new CommandUsageError("--version must be 1 or more");
    const ref = parseRuleRef(idArg(id, RuleRefInput, "rule id"));
    if (ref === null) throw new CommandUsageError("a valid rule id is required");
    if (ref.version !== null && flag !== undefined && ref.version !== flag) throw new CommandUsageError(`${id} and --version ${String(flag)} name different versions`);
    const version = flag ?? ref.version ?? undefined;
    const request = { params: { id: ref.id }, query: { version: version === undefined ? undefined : String(version) } };
    return answer(io, values.json, route, request, pick);
  };
}

const proposalsList: Handler = async (args, io) => {
  const { values, positionals: rest } = parseArgs({ args, strict: true, allowPositionals: true, options: { ...JSON_FLAG, scope: { type: "string" } } });
  none(rest);
  return answer(io, values.json, "proposalsList", { query: { scope: scopeFlag(values.scope) } });
};

const entityResolve: Handler = async (args, io) => {
  const { values, positionals: rest } = parseArgs({ args, strict: true, allowPositionals: true, options: { ...JSON_FLAG, scope: { type: "string" }, type: { type: "string" } } });
  const q = one(rest, "<name>");
  const query = { scope: required(values.scope, "--scope"), q, ...(values.type === undefined ? {} : { type: values.type }) };
  validate(ResolveInput, query);
  return answer(io, values.json, "entityResolve", { query });
};

function pageFlag(value: string | undefined): string | undefined {
  const page = intFlag(value, "--page");
  if (page === undefined) return undefined;
  validate(Page, page, "--page");
  return String(page);
}

const entityList: Handler = async (args, io) => {
  const { values, positionals: rest } = parseArgs({ args, strict: true, allowPositionals: true, options: { ...JSON_FLAG, scope: { type: "string" }, page: { type: "string" } } });
  none(rest);
  return answer(io, values.json, "entityList", { query: { scope: scopeFlag(values.scope), page: pageFlag(values.page) } });
};

const entityTree: Handler = async (args, io) => {
  const { values, positionals: rest } = parseArgs({ args, strict: true, allowPositionals: true, options: { ...JSON_FLAG, depth: { type: "string" }, page: { type: "string" } } });
  const id = one(rest, "<entity-id>");
  const depth = intFlag(values.depth, "--depth");
  // Above 3 passes, so the server answers `depth-limit` with a remedy (graph.md §8).
  if (depth !== undefined && depth < 1) throw new CommandUsageError("--depth must be 1 or more");
  const query = { depth: depth === undefined ? undefined : String(depth), page: pageFlag(values.page) };
  return answer(io, values.json, "entityTree", { params: { id: idArg(id, EntityId, "entity id") }, query });
};

const entityPath: Handler = async (args, io) => {
  const { values, positionals: rest } = parseArgs({ args, strict: true, allowPositionals: true, options: { ...JSON_FLAG } });
  const id = one(rest, "<entity-id>");
  return answer(io, values.json, "entityPath", { params: { id: idArg(id, EntityId, "entity id") } });
};

const linkList: Handler = async (args, io) => {
  const { values, positionals: rest } = parseArgs({
    args,
    strict: true,
    allowPositionals: true,
    options: { ...JSON_FLAG, scope: { type: "string" }, ref: { type: "string" }, type: { type: "string" }, grouped: { type: "boolean" }, page: { type: "string" } },
  });
  none(rest);
  const page = intFlag(values.page, "--page");
  const input = { scope: values.scope, ref: required(values.ref, "--ref"), type: values.type, grouped: values.grouped ?? false, page: page ?? 1 };
  validate(ListLinksInput, input);
  const query = { scope: values.scope, ref: input.ref, type: values.type, grouped: values.grouped === true ? "true" : undefined, page: page === undefined ? undefined : String(page) };
  return answer(io, values.json, "linkList", { query });
};

const SourceId = z.union([MailId, JamieId, ChatId]);

const sourcesGet: Handler = async (args, io) => {
  const { values, positionals: rest } = parseArgs({ args, strict: true, allowPositionals: true, options: { ...JSON_FLAG, scope: { type: "string" }, include: { type: "string" } } });
  const id = one(rest, "<source-id>");
  const query = { scope: required(values.scope, "--scope"), ...(values.include === undefined ? {} : { include: values.include }) };
  validate(SourceQuery, query);
  return answer(io, values.json, "sourceGet", { params: { id: idArg(id, SourceId, "source id (mail:<…>, jamie:… or chat:…)") }, query });
};

function statusRead(pick?: (body: unknown) => unknown): Handler {
  return async (args, io) => {
    const { values, positionals: rest } = parseArgs({ args, strict: true, allowPositionals: true, options: { ...JSON_FLAG } });
    none(rest);
    return answer(io, values.json, "status", {}, pick);
  };
}

export const READ_COMMANDS: Readonly<Record<string, Handler>> = {
  search,
  get: ruleRead("rule"),
  bundle: ruleRead("rule", field("bundle")),
  provenance: ruleRead("provenance"),
  "proposals list": proposalsList,
  "entity resolve": entityResolve,
  "entity list": entityList,
  "entity tree": entityTree,
  "entity path": entityPath,
  "link list": linkList,
  "sources get": sourcesGet,
  scopes: statusRead(field("scopes")),
  status: statusRead(),
};
