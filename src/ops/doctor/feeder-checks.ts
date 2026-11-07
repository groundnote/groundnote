import type { FeederConfig } from "../../config/feeders.js";
import { DELEGATED_LOGIN_FAILURES, type FeedersStatus, type Finding } from "../schemas.js";
import { fail, ok, skip, warn } from "./checks.js";
import { shownCode } from "./service-checks.js";

/**
 * The pure checks of `groundnote doctor` for feeders (docs/feeders.md §16.4), from the configured
 * feeders and `GET /ops/feeders`. Ids, counts and codes only. A subscription refused for its key counts as
 * `auth-failed` too: such a feeder has no job that could say so.
 */

const DAY_MS = 24 * 60 * 60 * 1000;
const NO_FEEDERS = "no feeders configured";
const NOT_ANSWERED = "the service did not answer GET /ops/feeders";
const FAILED_STATES = ["failed", "parse-failed", "ambiguous", "conflict", "foreign-copy"] as const;

export interface FeederFacts {
  /** Configured feeders with their kind; null when there is no readable config or no host. */
  configured: readonly Pick<FeederConfig, "id" | "kind">[] | null;
  /** Names of the configured feeders' secrets that are not set; never a value. */
  missingSecrets: readonly string[];
  /** `limits.trusted_proxy`. */
  trustedProxy: boolean;
  status: FeedersStatus | null;
  now: Date;
}

type Feeder = FeedersStatus["feeders"][number];

function checkSecrets(facts: FeederFacts): Finding {
  if (facts.missingSecrets.length > 0) return fail("feeders-secrets", `not set: ${facts.missingSecrets.join(", ")}`, "set the secrets of each configured feeder in the service's environment (docs/feeders.md §4)");
  return ok("feeders-secrets", "every secret of every configured feeder is set");
}

function checkAuth(feeders: readonly Feeder[]): Finding {
  const refused = feeders.flatMap((f) => {
    const jobs = f.job_codes.filter((j) => j.code === "auth-failed").reduce((n, j) => n + j.count, 0);
    const subscriptions = f.subscriptions.filter((s) => s.code === "auth-failed").length;
    return jobs + subscriptions === 0 ? [] : [`${f.id}: ${String(jobs)} jobs, ${String(subscriptions)} subscriptions in auth-failed`];
  });
  if (refused.length > 0) return fail("feeders-auth", refused.join("; "), "the provider refused the key or the token: renew the secret, then the jobs run again by themselves");
  return ok("feeders-auth", "no job in auth-failed");
}

function checkSubscriptions(feeders: readonly Feeder[], now: Date): Finding {
  const graph = feeders.filter((f) => f.kind === "graph");
  if (graph.length === 0) return skip("feeders-subscriptions", "no graph feeder");
  const problems = graph.flatMap((f) => {
    const rows = f.subscriptions.flatMap((s) => {
      const name = `${f.id}: ${s.mailbox}/${s.folder}`;
      if (s.state === "failing") return [`${name} failing (${shownCode(s.code ?? "no-code")})`];
      return Date.parse(s.expires_at) - now.getTime() < DAY_MS ? [`${name} expires within 24 h`] : [];
    });
    const forbidden = f.job_codes.filter((j) => j.code === "chats-forbidden").reduce((n, j) => n + j.count, 0);
    return forbidden === 0 ? rows : [...rows, `${f.id}: ${String(forbidden)} chat jobs in chats-forbidden`];
  });
  if (problems.length > 0) return warn("feeders-subscriptions", problems.join("; "), "see groundnote feeders status; chats-forbidden means Graph refuses this tenant's chats (docs/feeders.md Q7)");
  return ok("feeders-subscriptions", "every subscription active and valid for 24 h");
}

function checkUnrouted(feeders: readonly Feeder[]): Finding {
  const problems = feeders.flatMap((f) => (f.unrouted.length + f.route_changed.length === 0 ? [] : [`${f.id}: ${String(f.unrouted.length)} unrouted, ${String(f.route_changed.length)} route-changed`]));
  if (problems.length > 0) return warn("feeders-unrouted", problems.join("; "), "add a route or a default_scope; a stored source cannot move (docs/feeders.md §11)");
  return ok("feeders-unrouted", "none");
}

function checkFailed(feeders: readonly Feeder[]): Finding {
  const problems = feeders.flatMap((f) => {
    const counts = FAILED_STATES.flatMap((state) => {
      const n = f.jobs[state] ?? 0;
      return n === 0 ? [] : [`${String(n)} ${state}`];
    });
    return counts.length === 0 ? [] : [`${f.id}: ${counts.join(", ")}`];
  });
  if (problems.length > 0) return warn("feeders-failed", problems.join("; "), "see the codes in groundnote feeders status");
  return ok("feeders-failed", "none");
}

function checkSilent(feeders: readonly Feeder[]): Finding {
  const silent = feeders.filter((f) => f.silent).map((f) => f.id);
  if (silent.length > 0) return warn("feeders-silent", `no event for 48 h: ${silent.join(", ")}`, "check the provider's webhook or the subscriptions");
  return ok("feeders-silent", "an event within 48 h");
}

function checkProxy(trustedProxy: boolean): Finding {
  if (trustedProxy) return ok("feeders-proxy", "limits.trusted_proxy is on");
  return warn("feeders-proxy", "feeders are configured and limits.trusted_proxy is off: behind a tunnel or proxy all senders share one address budget", "behind a tunnel or reverse proxy set limits.trusted_proxy to true; with the service reachable directly this warning does not apply (docs/feeders.md §8)");
}

/**
 * docs/m365.md, way 2: a `graph-delegated` feeder whose refresh token expired, was revoked or cannot be read
 * any more needs the person to sign in again; other failures are `memory-runners`' business.
 */
function checkDelegated(configured: readonly Pick<FeederConfig, "id" | "kind">[], status: FeedersStatus | null): Finding {
  const ids = configured.filter((f) => f.kind === "graph-delegated").map((f) => f.id);
  if (ids.length === 0) return skip("feeders-delegated", "no graph-delegated feeder");
  if (status === null) return skip("feeders-delegated", NOT_ANSWERED);
  const signIn = status.runners.flatMap((r) => {
    const id = r.owner.replace(/^feeder:/, "");
    return r.kind === "graph-delegated" && ids.includes(id) && r.failing !== null && DELEGATED_LOGIN_FAILURES.includes(r.failing) ? [{ id, code: r.failing }] : [];
  });
  if (signIn.length > 0) {
    const commands = signIn.map((s) => `groundnote feeders login ${s.id}`).join("; ");
    return fail("feeders-delegated", signIn.map((s) => `${s.id}: ${s.code}`).join("; "), `the person of the mailbox signs in again: ${commands} (docs/m365.md, error patterns)`);
  }
  return ok("feeders-delegated", `${String(ids.length)} delegated sign-in(s) usable`);
}

/** All eight ids, in table order. */
export function checkFeeders(facts: FeederFacts): Finding[] {
  const { configured, status } = facts;
  if (configured === null || configured.length === 0) {
    return (["feeders-secrets", "feeders-auth", "feeders-subscriptions", "feeders-unrouted", "feeders-failed", "feeders-silent", "feeders-proxy", "feeders-delegated"] as const).map((id) => skip(id, NO_FEEDERS));
  }
  const secrets = checkSecrets(facts);
  const proxy = checkProxy(facts.trustedProxy);
  const delegated = checkDelegated(configured, status);
  if (status === null) {
    const graph = configured.some((f) => f.kind === "graph");
    return [secrets, skip("feeders-auth", NOT_ANSWERED), skip("feeders-subscriptions", graph ? NOT_ANSWERED : "no graph feeder"), skip("feeders-unrouted", NOT_ANSWERED), skip("feeders-failed", NOT_ANSWERED), skip("feeders-silent", NOT_ANSWERED), proxy, delegated];
  }
  return [secrets, checkAuth(status.feeders), checkSubscriptions(status.feeders, facts.now), checkUnrouted(status.feeders), checkFailed(status.feeders), checkSilent(status.feeders), proxy, delegated];
}
