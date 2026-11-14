import { readFileSync } from "node:fs";
import { extname, resolve } from "node:path";
import { parseArgs } from "node:util";
import { ScopeName } from "../config/file.js";
import { NO_SOURCE_LIMITS, SourceStored, type SourceRequest } from "../domain/source-schemas.js";
import { buildJamieRequest, isFinished, isTranscriptBlank, JamieEnvelope, JamieMeeting } from "../feeders/jamie-transcript.js";
import { importedMail, splitMbox } from "../feeders/mail-parse.js";
import { JSON_FLAG, one, required } from "./cli-args.js";
import { apiCredential, type Credential } from "./cli-credentials.js";
import { failure, send } from "./cli-http.js";
import { CommandError, CommandUsageError, emit, EXIT, type CommandIo, visible } from "./cli-io.js";
import type { Handler } from "./cli-read.js";

/**
 * `groundnote sources import` (docs/feeders.md §16.3): parses a file here, then one `POST /v1/sources`
 * per message with the caller's credential. Nothing from a file counts as authenticated, a failed
 * message does not stop the rest, and the answer holds codes only, never a text of the mail.
 */

type Message = { ok: true; request: SourceRequest; replaced: number } | { ok: false; code: string };

export interface ImportAnswer {
  created: number;
  unchanged: number;
  failed: { index: number; code: string }[];
  /** §6.1a: messages in which forbidden control characters became spaces, and how many. */
  replaced: { index: number; count: number }[];
}

/** The body limit of `POST /v1/sources`; a message over it costs no request. */
const BODY_MAX_BYTES = 10 * 1024 * 1024;
/** How often a command waits on `Retry-After` before it gives up: `sources import` per message, `export` per call. */
export const MAX_WAITS = 5;
export const MS_PER_S = 1000;
/** A 429 that names no time: the service's window is a minute. */
const DEFAULT_WAIT_S = 60;
const MAX_WAIT_S = 300;

function meetingOf(bytes: Buffer, scope: string): Message {
  let json: unknown;
  try {
    json = JSON.parse(bytes.toString("utf8"));
  } catch {
    return { ok: false, code: "import-unparsable" };
  }
  const envelope = JamieEnvelope.safeParse(json);
  const meeting = JamieMeeting.safeParse(envelope.success ? envelope.data.result.data.json : undefined);
  if (!meeting.success) return { ok: false, code: "import-unparsable" };
  if (meeting.data.locked === true) return { ok: false, code: "meeting-locked" };
  if (!isFinished(meeting.data)) return { ok: false, code: "meeting-not-ready" };
  if (isTranscriptBlank(meeting.data)) return { ok: false, code: "transcript-blank" };
  return buildJamieRequest(meeting.data, { scope, linkTemplate: undefined, limits: NO_SOURCE_LIMITS });
}

function messagesOf(format: string, bytes: Buffer, scope: string): Message[] {
  if (format === ".json") return [meetingOf(bytes, scope)];
  if (format === ".eml") return [importedMail(bytes, scope)];
  const messages = splitMbox(bytes).map((message) => importedMail(message, scope));
  return messages.length === 0 ? [{ ok: false, code: "import-unparsable" }] : messages;
}

export function waitSeconds(response: Response): number {
  const header = response.headers.get("retry-after") ?? "";
  return /^\d{1,6}$/.test(header) ? Math.min(Number(header), MAX_WAIT_S) : DEFAULT_WAIT_S;
}

export function sleepOf(io: CommandIo): (ms: number) => Promise<void> {
  return io.sleep ?? ((ms) => new Promise((done) => setTimeout(done, ms)));
}

function parseAnswer(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** One message, waiting on `Retry-After`. A failure of any kind is this message's code. */
async function store(io: CommandIo, credential: Credential, request: SourceRequest): Promise<{ ok: true; stored: SourceStored } | { ok: false; code: string }> {
  if (Buffer.byteLength(JSON.stringify(request), "utf8") > BODY_MAX_BYTES) return { ok: false, code: "payload-too-large" };
  for (let waited = 0; ; waited += 1) {
    let response: Response;
    try {
      response = await send(io, credential, "sourceAdd", { query: { new_version: "refuse" }, body: request });
    } catch (error) {
      if (error instanceof CommandError) return { ok: false, code: error.code };
      throw error;
    }
    if (response.status === 429 && waited < MAX_WAITS) {
      const seconds = waitSeconds(response);
      await response.body?.cancel();
      await sleepOf(io)(seconds * MS_PER_S);
      continue;
    }
    const body = parseAnswer(await response.text());
    const code = response.ok ? undefined : failure(response.status, body).code;
    // The service's read budget is full (architecture.md 6.2, D429): a wait like on 429, not a failure of the message.
    if (code === "source-busy" && waited < MAX_WAITS) {
      await sleepOf(io)(waitSeconds(response) * MS_PER_S);
      continue;
    }
    if (code !== undefined) return { ok: false, code };
    const stored = SourceStored.safeParse(body);
    return stored.success ? { ok: true, stored: stored.data } : { ok: false, code: "unexpected-response" };
  }
}

export const sourcesImport: Handler = async (args, io) => {
  const { values, positionals } = parseArgs({ args, strict: true, allowPositionals: true, options: { ...JSON_FLAG, scope: { type: "string" } } });
  const file = one(positionals, "<file>");
  const scope = ScopeName.safeParse(required(values.scope, "--scope"));
  if (!scope.success) throw new CommandUsageError("a valid scope name is required (--scope)");
  const format = extname(file).toLowerCase();
  if (format !== ".eml" && format !== ".mbox" && format !== ".json") throw new CommandUsageError("sources import reads .eml, .mbox or .json");
  let bytes: Buffer;
  try {
    bytes = readFileSync(resolve(io.cwd, file));
  } catch {
    throw new CommandError("import-unreadable", `cannot read ${file}`);
  }
  const credential = apiCredential(io);
  const answer: ImportAnswer = { created: 0, unchanged: 0, failed: [], replaced: [] };
  for (const [index, message] of messagesOf(format, bytes, scope.data).entries()) {
    if (message.ok && message.replaced > 0) answer.replaced.push({ index, count: message.replaced });
    const result = message.ok ? await store(io, credential, message.request) : message;
    if (!result.ok) answer.failed.push({ index, code: result.code });
    else if (result.stored.created) answer.created += 1;
    else answer.unchanged += 1;
  }
  emit(io, values.json, answer, () => {
    io.stderr(`${String(answer.created)} created, ${String(answer.unchanged)} unchanged, ${String(answer.failed.length)} failed\n`);
    for (const failed of answer.failed) io.stderr(`message ${String(failed.index)}: ${visible(failed.code)}\n`);
    for (const replaced of answer.replaced) io.stderr(`message ${String(replaced.index)}: ${String(replaced.count)} control characters replaced by spaces or format characters removed from labels\n`);
  });
  return answer.failed.length === 0 ? EXIT.ok : EXIT.failed;
};
