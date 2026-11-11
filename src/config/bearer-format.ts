/**
 * The bearer formats of section 5.1, here rather than in `src/auth/` because the start check of
 * `GROUNDNOTE_DEV_MCP_TOKEN` (`dev-token-format`) runs in the CLI too, whose closure holds nothing of `auth` (AT6).
 */
export const SERVICE_BEARER = /^gn_[A-Za-z0-9_-]{43}$/;
/** Disjoint from `SERVICE_BEARER` by the third character and the length (46 and 47 characters, §5.1). */
export const AGENT_BEARER = /^gna_[A-Za-z0-9_-]{43}$/;

/** Whether a value has the format of a service or an agent bearer; the dev MCP token must have neither (§3). */
export function hasBearerFormat(value: string): boolean {
  return SERVICE_BEARER.test(value) || AGENT_BEARER.test(value);
}
