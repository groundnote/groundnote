import { parseArgs } from "node:util";
import { ScopeName } from "../config/file.js";
import { JSON_FLAG, none, one, required } from "./cli-args.js";
import { callOps, type OpsHandler } from "./cli-grants.js";
import { CommandError, CommandUsageError, emit, EXIT, renderHuman, visible } from "./cli-io.js";
import { FeedersStatus, LoginStarted, LoginState, RefreshAnswer } from "./schemas.js";

/** `sources refresh` and `feeders status` over the ops socket (docs/feeders.md §16.3). */

/** Labels in the answer are foreign text: the human form is framed (D98). `unreachable` is exit 1, `deleted` exit 0, since nothing is removed. */
const sourcesRefresh: OpsHandler = async (args, io, ops) => {
  const { values, positionals } = parseArgs({ args, strict: true, allowPositionals: true, options: { ...JSON_FLAG, scope: { type: "string" } } });
  const id = one(positionals, "<source-id>");
  const scope = ScopeName.safeParse(required(values.scope, "--scope"));
  if (!scope.success) throw new CommandUsageError("a valid scope name is required (--scope)");
  const parsed = RefreshAnswer.safeParse(await callOps(ops, "sourceRefresh", { params: { scope: scope.data, id } }));
  if (!parsed.success) throw new CommandError("unexpected-response", "refresh answer has an unknown shape");
  if (parsed.data.upstream === "unreachable") {
    throw new CommandError("upstream-unreachable", "the provider did not answer; the stored version stands", { error: "upstream-unreachable", ...parsed.data });
  }
  emit(io, values.json, parsed.data, () => {
    renderHuman(io, parsed.data);
  });
  return EXIT.ok;
};

const feedersStatus: OpsHandler = async (args, io, ops) => {
  const { values, positionals } = parseArgs({ args, strict: true, allowPositionals: true, options: { ...JSON_FLAG } });
  none(positionals);
  const parsed = FeedersStatus.safeParse(await callOps(ops, "feedersStatus"));
  if (!parsed.success) throw new CommandError("unexpected-response", "status answer has an unknown shape");
  emit(io, values.json, parsed.data, () => {
    renderHuman(io, parsed.data);
  });
  return EXIT.ok;
};

const FEEDER_ID = /^[a-z][a-z0-9-]{0,38}[a-z0-9]$/;
const LOGIN_FAILED: Readonly<Record<string, string>> = {
  declined: "the sign-in was declined",
  expired: "the code expired before the sign-in; run feeders login again",
  "wrong-account": "signed in with an account that does not own the configured mailbox (or another tenant); nothing was stored",
  "unknown-login": "the service no longer knows this sign-in (restarted, or a newer feeders login started); run feeders login again",
};

/**
 * `feeders login <id>` (docs/m365.md, way 2): the service asks Microsoft for a device code and keeps it;
 * the CLI shows what the person types and asks the service once per interval whether the sign-in is done.
 * The refresh token never reaches the CLI.
 */
const feedersLogin: OpsHandler = async (args, io, ops) => {
  const { values, positionals } = parseArgs({ args, strict: true, allowPositionals: true, options: { ...JSON_FLAG } });
  const id = one(positionals, "<feeder-id>");
  if (!FEEDER_ID.test(id)) throw new CommandUsageError("a feeder id is required");
  const started = LoginStarted.safeParse(await callOps(ops, "feederLogin", { params: { id } }));
  if (!started.success) throw new CommandError("unexpected-response", "login answer has an unknown shape");
  const { login_id: login, user_code: code, verification_uri: uri, mailbox, expires_at: expires } = started.data;
  io.stderr(`Open ${visible(uri)} and enter the code ${visible(code)}.\nSign in as ${visible(mailbox)}; any other account is refused. The code is valid until ${expires}.\n`);
  const sleep = io.sleep ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)));
  let interval = started.data.interval_s;
  for (;;) {
    await sleep(interval * 1000);
    const state = LoginState.safeParse(await callOps(ops, "feederLoginPoll", { params: { id, login } }));
    if (!state.success) throw new CommandError("unexpected-response", "login state has an unknown shape");
    const answer = state.data;
    if (answer.state === "pending") {
      interval = answer.interval_s;
      continue;
    }
    if (answer.state === "done") {
      emit(io, values.json, { feeder: id, ...answer }, () => {
        io.stderr(`signed in: ${id} reads ${visible(answer.mailbox)} from now on\n`);
      });
      return EXIT.ok;
    }
    if (answer.state === "failed") throw new CommandError("login-failed", `the sign-in failed (${answer.code}); see docs/m365.md, error patterns`, { feeder: id, ...answer });
    throw new CommandError(`login-${answer.state}`, LOGIN_FAILED[answer.state] ?? answer.state, { feeder: id, ...answer });
  }
};

export const FEEDER_COMMANDS: Readonly<Record<string, OpsHandler>> = {
  "sources refresh": sourcesRefresh,
  "feeders status": feedersStatus,
  "feeders login": feedersLogin,
};
