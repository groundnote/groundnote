import { lookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";
import { networkInterfaces } from "node:os";
import type { Logger } from "../log.js";
import type { HttpsTransport } from "./https.js";

/**
 * The holder's sign of life (docs/architecture.md §16.14 4d-2, P18, F4, V5): a plain GET of `heartbeat.deadman_url`
 * every 5 minutes while the process runs, nothing added to the URL, no body, no header of its own, so it carries no
 * content, code, subject or scope. A 3xx is not followed and counts as a failed ping, like no answer (V6); the alarm
 * after 15 minutes without a ping is the service's. A ping goes out only while `alive` says the holder's loop finished
 * a round in its time (S2 of the 4d-2 review): a process that hangs must fall silent, not report itself well.
 */

export const HEARTBEAT_INTERVAL_MS = 5 * 60_000;

/**
 * While `degraded` (verification off, 16.14 4e-2) the ping goes to `failUrl`, the check's fail endpoint, or is withheld
 * without one, so the dead-man check outside the host shows it either way.
 */
export function startHeartbeat(input: { url: string; failUrl?: string; transport: HttpsTransport; log: Logger; alive: () => boolean; degraded?: () => boolean; intervalMs?: number }): { stop: () => void } {
  let stopped = false;
  const ping = async (): Promise<void> => {
    if (!input.alive()) {
      input.log.warn("holder-heartbeat-withheld", {});
      return;
    }
    const degraded = input.degraded?.() === true;
    if (degraded && input.failUrl === undefined) {
      input.log.warn("holder-heartbeat-withheld", { reason: "verify-off" });
      return;
    }
    const result = await input.transport({ method: "GET", url: degraded && input.failUrl !== undefined ? input.failUrl : input.url });
    // The status only: the URL may hold the check's token.
    if (!result.ok && !stopped) input.log.warn("holder-heartbeat-failed", { status: result.status });
  };
  void ping();
  const timer = setInterval(() => void ping(), input.intervalMs ?? HEARTBEAT_INTERVAL_MS);
  return {
    stop: () => {
      stopped = true;
      clearInterval(timer);
    },
  };
}

function loopback(address: string): boolean {
  const list = new BlockList();
  list.addSubnet("127.0.0.0", 8, "ipv4");
  list.addAddress("::1", "ipv6");
  const plain = address.replace(/^::ffff:/, "");
  return isIP(plain) !== 0 && list.check(plain, isIP(plain) === 4 ? "ipv4" : "ipv6");
}

/**
 * The self-check of S7: the host's address resolves to loopback or to one of this machine's own addresses, so host
 * and holder share a machine. A warning only (event `sealed-holder-same-machine`), as on the host (F3); a name that
 * does not resolve now is `null`, unknown, and never stops the start (S5 of the 4d-2 review).
 */
export async function hostOnThisMachine(
  host: string,
  resolve: (host: string) => Promise<string[]> = async (name) => (isIP(name) === 0 ? (await lookup(name, { all: true })).map((entry) => entry.address) : [name]),
  own: () => string[] = () => Object.values(networkInterfaces()).flatMap((list) => (list ?? []).map((entry) => entry.address)),
): Promise<boolean | null> {
  let addresses: string[];
  try {
    addresses = await resolve(host);
  } catch (error) {
    if (error instanceof Error && "code" in error) return null;
    throw error;
  }
  const mine = new Set(own());
  return addresses.some((address) => loopback(address) || mine.has(address.replace(/^::ffff:/, "")));
}
