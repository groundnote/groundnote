import { ENTRY_KINDS, type EntryKind } from "../kinds.js";
import type { KindRenderer, KindRenderers, RenderableEntry } from "../ports.js";

/** A renderer that says the kind and the statement, so a test can see which one ran. */
export function fakeKindRenderer(kind: EntryKind): KindRenderer {
  return { kind, line: (entry: RenderableEntry) => `[${kind}] ${entry.line.statement}`, label: () => kind };
}

export function fakeKindRenderers(): KindRenderers {
  return Object.fromEntries(ENTRY_KINDS.map((kind) => [kind, fakeKindRenderer(kind)])) as Record<EntryKind, KindRenderer>;
}
