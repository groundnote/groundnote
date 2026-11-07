/** Every line terminator a viewer may honour: CRLF, CR, NEL, LINE and PARAGRAPH SEPARATOR. */
const TERMINATORS = /\r\n|[\r\n\u0085\u2028\u2029]/g;

export function normalizeLines(text: string): string {
  return text.replace(TERMINATORS, "\n");
}

/** Backslash-escapes the Markdown and HTML characters that could form links, tags, code or cells. */
function escapeMarkdown(text: string): string {
  return text.replace(/[\\`|[\]<>]/g, (c) => `\\${c}`);
}

/** A YAML 1.2 value as JSON (JSON is valid YAML), with the separators YAML 1.1 reads as breaks escaped. */
export function yamlValue(value: unknown): string {
  return JSON.stringify(value).replace(/[\u0085\u2028\u2029]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

/** Every line of foreign text as an escaped Markdown block quote: no heading, link, tag or list. */
export function quoteBlock(text: string): string {
  return normalizeLines(text)
    .split("\n")
    .map((line) => (line === "" ? ">" : `> ${escapeMarkdown(line)}`))
    .join("\n");
}

/** Foreign text on one escaped line, safe inside a table cell or list item. */
export function inlineCell(text: string): string {
  return escapeMarkdown(normalizeLines(text).replace(/\s*\n\s*/g, " "));
}
/** An instant in the instance zone with its abbreviation, e.g. `2026-03-12 10:14 CET`. */
export function formatInZone(instant: string, zone: string): string {
  const date = new Date(instant);
  if (Number.isNaN(date.getTime())) throw new RangeError(`invalid instant: ${instant}`);
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: zone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
    timeZoneName: "short",
  }).formatToParts(date);
  const part = (type: Intl.DateTimeFormatPartTypes): string => parts.find((p) => p.type === type)?.value ?? "";
  return `${part("year")}-${part("month")}-${part("day")} ${part("hour")}:${part("minute")} ${part("timeZoneName")}`;
}
