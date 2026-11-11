/** The reference of one sealed version, `groundnote:sealed/<scope>/<sid>@<n>` (architecture.md §16.10). */
export function sealedRef(scope: string, sid: string, n: number): string {
  return `groundnote:sealed/${scope}/${sid}@${String(n)}`;
}
