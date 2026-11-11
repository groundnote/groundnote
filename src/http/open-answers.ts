import type { ServerResponse } from "node:http";
import { BodyReads } from "./body-reads.js";

/**
 * From this size an answer a client does not read stays in the process: measured with Node 24 on loopback, answers up to
 * 1 MiB went to the kernel's socket buffers whole and held nothing, a source of 9 MiB held 27 MiB of ArrayBuffers until
 * it was read (D432).
 */
export const LARGE_ANSWER_BYTES = 1024 * 1024;
/** Large answers a grant may have open at once: about 120 MiB for four sources at the body limit of 10 MiB (D432). */
export const OPEN_ANSWERS_PER_GRANT = 4;
/** A refused grant has these answers open itself; one read at a common rate gives its place back within seconds. */
export const OPEN_ANSWERS_RETRY_S = 10;

/**
 * The bound on the large answers a grant (a person on the approval channel included) has open at once, and optionally
 * over the instance (D432). A place is taken before the answer is written and given back once the answer is sent, that
 * is, handed to the kernel whole (`finish`), or once its connection closes (`close`: the client went away, or the idle
 * timeout of D430 ended it). The counting is `BodyReads` with one unit per answer; this class adds the size bound and
 * the binding to the response. Without a socket, as through `app.request`, the answer is already in the caller's hand
 * and the place goes back at once. `GET /v1/export/:scope` uses its own instance, one place per instance (D432).
 */
export class OpenAnswers {
  private readonly places: BodyReads;

  constructor(
    perGrant: number,
    instance: number = Number.POSITIVE_INFINITY,
    private readonly largeBytes = 0,
  ) {
    this.places = new BodyReads(perGrant, instance);
  }

  /** `true` when an answer of `bytes` may go out: a small one always, a large one once it has a place until it is sent. */
  hold(grant: string, bytes: number, env: unknown): boolean {
    if (bytes < this.largeBytes) return true;
    const release = this.take(grant);
    if (release === undefined) return false;
    untilSent(env, release);
    return true;
  }

  /**
   * A place regardless of size, for a route that holds its answer while it builds it: the route gives it back itself
   * when the build fails, else hands it to `untilSent`. `undefined` when a bound has none.
   */
  take(grant: string): (() => void) | undefined {
    const place = this.places.admit(grant, 1);
    if (place === undefined) return undefined;
    return () => {
      place.release();
    };
  }
}

/** Calls `release` once the answer of this request is sent or its connection is closed; at once without a socket. */
export function untilSent(env: unknown, release: () => void): void {
  const outgoing = (env as { outgoing?: ServerResponse } | undefined)?.outgoing;
  if (outgoing === undefined || outgoing.closed || outgoing.destroyed || outgoing.writableFinished) {
    release();
    return;
  }
  outgoing.once("finish", release);
  outgoing.once("close", release);
}
