import { createPublicKey, type KeyObject } from "node:crypto";
import { z } from "zod";
import { ScopeName } from "./scope-name.js";

/** 32 bytes in canonical base64url: the last of 43 characters carries four bits, so only these can end it. */
const Coordinate = z.string().regex(/^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/, "must be 32 bytes in base64url");

/** The public key as Node reads it; throws for a point that does not lie on the curve. */
export function delegatePublicKey(jwk: { kty: "EC"; crv: "P-256"; x: string; y: string }): KeyObject {
  return createPublicKey({ key: { kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y }, format: "jwk" });
}

function isCurvePoint(jwk: Parameters<typeof delegatePublicKey>[0]): boolean {
  try {
    delegatePublicKey(jwk);
    return true;
  } catch {
    return false;
  }
}

/** No message here names a value: a private key pasted by mistake must not reach the log. */
const DelegateKey = z
  .strictObject(
    {
      kty: z.literal("EC").meta({ description: "Key type; only `EC`." }),
      crv: z.literal("P-256").meta({ description: "Curve; only `P-256`." }),
      x: Coordinate.meta({ description: "The point's x coordinate, base64url." }),
      y: Coordinate.meta({ description: "The point's y coordinate, base64url." }),
      alg: z.literal("ES256").optional().meta({ description: "Algorithm the key is meant for, if the file names one." }),
      use: z.literal("sig").optional().meta({ description: "Use the key is meant for, if the file names one." }),
      kid: z.string().min(1).optional().meta({ description: "Your own name for the key; Groundnote does not read it." }),
    },
    {
      error: (issue) =>
        issue.code === "unrecognized_keys" && issue.keys.includes("d")
          ? "holds a private key (`d`); put only the public key here and make a new pair"
          : undefined,
    },
  )
  .refine(isCurvePoint, { error: "is not a point on P-256" });

export const DelegateConfig = z
  .object({
    aud: z.string().min(1).meta({ description: "Audience a proof must name, such as `groundnote`; a proof made for another service is refused." }),
    keys: z
      .array(DelegateKey)
      .min(1)
      .max(2)
      .refine((keys) => new Set(keys.map((key) => `${key.x}.${key.y}`)).size === keys.length, { error: "must not repeat a key" })
      .meta({ description: "Public keys (JWK, EC P-256) a proof may be signed with; a second one only while you replace the first. A private key refuses the start." }),
    scopes: z.array(ScopeName).min(1).refine((scopes) => new Set(scopes).size === scopes.length, { error: "must not repeat a scope" }).meta({
      description: "Scopes the front end may reach; a person reaches one only if their own grant names it too. Each must be one of `scopes`.",
    }),
  })
  .strict();
export type DelegateConfig = z.infer<typeof DelegateConfig>;

/** Every scope under `access.delegate.scopes` must be one of `scopes`. */
export function checkDelegate(
  config: { scopes: readonly { name: string }[]; access?: { delegate?: DelegateConfig | undefined } | undefined },
  ctx: z.core.$RefinementCtx,
): void {
  for (const [index, scope] of (config.access?.delegate?.scopes ?? []).entries()) {
    if (config.scopes.some((s) => s.name === scope)) continue;
    ctx.addIssue({ code: "custom", path: ["access", "delegate", "scopes", index], message: "names no scope of `scopes`" });
  }
}
