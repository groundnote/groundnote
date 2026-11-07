import { parseArgs } from "node:util";
import { parseRuleRef } from "../domain/ids.js";
import { ProposalRequest } from "../domain/proposal-schemas.js";
import { RuleRefInput } from "../domain/schemas.js";
import { SourceRequest } from "../domain/source-schemas.js";
import { CreateInput, EntityId, MoveInput, ProposeLinkInput } from "../graph/schemas.js";
import { BODY_FLAG, checkBodySize, fill, intFlag, JSON_FLAG, none, numberFlag, one, readBody, relationFlag, required, setField, validate } from "./cli-args.js";
import { apiCredential } from "./cli-credentials.js";
import { callApi, type ApiRequest } from "./cli-http.js";
import { sourcesImport } from "./cli-import.js";
import { CommandUsageError, emit, EXIT, isRecord, renderHuman, type CommandIo } from "./cli-io.js";
import type { Handler } from "./cli-read.js";
import type { RouteName } from "./cli-routes.js";

/** Write commands of the api channel (cli.md §4): right `propose`; each stores a version the approval mode adopts or a person decides. */

/** 10 MiB, the body limit of `POST /v1/sources`, checked on the serialized body before sending. */
const SOURCE_BODY_MAX = 10 * 1024 * 1024;

async function post(io: CommandIo, json: boolean | undefined, route: RouteName, request: ApiRequest): Promise<number> {
  const credential = apiCredential(io);
  const reply = await callApi(io, credential, route, request);
  emit(io, json, reply.body, () => {
    renderHuman(io, isRecord(reply.body) ? reply.body : { items: reply.body });
  });
  return EXIT.ok;
}

const PROPOSE_OPTIONS = {
  ...JSON_FLAG,
  ...BODY_FLAG,
  scope: { type: "string" },
  kind: { type: "string" },
  statement: { type: "string" },
  "source-kind": { type: "string" },
  "source-id": { type: "string" },
  quote: { type: "string" },
  "timestamp-s": { type: "string" },
  link: { type: "string" },
  "no-link": { type: "boolean" },
  "said-at": { type: "string" },
  speaker: { type: "string" },
  "no-speaker": { type: "boolean" },
  relation: { type: "string", multiple: true },
  keyword: { type: "string", multiple: true },
  "valid-from": { type: "string" },
  supersedes: { type: "string" },
} as const;

type ProposeValues = ReturnType<typeof parseArgs<{ options: typeof PROPOSE_OPTIONS; strict: true; allowPositionals: true }>>["values"];

/** `--<name> <value>` or `--no-<name>` (null): exactly one, unless the body already has the field (cli.md §4: no defaults). */
function stated(value: string | undefined, none: boolean | undefined, flag: `${string} <${string}>`, inBody: boolean): string | null | undefined {
  const name = flag.slice(0, flag.indexOf(" "));
  if (value !== undefined && none === true) throw new CommandUsageError(`give --${name} or --no-${name}, not both`);
  if (value !== undefined) return value;
  if (none === true) return null;
  if (!inBody) throw new CommandUsageError(`--${flag} or --no-${name} is required; there are no defaults`);
  return undefined;
}

/** `source` from the source flags; the link is stated (`--link` or `--no-link`), never filled. */
function sourceFromFlags(values: ProposeValues): Record<string, unknown> | undefined {
  const given = ["source-kind", "source-id", "quote", "timestamp-s", "link", "no-link"] as const;
  if (!given.some((flag) => values[flag] !== undefined)) return undefined;
  const kind = required(values["source-kind"], "--source-kind");
  const source: Record<string, unknown> = { kind };
  if (values["source-id"] !== undefined) source.id = values["source-id"];
  if (values.quote !== undefined) source.quote = values.quote;
  const timestamp = intFlag(values["timestamp-s"], "--timestamp-s");
  if (timestamp !== undefined) source.timestamp_s = timestamp;
  // Only a manual source has nothing stored to take the link from (architecture §15.4a).
  if (kind === "manual" || values.link !== undefined || values["no-link"] !== undefined) source.link = stated(values.link, values["no-link"], "link <url>", false);
  return source;
}

const propose: Handler = async (args, io) => {
  const { values, positionals: rest } = parseArgs({ args, strict: true, allowPositionals: true, options: PROPOSE_OPTIONS });
  none(rest);
  const body = await readBody(io, values.body);
  setField(body, "scope", "--scope", values.scope);
  setField(body, "kind", "--kind", values.kind);
  setField(body, "statement", "--statement", values.statement);
  setField(body, "source", "--source-*", sourceFromFlags(values));
  setField(body, "said_at", "--said-at", values["said-at"]);
  setField(body, "speaker", values["no-speaker"] === true ? "--no-speaker" : "--speaker", stated(values.speaker, values["no-speaker"], "speaker <name>", Object.hasOwn(body, "speaker")));
  setField(body, "relations", "--relation", values.relation?.map(relationFlag));
  setField(body, "keywords", "--keyword", values.keyword);
  setField(body, "valid_from", "--valid-from", values["valid-from"]);
  setField(body, "supersedes", "--supersedes", values.supersedes);
  for (const [key, value] of [["relations", []], ["keywords", []], ["supersedes", null]] as const) fill(body, key, value);
  validate(ProposalRequest, body);
  return post(io, values.json, "propose", { body });
};

/**
 * `rule retract <rule/id@n> --reason <text>`: thin client of `POST /v1/rules/:id/retract`
 * (docs/approval-modes.md §8, M8). It only supersedes an automatically adopted version; the
 * service answers `not-auto-adopted` for anything else.
 */
const ruleRetract: Handler = async (args, io) => {
  const { values, positionals: rest } = parseArgs({ args, strict: true, allowPositionals: true, options: { ...JSON_FLAG, reason: { type: "string" } } });
  const ref = parseRuleRef(RuleRefInput.safeParse(one(rest, "<rule/id@n>")).data ?? "");
  const version = ref?.version ?? null;
  if (ref === null || version === null) throw new CommandUsageError("rule retract needs rule/<id>@<version>");
  return post(io, values.json, "ruleRetract", { params: { id: ref.id }, body: { version, reason: required(values.reason, "--reason") } });
};

/** `--parent <id>` or `--top`, exactly one, unless the body already has `parent_id`. */
function parentOf(values: { parent?: string | undefined; top?: boolean | undefined }, body: Record<string, unknown>): string | null | undefined {
  if (values.parent !== undefined && values.top === true) throw new CommandUsageError("give --parent <entity-id> or --top, not both");
  if (values.parent !== undefined) return values.parent;
  if (values.top === true) return null;
  if (!Object.hasOwn(body, "parent_id")) throw new CommandUsageError("--parent <entity-id> or --top is required");
  return undefined;
}

const entityCreate: Handler = async (args, io) => {
  const { values, positionals: rest } = parseArgs({
    args,
    strict: true,
    allowPositionals: true,
    options: {
      ...JSON_FLAG,
      ...BODY_FLAG,
      scope: { type: "string" },
      type: { type: "string" },
      name: { type: "string" },
      alias: { type: "string", multiple: true },
      parent: { type: "string" },
      top: { type: "boolean" },
      evidence: { type: "string" },
      force: { type: "boolean" },
      reason: { type: "string" },
    },
  });
  none(rest);
  const body = await readBody(io, values.body);
  setField(body, "scope", "--scope", values.scope);
  setField(body, "type", "--type", values.type);
  setField(body, "name", "--name", values.name);
  setField(body, "aliases", "--alias", values.alias);
  setField(body, "parent_id", values.top === true ? "--top" : "--parent", parentOf(values, body));
  setField(body, "evidence", "--evidence", values.evidence);
  setField(body, "force", "--force", values.force);
  setField(body, "reason", "--reason", values.reason);
  validate(CreateInput, body);
  return post(io, values.json, "entityCreate", { body });
};

const entityMove: Handler = async (args, io) => {
  const { values, positionals: rest } = parseArgs({
    args,
    strict: true,
    allowPositionals: true,
    options: { ...JSON_FLAG, parent: { type: "string" }, top: { type: "boolean" }, reason: { type: "string" } },
  });
  const id = one(rest, "<entity-id>");
  if (!EntityId.safeParse(id).success) throw new CommandUsageError("a valid entity id is required");
  const body = { parent_id: parentOf(values, {}) ?? null, reason: required(values.reason, "--reason") };
  validate(MoveInput, { id, ...body });
  return post(io, values.json, "entityMove", { params: { id }, body });
};

const linkPropose: Handler = async (args, io) => {
  const { values, positionals: rest } = parseArgs({
    args,
    strict: true,
    allowPositionals: true,
    options: {
      ...JSON_FLAG,
      ...BODY_FLAG,
      scope: { type: "string" },
      from: { type: "string" },
      to: { type: "string" },
      type: { type: "string" },
      confidence: { type: "string" },
      reason: { type: "string" },
      evidence: { type: "string" },
    },
  });
  none(rest);
  const body = await readBody(io, values.body);
  setField(body, "scope", "--scope", values.scope);
  setField(body, "from_ref", "--from", values.from);
  setField(body, "to_ref", "--to", values.to);
  setField(body, "type", "--type", values.type);
  setField(body, "confidence", "--confidence", numberFlag(values.confidence, "--confidence"));
  setField(body, "reason", "--reason", values.reason);
  setField(body, "evidence", "--evidence", values.evidence);
  validate(ProposeLinkInput, body);
  return post(io, values.json, "linkPropose", { body });
};

const sourcesAdd: Handler = async (args, io) => {
  const { values, positionals: rest } = parseArgs({ args, strict: true, allowPositionals: true, options: { ...JSON_FLAG, ...BODY_FLAG, scope: { type: "string" } } });
  none(rest);
  const body = await readBody(io, required(values.body, "--body <file|->"));
  setField(body, "scope", "--scope", values.scope);
  checkBodySize(body, SOURCE_BODY_MAX);
  validate(SourceRequest, body);
  return post(io, values.json, "sourceAdd", { body });
};

export const WRITE_COMMANDS: Readonly<Record<string, Handler>> = {
  propose,
  "rule retract": ruleRetract,
  "entity create": entityCreate,
  "entity move": entityMove,
  "link propose": linkPropose,
  "sources add": sourcesAdd,
  "sources import": sourcesImport,
};
