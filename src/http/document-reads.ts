/**
 * The bound on the bodies `POST /v1/sealed` holds at once (architecture.md §16.13 3d, S2), after the pattern of
 * `EventReads`: before the first byte is read a request reserves its declared length, or its whole limit when it declares
 * none, per grant and over the instance, and gives it back in a `finally` after the seal. Bytes count as body bytes; one
 * of them costs up to 13 bytes of memory while it is parsed and sealed (the counted copies of 16.13 3d).
 */
export class DocumentReads {
  private total = 0;
  private readonly grants = new Map<string, number>();

  constructor(
    private readonly perGrant: number,
    private readonly instance: number,
  ) {}

  /** A place for a body of up to `bytes`, or `undefined` when the grant's or the instance's budget has none. */
  admit(grant: string, bytes: number): (() => void) | undefined {
    const held = this.grants.get(grant) ?? 0;
    if (held + bytes > this.perGrant || this.total + bytes > this.instance) return undefined;
    this.grants.set(grant, held + bytes);
    this.total += bytes;
    let open = true;
    return () => {
      if (!open) return;
      open = false;
      this.total -= bytes;
      const left = (this.grants.get(grant) ?? bytes) - bytes;
      if (left === 0) this.grants.delete(grant);
      else this.grants.set(grant, left);
    };
  }
}
