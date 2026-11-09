/** Ids, refs and link endpoints of the knowledge graph (docs/graph.md §2). */

const SCOPE = "[a-z][a-z0-9-]{1,39}";
/** The mail part is `MailId` (domain/schemas.ts): printable ASCII without `<>`, ≤ 998 with brackets. */
const SOURCE_ID = "(?:jamie:[A-Za-z0-9._-]{1,200}|mail:<[\\x21-\\x3B\\x3D\\x3F-\\x7E]{1,996}>|chat:[A-Za-z0-9._:@-]{1,300}:[A-Za-z0-9._-]{1,100})";
/** A Notion page can be redacted (its passages hold text, D403) but is no endpoint of a graph link. */
const NOTION_PAGE_ID = "notion:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";

export const ENTITY_ID = new RegExp(`^${SCOPE}-e\\d{4,}$`);
export const ENTITY_REF = new RegExp(`^entity\\/${SCOPE}-e\\d{4,}(@[1-9]\\d*)?$`);
export const LINK_ID = new RegExp(`^${SCOPE}-l\\d{4,}$`);
export const LINK_REF = new RegExp(`^link\\/${SCOPE}-l\\d{4,}$`);
/** A rule, entity or source ref without a version; `source/manual:…` holds no content of its own (docs/redaction.md §1). */
export const RULE_TARGET = new RegExp(`^rule\\/${SCOPE}-\\d{4,}$`);
export const ENTITY_TARGET = new RegExp(`^entity\\/${SCOPE}-e\\d{4,}$`);
export const SOURCE_TARGET = new RegExp(`^source\\/(?:${SOURCE_ID}|${NOTION_PAGE_ID})$`);
export const REVIEW_ID = new RegExp(`^${SCOPE}-r\\d{4,}$`);
export const ENDPOINT = new RegExp(
  `^(?:rule\\/${SCOPE}-\\d{4,}|source\\/${SOURCE_ID}|attachment\\/${SOURCE_ID}#[1-9]\\d*|entity\\/${SCOPE}-e\\d{4,})$`,
);

const LINK_ID_PARTS = new RegExp(`^(${SCOPE})-l\\d{4,}$`);
const ENTITY_ID_PARTS = new RegExp(`^(${SCOPE})-e\\d{4,}$`);
const ENTITY_REF_PARTS = new RegExp(`^entity\\/(${SCOPE}-e\\d{4,})(?:@([1-9]\\d*))?$`);
const RULE_PARTS = new RegExp(`^rule\\/((${SCOPE})-\\d{4,})$`);
const SOURCE_PARTS = new RegExp(`^source\\/(${SOURCE_ID})$`);
const ATTACHMENT_PARTS = new RegExp(`^attachment\\/(${SOURCE_ID})#([1-9]\\d*)$`);

function numbered(scope: string, letter: "e" | "l" | "r", seq: number): string {
  if (!new RegExp(`^${SCOPE}$`).test(scope)) throw new RangeError(`invalid scope name: ${scope}`);
  if (!Number.isInteger(seq) || seq < 1) throw new RangeError(`invalid seq: ${String(seq)}`);
  return `${scope}-${letter}${String(seq).padStart(4, "0")}`;
}

export const entityId = (scope: string, seq: number): string => numbered(scope, "e", seq);
export const linkId = (scope: string, seq: number): string => numbered(scope, "l", seq);
export const reviewId = (scope: string, seq: number): string => numbered(scope, "r", seq);

export function entityRef(id: string, version?: number): string {
  return version === undefined ? `entity/${id}` : `entity/${id}@${String(version)}`;
}

export function linkRef(id: string): string {
  return `link/${id}`;
}

/** The scope of an entity id, or null if it is none. */
export function scopeOfEntityId(id: string): string | null {
  return ENTITY_ID_PARTS.exec(id)?.[1] ?? null;
}

/** The scope of a link id, or null if it is none. */
export function scopeOfLinkId(id: string): string | null {
  return LINK_ID_PARTS.exec(id)?.[1] ?? null;
}

export function parseEntityRef(ref: string): { id: string; version: number | null } | null {
  const match = ENTITY_REF_PARTS.exec(ref);
  const id = match?.[1];
  if (match === null || id === undefined) return null;
  const version = match[2];
  return { id, version: version === undefined ? null : Number(version) };
}

export type Endpoint =
  | { kind: "rule"; ref: string; id: string; scope: string }
  | { kind: "entity"; ref: string; id: string; scope: string }
  | { kind: "source"; ref: string; sourceId: string }
  | { kind: "attachment"; ref: string; sourceId: string; n: number };

/** Parses a versionless endpoint; rule and entity ends carry their scope, sources do not (D61). */
export function parseEndpoint(ref: string): Endpoint | null {
  const rule = RULE_PARTS.exec(ref);
  if (rule?.[1] !== undefined && rule[2] !== undefined) return { kind: "rule", ref, id: rule[1], scope: rule[2] };
  const entity = ENTITY_REF_PARTS.exec(ref);
  if (entity?.[1] !== undefined && entity[2] === undefined) {
    const scope = scopeOfEntityId(entity[1]);
    if (scope !== null) return { kind: "entity", ref, id: entity[1], scope };
  }
  const source = SOURCE_PARTS.exec(ref);
  if (source?.[1] !== undefined) return { kind: "source", ref, sourceId: source[1] };
  const attachment = ATTACHMENT_PARTS.exec(ref);
  if (attachment?.[1] !== undefined && attachment[2] !== undefined) {
    return { kind: "attachment", ref, sourceId: attachment[1], n: Number(attachment[2]) };
  }
  return null;
}
