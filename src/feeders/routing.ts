/** Where a delivery belongs (docs/feeders.md §11). Pure; never falls back to a first match (P9). */

export type UnroutedReason = "no-route" | "ambiguous-tags";

export type Route = { kind: "scope"; scope: string } | { kind: "unrouted"; reason: UnroutedReason; candidates: string[] };

interface MeetingRoutes {
  routes: readonly { tag: string; scope: string }[];
  default_scope?: string | undefined;
}

/** Jamie: exact tag match after NFC; routes to two scopes stay unrouted even with a default. */
export function routeMeeting(feeder: MeetingRoutes, tags: readonly string[]): Route {
  const wanted = new Set(tags.map((tag) => tag.normalize("NFC")));
  const scopes = [...new Set(feeder.routes.filter((route) => wanted.has(route.tag.normalize("NFC"))).map((route) => route.scope))].sort();
  const [only, ...others] = scopes;
  if (only !== undefined && others.length === 0) return { kind: "scope", scope: only };
  if (only !== undefined) return { kind: "unrouted", reason: "ambiguous-tags", candidates: scopes };
  if (feeder.default_scope !== undefined) return { kind: "scope", scope: feeder.default_scope };
  return { kind: "unrouted", reason: "no-route", candidates: [] };
}

/** Graph: the mailbox's scope, unique by the validator; an unconfigured mailbox has no route. */
export function routeMailbox(feeder: { mailboxes: readonly { address: string; scope: string }[] }, address: string): Route {
  const mailbox = feeder.mailboxes.find((m) => m.address === address);
  return mailbox === undefined ? { kind: "unrouted", reason: "no-route", candidates: [] } : { kind: "scope", scope: mailbox.scope };
}
