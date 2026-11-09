/** Ids and refs of section 4.3. */

export const SCOPE_NAME = /^[a-z][a-z0-9-]{1,39}$/;
export const RULE_ID = /^[a-z][a-z0-9-]{1,39}-\d{4,}$/;
export const RULE_REF = /^rule\/[a-z][a-z0-9-]{1,39}-\d{4,}(@[1-9]\d*)?$/;

const RULE_REF_PARTS = /^rule\/([a-z][a-z0-9-]{1,39}-\d{4,})(?:@([1-9]\d*))?$/;
const RULE_ID_PARTS = /^([a-z][a-z0-9-]{1,39})-(\d{4,})$/;

/** `<scope>-<nnnn>`; the number is `rule.seq`, zero-padded to 4. */
export function ruleId(scope: string, seq: number): string {
  if (!SCOPE_NAME.test(scope)) throw new RangeError(`invalid scope name: ${scope}`);
  if (!Number.isInteger(seq) || seq < 1) throw new RangeError(`invalid rule seq: ${String(seq)}`);
  return `${scope}-${String(seq).padStart(4, "0")}`;
}

/** The scope of a rule id (id without the trailing `-\d{4,}`), or null if it is no rule id. */
export function scopeOfRuleId(id: string): string | null {
  return RULE_ID_PARTS.exec(id)?.[1] ?? null;
}

export function ruleRef(id: string, version?: number): string {
  return version === undefined ? `rule/${id}` : `rule/${id}@${String(version)}`;
}

export interface ParsedRuleRef {
  id: string;
  scope: string;
  version: number | null;
}

export function parseRuleRef(ref: string): ParsedRuleRef | null {
  const match = RULE_REF_PARTS.exec(ref);
  const id = match?.[1];
  if (match === null || id === undefined) return null;
  const scope = scopeOfRuleId(id);
  if (scope === null) return null;
  const version = match[2];
  return { id, scope, version: version === undefined ? null : Number(version) };
}

export function sourceRef(sourceId: string): string {
  return `source/${sourceId}`;
}

export function attachmentRef(sourceId: string, n: number): string {
  return `attachment/${sourceId}#${String(n)}`;
}

/**
 * A passage of a Notion page in an answer (D404): `source/<page>@<version>#<passage>`. It names the
 * source version, so a redaction of the page scrubs it like every ref under `source/<page>@`.
 */
export const PASSAGE_REF = /^source\/notion:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}@[1-9]\d*#[1-9]\d*$/;

export function passageRef(sourceId: string, version: number, passageNo: number): string {
  return `${sourceRef(sourceId)}@${String(version)}#${String(passageNo)}`;
}
