/**
 * The bound on the bodies a route holds at once, per grant and over the instance, after the pattern of `EventReads`;
 * each route has its own instance with its own bounds (`POST /v1/sealed`, architecture.md §16.13 3d; `POST /v1/sources`,
 * 6.2, D429). A request reserves before a byte is read, and every byte it holds stays reserved until the reservation is
 * given back in a `finally`. Bytes count as body bytes; what one of them costs in memory while it is parsed is the
 * route's to state. `OpenAnswers` counts open answers with it, one unit per answer (D432).
 */
export interface Reservation {
  /** Reserves `bytes` more for a body read without a declared length; `false` when the grant's or the instance's budget has none. */
  grow(bytes: number): boolean;
  /** Gives every reserved byte back; a second call does nothing. */
  release(): void;
}

export class BodyReads {
  private total = 0;
  private readonly grants = new Map<string, number>();

  constructor(
    private readonly perGrant: number,
    private readonly instance: number,
  ) {}

  private take(grant: string, bytes: number): boolean {
    const held = this.grants.get(grant) ?? 0;
    if (held + bytes > this.perGrant || this.total + bytes > this.instance) return false;
    this.grants.set(grant, held + bytes);
    this.total += bytes;
    return true;
  }

  private give(grant: string, bytes: number): void {
    this.total -= bytes;
    const left = (this.grants.get(grant) ?? bytes) - bytes;
    if (left === 0) this.grants.delete(grant);
    else this.grants.set(grant, left);
  }

  /** A place for a body of up to `bytes` (0 for one that grows as it is read), or `undefined` when a budget has none. */
  admit(grant: string, bytes: number): Reservation | undefined {
    if (!this.take(grant, bytes)) return undefined;
    let held = bytes;
    let open = true;
    return {
      grow: (more) => {
        if (!open || !this.take(grant, more)) return false;
        held += more;
        return true;
      },
      release: () => {
        if (!open) return;
        open = false;
        this.give(grant, held);
      },
    };
  }
}
