import type { Config } from "../../config/file.js";
import type { RefreshStanding } from "../../feeders/ingest.js";
import type { ReleaseLinks } from "../../domain/release-links.js";
import type { SourceVersionListener } from "../../contracts/ports.js";
import type { Db } from "../../db/connection.js";
import type { ScopeStore } from "../../db/scope-store.js";
import type { FetchLike } from "../../feeders/provider-http.js";
import type { Logger } from "../../log.js";

/**
 * What every runner of package `sources` offers the integration: the Gmail and IMAP feeders and the
 * connector runtime. `main.ts` calls `tick()` on its timer, `/ops/feeders` and `doctor` read `status()`.
 * Nothing here has a clock or a timer of its own.
 */
export interface MemoryRunner {
  readonly owner: `feeder:${string}` | `connector:${string}`;
  /** One pass: pending pushes first, then whatever is due. Never throws for a provider's failure. */
  tick(): Promise<void>;
  status(): MemoryRunnerStatus;
}

/** Ids, counts, codes and times only: never a subject, an address or a text. */
export interface MemoryRunnerStatus {
  owner: string;
  kind: "gmail" | "graph-delegated" | "imap" | "notion";
  scopes: string[];
  last_success_at: string | null;
  /** The code of the last failure, cleared by the next success; null when the last pass succeeded. */
  failing: string | null;
  items: { present: number; gone: number };
  pending: number;
  counters: Record<string, number>;
}

/** What a runner needs from the service; the listener stays absent until the integration passes it. */
export interface RunnerDeps {
  ops: Db;
  scopes: ScopeStore;
  config: Config;
  fetch: FetchLike;
  now: () => Date;
  log: Logger;
  listener?: SourceVersionListener | undefined;
  /** What an adoption of a source refresh releases (D309), brought by the memory runtime. */
  release: ReleaseLinks | undefined;
  /** The standing discard policy's writer and the gate for a source refresh (D480, S4), brought by the memory runtime. */
  standing?: RefreshStanding;
}

/** Counters of one runner since start; never a value of a mail or page. */
export class RunnerCounters {
  private readonly values = new Map<string, number>();

  count(name: string, by = 1): void {
    this.values.set(name, (this.values.get(name) ?? 0) + by);
  }

  snapshot(): Record<string, number> {
    return Object.fromEntries([...this.values.entries()].sort(([a], [b]) => (a < b ? -1 : 1)));
  }
}
