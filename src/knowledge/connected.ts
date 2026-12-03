import { CHANNELS } from "../config/channels.js";
import type { Config } from "../config/file.js";
import type { Channel } from "../contracts/output.js";

type Sources = Pick<Config, "feeders" | "connectors" | "scopes">;

/** A mailbox reads mail and, where switched on, chats; `sentitems` alone still is the channel. Paperless only adds attachment text. */
function feederChannels(config: Sources, scope: string): Channel[] {
  return config.feeders.flatMap((feeder): Channel[] => {
    switch (feeder.kind) {
      case "jamie":
        return feeder.default_scope === scope || feeder.routes.some((route) => route.scope === scope) ? ["jamie"] : [];
      case "graph":
        return feeder.mailboxes.filter((mailbox) => mailbox.scope === scope).flatMap((mailbox): Channel[] => (mailbox.chats ? ["outlook", "teams"] : ["outlook"]));
      case "graph-delegated":
        return feeder.scope === scope ? (feeder.chats ? ["outlook", "teams"] : ["outlook"]) : [];
      case "gmail":
        return feeder.scope === scope ? ["gmail"] : [];
      case "imap":
        return feeder.folders.some((folder) => folder.scope === scope) ? ["proton"] : [];
      case "paperless":
        return [];
    }
  });
}

/** Only `ingest` reads content: a link connector reads nothing, and a handoff's status feedback is no source. */
function connectorChannels(config: Sources, scope: string): Channel[] {
  return config.connectors.flatMap((connector): Channel[] => (connector.scope === scope && connector.kind === "ingest" ? [connector.system] : []));
}

/** What the operator declared as read from outside; the key only shows, it opens no write path. */
function externalChannels(config: Sources, scope: string): readonly Channel[] {
  return config.scopes.find((entry) => entry.name === scope)?.connected_externally ?? [];
}

/** The channels a scope does not read. */
export function notConnected(config: Sources, scopes: readonly string[]): Channel[] {
  const missing = new Set<Channel>();
  for (const scope of scopes) {
    const connected = new Set([...feederChannels(config, scope), ...connectorChannels(config, scope), ...externalChannels(config, scope)]);
    for (const channel of CHANNELS) if (!connected.has(channel)) missing.add(channel);
  }
  return CHANNELS.filter((channel) => missing.has(channel));
}
