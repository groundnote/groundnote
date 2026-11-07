import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { z } from "zod";
import { CommandUsageError, isRecord, type CommandIo } from "./cli-io.js";

/** Flags, `--body` and the client-side schema check shared by the api commands (cli.md §1, §7). */

export const JSON_FLAG = { json: { type: "boolean" } } as const;
export const BODY_FLAG = { body: { type: "string" } } as const;

/** No positional argument. */
export function none(values: readonly string[]): void {
  if (values.length > 0) throw new CommandUsageError(`unexpected argument ${values[0] ?? ""}`);
}

/** Exactly one positional argument. */
export function one(values: readonly string[], what: string): string {
  const [value] = values;
  if (values.length !== 1 || value === undefined) throw new CommandUsageError(values.length > 1 ? `only one ${what} is allowed` : `${what} is required`);
  return value;
}

export function optionalPositional(values: readonly string[], what: string): string | undefined {
  if (values.length > 1) throw new CommandUsageError(`only one ${what} is allowed`);
  return values[0];
}

export function required(value: string | undefined, flag: string): string {
  if (value === undefined) throw new CommandUsageError(`${flag} is required`);
  return value;
}

export function intFlag(value: string | undefined, flag: string): number | undefined {
  if (value === undefined) return undefined;
  if (!/^-?\d{1,15}$/.test(value)) throw new CommandUsageError(`${flag} must be an integer`);
  return Number(value);
}

export function numberFlag(value: string | undefined, flag: string): number | undefined {
  if (value === undefined) return undefined;
  const n = Number(value);
  if (value.trim() === "" || !Number.isFinite(n)) throw new CommandUsageError(`${flag} must be a number`);
  return n;
}

/** `--relation kind:name` → `{kind, name, ref: null}`; the kind is checked by the schema. */
export function relationFlag(value: string): { kind: string; name: string; ref: null } {
  const at = value.indexOf(":");
  if (at <= 0) throw new CommandUsageError("--relation must be <kind>:<name>");
  return { kind: value.slice(0, at), name: value.slice(at + 1), ref: null };
}

/** Reads `--body <file|->` as a JSON object; no `--body` is `{}`. */
export async function readBody(io: CommandIo, spec: string | undefined): Promise<Record<string, unknown>> {
  if (spec === undefined) return {};
  let text: string;
  if (spec === "-") text = await io.stdin.readAll();
  else {
    try {
      text = readFileSync(resolve(io.cwd, spec), "utf8");
    } catch {
      throw new CommandUsageError(`cannot read --body ${spec}`, "body-invalid");
    }
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw new CommandUsageError("--body is not valid JSON", "body-invalid");
  }
  if (!isRecord(json)) throw new CommandUsageError("--body must hold a JSON object", "body-invalid");
  return json;
}

/** The request as sent (`JSON.stringify` of the body with every flag filled) must fit `maxBytes`. */
export function checkBodySize(body: Record<string, unknown>, maxBytes: number): void {
  const bytes = Buffer.byteLength(JSON.stringify(body), "utf8");
  if (bytes > maxBytes) throw new CommandUsageError(`the request body is ${String(bytes)} bytes, larger than ${String(maxBytes)}`, "body-too-large");
}

/** Sets `key` from a flag; a flag for a field the body already has is a usage error, never an override. */
export function setField(body: Record<string, unknown>, key: string, flag: string, value: unknown): void {
  if (value === undefined) return;
  if (Object.hasOwn(body, key)) {
    throw new CommandUsageError(`${flag} sets ${key}, which the body already has`, "flag-conflicts-with-body");
  }
  body[key] = value;
}

/** Fills a field the contract fills when neither the body nor a flag gave it (cli.md §4). */
export function fill(body: Record<string, unknown>, key: string, value: unknown): void {
  if (!Object.hasOwn(body, key)) body[key] = value;
}

/** The final body or query must pass the server's own schema; else exit 2 with the issues. */
export function validate(schema: z.ZodType, value: unknown, what = "the request"): void {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    throw new CommandUsageError(`${what} does not match the server schema`, "validation-failed", parsed.error.issues);
  }
}
