import { z } from "zod";
import { parseRuleRef, type ParsedRuleRef } from "../../domain/ids.js";
import { RuleRefInput } from "../../domain/schemas.js";

/** Input of `read_rule` and `provenance`: `rule/<id>` or the bare id, each with or without `@<version>`. */
export const RefInput = z.object({ ref: RuleRefInput.describe("rule/<id> or the bare id, optionally with @<version>") }).strict();

export function parseRef(ref: string): ParsedRuleRef {
  const parsed = parseRuleRef(ref);
  if (parsed === null) throw new Error("rule ref without id passed validation");
  return parsed;
}
