/** The message for the first relation kind outside `graph.relation_kinds`, or undefined when all are allowed (D140). */
export function unknownRelationKind(relations: readonly { kind: string }[], allowed: readonly string[]): string | undefined {
  const unknown = relations.find((r) => !allowed.includes(r.kind));
  return unknown === undefined ? undefined : `relation kind ${unknown.kind} is not configured; allowed: ${allowed.join(", ")}`;
}
