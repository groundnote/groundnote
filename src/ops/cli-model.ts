import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { DEFAULT_SEMANTIC_MODEL, loadConfigFile, modelDirOf } from "../config/file.js";
import { fetchModel, ModelFetchError, verifyModelFiles } from "../search/semantic/model-files.js";
import { MODELS, type ModelId } from "../search/semantic/models.js";
import { JSON_FLAG, none } from "./cli-args.js";
import type { OpsHandler } from "./cli-grants.js";
import { CommandError, CommandUsageError, EXIT, jsonLine, type CommandIo } from "./cli-io.js";

function isModelId(value: string): value is ModelId {
  return Object.hasOwn(MODELS, value);
}

/**
 * `groundnote model fetch|verify [--model <id>] [--json]` (docs/search/stages-b-c.md §10): local, no
 * ops socket. Model and `model_dir` come from groundnote.json; without `search.semantic` enabled the
 * default model and `<data dir>/models` apply, so files can be fetched before switching b on.
 */
async function modelCommand(action: "fetch" | "verify", args: string[], io: CommandIo): Promise<number> {
  const { values, positionals } = parseArgs({ args, strict: true, allowPositionals: true, options: { ...JSON_FLAG, model: { type: "string" } } });
  none(positionals);
  if (values.model !== undefined && !isModelId(values.model)) throw new CommandUsageError(`--model must be one of ${Object.keys(MODELS).join(", ")}`);
  const config = loadConfigFile(resolve(io.cwd, io.env.GROUNDNOTE_CONFIG ?? "./groundnote.json"));
  const configured = config.search.semantic.enabled ? config.search.semantic.model : DEFAULT_SEMANTIC_MODEL;
  const spec = MODELS[values.model ?? configured];
  const modelDir = modelDirOf(config, resolve(io.cwd, io.env.GROUNDNOTE_DATA_DIR ?? "./data"));

  if (action === "verify") {
    const check = await verifyModelFiles(spec, modelDir);
    if (values.json === true) io.stdout(`${jsonLine({ model: spec.id, model_dir: modelDir, ...check })}\n`);
    for (const f of check.files) io.stderr(`${f.state === "ok" ? "ok    " : "FAILED"} ${f.path}${f.state === "ok" ? "" : `: ${f.state}`}\n`);
    return check.ok ? EXIT.ok : EXIT.verifyFailed;
  }

  let result;
  try {
    result = await fetchModel(spec, modelDir, { fetch: io.fetch });
  } catch (error) {
    if (error instanceof ModelFetchError) throw new CommandError(`model-fetch-${error.code}`, error.message);
    throw error;
  }
  if (values.json === true) io.stdout(`${jsonLine({ model: spec.id, model_dir: modelDir, ...result })}\n`);
  for (const f of result.files) {
    const failed = f.state === "size-mismatch" || f.state === "checksum-mismatch";
    io.stderr(`${failed ? "FAILED" : "ok    "} ${f.path}: ${f.state}\n`);
  }
  return result.ok ? EXIT.ok : EXIT.verifyFailed;
}

export const MODEL_COMMANDS: Readonly<Record<string, OpsHandler>> = {
  "model fetch": (args, io) => modelCommand("fetch", args, io),
  "model verify": (args, io) => modelCommand("verify", args, io),
};
