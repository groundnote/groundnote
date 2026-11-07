import { z } from "zod";
import { ScopeName } from "../config/file.js";

/** Answer schemas of the backup run (architecture 11.1) and the restore probe (11.2); the ops listener sends them, the CLI parses them. */

const Instant = z.iso.datetime();

export const Check = z.object({ check: z.string(), ok: z.boolean(), detail: z.string().optional() });
export type Check = z.infer<typeof Check>;

const RunItem = z.object({
  ok: z.boolean(),
  file: z.string(),
  bytes: z.number().int().nullable(),
  detail: z.string().optional(),
  /** The key this copy is encrypted to and the hash of its ciphertext, when it was written. */
  key_id: z.string().optional(),
  sha256: z.string().optional(),
});

export const RunAnswer = z.object({
  ok: z.boolean(),
  kind: z.enum(["copy", "litestream"]),
  ran: z.boolean(),
  started_at: Instant,
  finished_at: Instant,
  message: z.string().optional(),
  ops: RunItem.nullable(),
  scopes: z.array(RunItem.extend({ scope: ScopeName })),
});
export type RunAnswer = z.infer<typeof RunAnswer>;

export const ProbeAnswer = z.object({
  ok: z.boolean(),
  kind: z.enum(["copy", "litestream"]),
  checked_at: Instant,
  ops: z.object({ ok: z.boolean(), checks: z.array(Check), key_id: z.string().nullable() }),
  scopes: z.array(
    z.object({
      scope: ScopeName,
      ok: z.boolean(),
      checks: z.array(Check),
      exceptions: z.array(z.string()),
      export: z.object({ file: z.string(), bytes: z.number().int(), sha256: z.string() }).nullable(),
    }),
  ),
});
export type ProbeAnswer = z.infer<typeof ProbeAnswer>;
