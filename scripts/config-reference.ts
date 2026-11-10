import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import type { JSONSchema } from "zod/v4/core";
import { ConfigFile } from "../src/config/file.js";

/**
 * Renders docs/guide/configuration-reference.md from the Zod schema of `groundnote.json`, so the reference
 * has one source. `--check` compares instead of writing; both refuse a field without a description.
 */

type Node = JSONSchema.JSONSchema;

interface Row {
  key: string;
  type: string;
  required: boolean;
  default: string;
  limits: string;
  description: string;
}

interface Table {
  title: string;
  rows: Row[];
}

interface Section {
  key: string;
  main: Table;
  variants: Table[];
}

export const REFERENCE_PATH = join(import.meta.dirname, "..", "docs", "guide", "configuration-reference.md");

const HEADER = `# Configuration reference

> Generated from \`src/config\` by \`pnpm docs:config\`; do not edit by hand.

Groundnote reads one JSON file, \`groundnote.json\`, from the path in \`GROUNDNOTE_CONFIG\` (default
\`./groundnote.json\`). It holds no secrets: secrets come from environment variables. The file is validated
at start: an invalid file, an unknown key or a missing required key refuses the start and names the path of
every problem. This page lists every key with its type, default and limits. Checks that span several keys,
such as a scope named under \`approval\` that is not in \`scopes\`, are not shown here; the start names them
the same way. For explanations, examples and the environment variables, see [Configuration](../configuration.md).

Columns: **Required** means the key must be written when its parent is present; a key with a default can be
left out. **Default** is the value used when the key is left out. Keys under \`<key>\` belong to a map whose
keys you choose (a scope name, a status name).
`;

/** A code span that survives backticks in the text and pipes inside a table cell. */
function code(text: string): string {
  const runs = text.match(/`+/g) ?? [];
  const fence = "`".repeat(Math.max(0, ...runs.map((run) => run.length)) + 1);
  const pad = text.startsWith("`") || text.endsWith("`") ? " " : "";
  return `${fence}${pad}${text.replaceAll("|", "\\|")}${pad}${fence}`;
}

function cell(text: string): string {
  return text.replaceAll("|", "\\|").replaceAll("\n", " ");
}

function isNode(value: unknown): value is Node {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function optionsOf(node: Node): Node[] {
  return node.oneOf ?? node.anyOf ?? [];
}

function nonNull(node: Node): Node[] {
  return optionsOf(node).filter((option) => option.type !== "null");
}

function isNullable(node: Node): boolean {
  return (Array.isArray(node.type) && node.type.includes("null")) || optionsOf(node).some((option) => option.type === "null");
}

function itemsOf(node: Node): Node | undefined {
  return isNode(node.items) ? node.items : undefined;
}

function scalarType(node: Node): string {
  if (node.const !== undefined) return typeof node.const === "string" ? "string" : node.const === null ? "null" : typeof node.const;
  const types = (Array.isArray(node.type) ? node.type : node.type === undefined ? [] : [node.type]).filter((t) => t !== "null");
  if (types.includes("array")) {
    if (node.prefixItems !== undefined) {
      const items = node.prefixItems.filter(isNode).map(scalarType);
      return `array of ${String(items.length)} ${[...new Set(items)].map((item) => `${item}s`).join(" or ")}`;
    }
    const items = itemsOf(node);
    return items === undefined ? "array" : `array of ${typeOf(items)}`;
  }
  if (types.includes("object") && node.properties === undefined && isNode(node.additionalProperties)) {
    return `map of ${typeOf(node.additionalProperties)}`;
  }
  return types.length === 0 && node.type === "null" ? "null" : types.join(" or ");
}

function typeOf(node: Node): string {
  const options = nonNull(node);
  const base =
    options.length === 0
      ? scalarType(node)
      : options.length > 1 && options.every((option) => option.type === "object")
        ? "object (variants)"
        : [...new Set(options.map(typeOf))].join(" or ");
  return isNullable(node) ? `${base} or null` : base;
}

function count(n: number, noun: string): string {
  return `${String(n)} ${noun}${n === 1 ? "" : "s"}`;
}

function range(min: number | undefined, max: number | undefined, noun: string): string[] {
  if (min !== undefined && min === max) return [`exactly ${count(min, noun)}`];
  if (min !== undefined && max !== undefined) return [`${String(min)} to ${String(max)} ${noun}s`];
  if (min !== undefined) return [`at least ${count(min, noun)}`];
  if (max !== undefined) return [`at most ${count(max, noun)}`];
  return [];
}

function numberLimits(node: Node): string[] {
  const parts: string[] = [];
  const bound = (value: number | boolean | undefined) => typeof value === "number" && Math.abs(value) < Number.MAX_SAFE_INTEGER;
  if (bound(node.minimum) && bound(node.maximum)) parts.push(`${String(node.minimum)} to ${String(node.maximum)}`);
  else if (bound(node.minimum)) parts.push(`at least ${String(node.minimum)}`);
  else if (bound(node.maximum)) parts.push(`at most ${String(node.maximum)}`);
  if (bound(node.exclusiveMinimum)) parts.push(`more than ${String(node.exclusiveMinimum)}`);
  if (bound(node.exclusiveMaximum)) parts.push(`less than ${String(node.exclusiveMaximum)}`);
  return parts;
}

function limitsOf(node: Node): string[] {
  const options = nonNull(node);
  if (options.length > 0 && !options.every((option) => option.type === "object")) {
    const each = options.map((option) => limitsOf(option).join(", ")).filter((text) => text !== "");
    return each.length > 1 ? [each.join("; or ")] : each;
  }
  const parts: string[] = [];
  if (node.const !== undefined) parts.push(code(JSON.stringify(node.const)));
  if (node.enum !== undefined) parts.push(`one of ${node.enum.map((value) => code(JSON.stringify(value))).join(", ")}`);
  parts.push(...numberLimits(node));
  parts.push(...range(node.minLength, node.maxLength, "character"));
  if (node.format !== undefined) parts.push(`format ${node.format}`);
  // A format such as uuid carries a pattern of its own that only repeats the format.
  if (node.pattern !== undefined && node.format === undefined) parts.push(`pattern ${code(node.pattern)}`);
  parts.push(...range(node.minItems, node.maxItems, "item"));
  if (node.properties === undefined && isNode(node.additionalProperties)) {
    const keys = isNode(node.propertyNames) ? limitsOf(node.propertyNames).join(", ") : "";
    const values = node.additionalProperties.type === "object" ? "" : limitsOf(node.additionalProperties).join(", ");
    if (keys !== "") parts.push(`keys: ${keys}`);
    if (values !== "") parts.push(`values: ${values}`);
  }
  const element = itemsOf(node) ?? node.prefixItems?.find(isNode);
  if (element !== undefined && element.type !== "object") {
    const inner = limitsOf(element).join(", ");
    if (inner !== "") parts.push(`each: ${inner}`);
  }
  return parts;
}

/** An array default as one code span per item, so a long list wraps between items instead of widening the column. */
function defaultOf(value: unknown): string {
  if (value === undefined) return "";
  if (Array.isArray(value) && value.length > 0) return value.map((item) => code(JSON.stringify(item))).join(", ");
  return code(JSON.stringify(value));
}

function rowOf(key: string, node: Node, required: boolean, missing: string[]): Row {
  if (node.description === undefined || node.description.trim() === "") missing.push(key);
  return {
    key,
    type: typeOf(node),
    required,
    default: defaultOf(node.default),
    limits: limitsOf(node).join(", "),
    description: node.description ?? "",
  };
}

function constOf(variant: Node, key: string): unknown {
  const value = variant.properties?.[key];
  return isNode(value) ? value.const : undefined;
}

/** The discriminators: keys that are a constant in every variant (`kind`; `kind` and `system` for connectors). */
function labelOf(variant: Node, all: readonly Node[]): string {
  const keys = Object.keys(variant.properties ?? {}).filter((key) => all.every((each) => constOf(each, key) !== undefined));
  return keys.map((key) => `${key}: ${JSON.stringify(constOf(variant, key))}`).join(", ");
}

/** Variant objects of a union, nested unions flattened (`connectors[]`: `kind`, then `system`). */
function variantsOf(node: Node): Node[] {
  return nonNull(node).flatMap((option) => (optionsOf(option).length > 0 ? variantsOf(option) : [option]));
}

/** Rows below `path`: object properties, map values, array items; a union of objects becomes variant tables. */
function descend(node: Node, path: string, table: Table, variants: Table[], missing: string[]): void {
  const options = nonNull(node);
  if (options.length > 1 && options.every((option) => option.type === "object" || optionsOf(option).length > 0)) {
    const all = variantsOf(node);
    for (const variant of all) {
      const own: Table = { title: `${code(path)} with ${code(labelOf(variant, all))}`, rows: [] };
      variants.push(own);
      descend(variant, path, own, variants, missing);
    }
    return;
  }
  if (options.length === 1 && options[0] !== undefined) {
    descend(options[0], path, table, variants, missing);
    return;
  }
  // A shorthand next to an object (`max_tokens_per_job`: one number or one per kind): the object's keys stay in this table.
  if (options.length > 1) {
    for (const option of options) if (option.properties !== undefined) descend(option, path, table, variants, missing);
    return;
  }
  if (node.properties !== undefined) {
    const required = new Set(node.required ?? []);
    for (const [key, child] of Object.entries(node.properties)) {
      if (!isNode(child)) continue;
      const childPath = `${path}.${key}`;
      table.rows.push(rowOf(childPath, child, required.has(key), missing));
      descend(child, childPath, table, variants, missing);
    }
    return;
  }
  if (isNode(node.additionalProperties)) {
    descend(node.additionalProperties, `${path}.<key>`, table, variants, missing);
    return;
  }
  const items = itemsOf(node);
  if (items !== undefined) descend(items, `${path}[]`, table, variants, missing);
}

function renderTable(rows: readonly Row[]): string {
  const head = "| Key | Type | Required | Default | Allowed values / limits | Description |\n|---|---|---|---|---|---|";
  const body = rows.map(
    (row) =>
      `| ${code(row.key)} | ${cell(row.type)} | ${row.required ? "yes" : "no"} | ${row.default} | ${row.limits} | ${cell(row.description)} |`,
  );
  return [head, ...body].join("\n");
}

export function configReference(): { markdown: string; missing: string[] } {
  const schema = z.toJSONSchema(ConfigFile, { io: "input", unrepresentable: "any" });
  const missing: string[] = [];
  const required = new Set(schema.required ?? []);
  const sections: Section[] = Object.entries(schema.properties ?? {}).flatMap(([key, node]) => {
    if (!isNode(node)) return [];
    const section: Section = { key, main: { title: key, rows: [rowOf(key, node, required.has(key), missing)] }, variants: [] };
    descend(node, key, section.main, section.variants, missing);
    return [section];
  });
  const body = sections.map((section) =>
    [
      `## ${section.key}`,
      renderTable(section.main.rows),
      ...section.variants.filter((variant) => variant.rows.length > 0).map((variant) => `### ${variant.title}\n\n${renderTable(variant.rows)}`),
    ].join("\n\n"),
  );
  return { markdown: `${HEADER}\n${body.join("\n\n")}\n`, missing };
}

function main(args: readonly string[]): number {
  const { markdown, missing } = configReference();
  if (missing.length > 0) {
    const keys = [...new Set(missing)];
    process.stderr.write(`config reference: ${String(keys.length)} field(s) without a description:\n${keys.map((key) => `  ${key}\n`).join("")}`);
    return 1;
  }
  if (args.includes("--check")) {
    let current = "";
    try {
      current = readFileSync(REFERENCE_PATH, "utf8");
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
    }
    if (current === markdown) return 0;
    process.stderr.write("docs/guide/configuration-reference.md is out of date with src/config: run pnpm docs:config\n");
    return 1;
  }
  writeFileSync(REFERENCE_PATH, markdown);
  return 0;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main(process.argv.slice(2));
}
