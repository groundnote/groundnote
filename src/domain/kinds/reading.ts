import { StoredReading, type Reading, type ReadingOrigin } from "../../contracts/kinds.js";

/** The stored form of reading fields one writer supplied; `null` for a proposal without them. */
export function storedReading(reading: Reading | null, origin: ReadingOrigin): StoredReading | null {
  if (reading === null) return null;
  return StoredReading.parse({
    context: { value: reading.context, origin },
    questions: { value: reading.questions, origin },
    applies_when: reading.applies_when === null ? null : { value: reading.applies_when, origin },
  });
}

/** A person's correction on the approval page or through a decision. */
export function personReading(reading: Reading): StoredReading {
  const stored = storedReading(reading, "person");
  if (stored === null) throw new Error("unreachable");
  return stored;
}

/** Parses the column; a value that no longer parses counts as none rather than as foreign text. */
export function readStoredReading(column: string | null): StoredReading | null {
  if (column === null) return null;
  const parsed = StoredReading.safeParse(JSON.parse(column));
  return parsed.success ? parsed.data : null;
}

/** The texts of the fields, for the detectors and the index. */
export function readingTexts(reading: StoredReading | null): { field: string; text: string }[] {
  if (reading === null) return [];
  const texts: { field: string; text: string }[] = [];
  if (reading.context !== null) texts.push({ field: "reading.context", text: reading.context.value });
  for (const q of reading.questions?.value ?? []) texts.push({ field: "reading.questions", text: q.text });
  if (reading.applies_when !== null) texts.push({ field: "reading.applies_when", text: reading.applies_when.value });
  return texts;
}
