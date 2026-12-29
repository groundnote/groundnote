import { createHash, generateKeyPairSync, randomUUID, sign, type KeyObject } from "node:crypto";

export const DELEGATE_AUD = "groundnote";

export interface PublicJwk {
  kty: "EC";
  crv: "P-256";
  x: string;
  y: string;
}

export interface FrontEndKey {
  jwk: PublicJwk;
  /** The same key with its private part, which no configuration may hold. */
  privateJwk: Record<string, unknown>;
  privateKey: KeyObject;
}

/** A key pair of a front end, made for the running test only. */
export function frontEndKey(): FrontEndKey {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const { x = "", y = "" } = publicKey.export({ format: "jwk" });
  return { jwk: { kty: "EC", crv: "P-256", x, y }, privateJwk: { ...privateKey.export({ format: "jwk" }) }, privateKey };
}

export const bodyHash = (body: string | Uint8Array): string => createHash("sha256").update(body).digest("base64url");

/** Signs any payload, also one no honest front end sends. */
export function signPayload(payload: unknown, key: FrontEndKey, prefix = "v2"): string {
  const text = `${prefix}.${Buffer.from(JSON.stringify(payload)).toString("base64url")}`;
  return `${text}.${sign("sha256", Buffer.from(text), { key: key.privateKey, dsaEncoding: "ieee-p1363" }).toString("base64url")}`;
}

export interface ProofInput {
  method?: string;
  path?: string;
  body?: string;
  sub?: string;
  at: Date;
}

/** The payload an honest front end signs for one request, 60 seconds valid. */
export function proofPayload({ method = "GET", path = "/v1/asks?scope=acme", body = "", sub = "anna@example.org", at }: ProofInput): Record<string, unknown> {
  const iat = Math.floor(at.getTime() / 1000);
  return { aud: DELEGATE_AUD, m: method, p: path, h: bodyHash(body), sub, iat, exp: iat + 60, jti: randomUUID() };
}
