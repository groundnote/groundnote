import type { Finding, GrantOut } from "../schemas.js";
import { NO_HOST, ok, skip, warn } from "./checks.js";
import { UNEXPECTED } from "./service-checks.js";

const DAY_MS = 24 * 60 * 60 * 1000;
/** An active agent grant that expires within this many days is named before its client is refused (§5.4). */
export const AGENT_EXPIRY_WARN_DAYS = 7;

// Text from the service enters a message only in these shapes (cli.md §6); a label is free text and never does.
const ID_TEXT = /^agent:[1-9][0-9]{0,15}$/;
const FINGERPRINT_TEXT = /^sha256:[0-9a-f]{12}$/;

/** An answer of `GET /ops/grants` that doctor cannot read; its own code, like `chain-answer-unknown` for the chain. */
export const GRANTS_UNKNOWN_SHAPE = "grant-answer-unknown";

export interface AgentGrantFacts {
  host: boolean;
  /** `auth_mode` of `GET /ops/status`, the service's own mode; `null` when an older service does not report it. */
  authMode: "cloudflare-access" | "dev-token" | null;
  now: Date;
  /** The active grants of `GET /ops/grants`; `GRANTS_UNKNOWN_SHAPE` for an unreadable answer; `null` when the service did not answer. */
  grants: readonly GrantOut[] | typeof GRANTS_UNKNOWN_SHAPE | null;
}

/** Id and, for a bearer, the fingerprint as `grants list` shows them; never the identity hash or a common name. */
function named(g: GrantOut): string {
  const id = ID_TEXT.test(g.id) ? g.id : UNEXPECTED;
  return g.fingerprint !== null && FINGERPRINT_TEXT.test(g.fingerprint) ? `${id} (${g.fingerprint})` : id;
}

const disableOf = (grants: readonly GrantOut[]): string => grants.map((g) => `groundnote grants disable ${ID_TEXT.test(g.id) ? g.id : "<id from grants list>"}`).join("; ");

function expiresSoon(g: GrantOut, now: Date): boolean {
  if (g.expired || g.expires_at === null) return false;
  return Date.parse(g.expires_at) - now.getTime() <= AGENT_EXPIRY_WARN_DAYS * DAY_MS;
}

/**
 * `agent-grants` (architecture.md §5.4, D433): an active agent grant that expires within 7 days or has expired, and
 * an `agent-bearer` grant in `cloudflare-access` mode, where `/mcp` reads no `gna_` bearer (one left from a
 * `dev-token` run or brought back by a restore). `expired` is the service's own rule at the ops listener's clock.
 * Without a reported mode an `agent-bearer` grant is a warning too, never a silent ok: the grant may be dead behind
 * Access, and doctor can prove neither case.
 */
export function checkAgentGrants(input: AgentGrantFacts): Finding {
  if (!input.host) return skip("agent-grants", NO_HOST);
  if (input.grants === null) return skip("agent-grants", "the service did not answer (see ops-socket)");
  if (input.grants === GRANTS_UNKNOWN_SHAPE) {
    return warn("agent-grants", `the service answered GET /ops/grants in a form this CLI does not read (${GRANTS_UNKNOWN_SHAPE})`, "run the CLI of the service's version (see version)");
  }
  const agents = input.grants.filter((g) => g.kind === "agent" && g.active);
  if (agents.length === 0) return ok("agent-grants", "no active agent grant");
  const expired = agents.filter((g) => g.expired);
  const soon = agents.filter((g) => expiresSoon(g, input.now));
  const bearers = agents.filter((g) => g.auth === "agent-bearer");
  const unread = input.authMode === "cloudflare-access" ? bearers : [];
  const unknown = input.authMode === null ? bearers : [];
  const messages: string[] = [];
  const remedies: string[] = [];
  if (expired.length > 0) {
    messages.push(`expired and still active, /mcp refuses them: ${expired.map(named).join(", ")}`);
    remedies.push(`${disableOf(expired)}; a client that still needs access gets a new grant (groundnote grants add --kind agent … --expires-in <days>)`);
  }
  if (soon.length > 0) {
    messages.push(`expires within ${String(AGENT_EXPIRY_WARN_DAYS)} days: ${soon.map((g) => `${named(g)} at ${g.expires_at ?? ""}`).join(", ")}`);
    remedies.push(`renew: groundnote grants add --kind agent … --expires-in <days>, switch the client, then ${disableOf(soon)}`);
  }
  if (unread.length > 0) {
    messages.push(`agent-bearer grants in cloudflare-access mode, which reads no gna_ bearer (a mode switch or a restore): ${unread.map(named).join(", ")}`);
    remedies.push(`${disableOf(unread)}; behind Access an agent uses a Cloudflare service token (groundnote grants add --kind agent --access-common-name <client id> …)`);
  }
  if (unknown.length > 0) {
    messages.push(`agent-bearer grants while the service reports no auth mode (an older version), so doctor cannot tell whether /mcp reads them: ${unknown.map(named).join(", ")}`);
    remedies.push(`update the service to the CLI's version (see version) and run doctor again; if GROUNDNOTE_AUTH_MODE of the service is cloudflare-access: ${disableOf(unknown)}`);
  }
  const counted = agents.length === 1 ? "1 active agent grant" : `${String(agents.length)} active agent grants`;
  if (messages.length === 0) return ok("agent-grants", `${counted}, none expires within ${String(AGENT_EXPIRY_WARN_DAYS)} days`);
  return warn("agent-grants", messages.join("; "), remedies.join("; "));
}

const PERSON_ID_TEXT = /^person:[1-9][0-9]{0,15}$/;

/**
 * `sealed-release-mcp` (architecture.md §16.15 5e, decided by the coordinator, 2026-11-18): each active grant that holds the
 * right, by id, as a warning: through it an MCP client acting for the person (Claude Code, an agent application of D431)
 * can take a value released to `caller` into its model's context. The right is given only by name and never by default;
 * the operator checks that each grant named here should hold it. Only a person grant can (the ops route admits it for
 * persons, an agent's rights are exactly `read`).
 */
export function checkMcpReleaseGrants(input: Omit<AgentGrantFacts, "authMode" | "now">): Finding {
  if (!input.host) return skip("sealed-release-mcp", NO_HOST);
  if (input.grants === null) return skip("sealed-release-mcp", "the service did not answer (see ops-socket)");
  if (input.grants === GRANTS_UNKNOWN_SHAPE) {
    return warn("sealed-release-mcp", `the service answered GET /ops/grants in a form this CLI does not read (${GRANTS_UNKNOWN_SHAPE})`, "run the CLI of the service's version (see version)");
  }
  const holding = input.grants.filter((g) => g.active && g.rights.includes("sealed-release-mcp"));
  if (holding.length === 0) return ok("sealed-release-mcp", "no active grant may release sealed values through MCP");
  const ids = holding.map((g) => (PERSON_ID_TEXT.test(g.id) ? g.id : UNEXPECTED));
  return warn(
    "sealed-release-mcp",
    `may release sealed values to caller through MCP, into the context of their MCP client: ${ids.join(", ")}`,
    "keep the right only where that client may hold the value; otherwise groundnote grants disable <id> and add the grant again without sealed-release-mcp",
  );
}
