/**
 * Whether the reporter's fixture tests can run, given why not (`reason`, null when they can). Where
 * `GROUNDNOTE_REQUIRE_REPORTER=1` is set (the Linux CI job), a reason throws, so the suite fails instead of skipping the
 * tests of the root script and passing without them; the pattern of `requireAgeCli`.
 */
export function requireReporterTools(env: Readonly<Record<string, string | undefined>>, reason: string | null): string | null {
  if (reason !== null && env.GROUNDNOTE_REQUIRE_REPORTER === "1") throw new Error(`GROUNDNOTE_REQUIRE_REPORTER=1, but the reporter's test ${reason}`);
  return reason;
}
