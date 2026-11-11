/** The reference of one sealed version, `groundnote:sealed/<scope>/<sid>@<n>` (architecture.md §16.10). */
export function sealedRef(scope: string, sid: string, n: number): string {
  return `groundnote:sealed/${scope}/${sid}@${String(n)}`;
}

/** `groundnote:sealed/<scope>/<sid>[@<n>]` (§16.10), beside the writer above; group 1 is the scope `verifyOperation` binds to `op.scope`. */
export const SEALED_REF = /^groundnote:sealed\/([a-z][a-z0-9-]{1,39})\/(s\d{4,})(?:@([1-9]\d*))?$/;
