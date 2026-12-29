import { createHash, verify, type KeyObject } from "node:crypto";
import { z } from "zod";

/** The request header that carries the proof. */
export const DELEGATE_PROOF_HEADER = "x-groundnote-proof";
/** Longest validity; a longer one is refused even with a good signature. */
export const PROOF_MAX_LIFETIME_S = 60;
/** How far the issuer's clock may run ahead of this one. */
export const PROOF_CLOCK_TOLERANCE_S = 5;
/** Proofs remembered at once; a full memory refuses, since forgetting one would reopen it. */
export const PROOF_MEMORY_MAX = 1_000;
/** Bounds what one proof can cost before its signature is known; a real one has about 450 characters. */
const PROOF_MAX_CHARS = 4_096;
/** An IEEE P1363 signature of P-256: r and s, 32 bytes each. */
const SIGNATURE_BYTES = 64;
/** Part of the signed text, so a proof of another form of this format never passes as this one. */
const PREFIX = "v2";

/** The payload an issuer signs; the short names are part of the wire format. */
const ProofPayload = z.object({
  aud: z.string().min(1),
  /** Method in upper case. */
  m: z.string().min(1),
  /** Path with query, as received. */
  p: z.string().min(1),
  /** SHA-256 of the body, base64url; of the empty body without one. */
  h: z.string().min(1),
  sub: z.string().min(1),
  iat: z.number().int(),
  exp: z.number().int(),
  jti: z.string().min(1),
});

/** Why a proof or its person was refused: for the log only, the answer is always the same 401. */
export type ProofRefusal =
  | "proof-missing"
  | "proof-malformed"
  | "proof-signature"
  | "proof-audience"
  | "proof-method"
  | "proof-path"
  | "proof-body"
  | "proof-lifetime"
  | "proof-expired"
  | "proof-from-future"
  | "proof-before-start"
  | "proof-replayed"
  | "proof-memory-full";

/** A proof whose signature holds for this request line; its body, its single use and the person are still open. */
export interface OpenedProof {
  readonly payload: Readonly<z.infer<typeof ProofPayload>>;
}

export type Verdict<T> = ({ ok: true } & T) | { ok: false; reason: ProofRefusal };

/** The request line and the proof, as the server received them. */
export interface SignedRequest {
  /** The header {@link DELEGATE_PROOF_HEADER}; sent more than once it arrives joined by commas and is refused as malformed. */
  proof: string | undefined;
  method: string;
  /** The request target exactly as received, path with query; never rebuilt from parsed parts. */
  path: string;
}

/** Only the canonical spelling: free bits in the last character would allow several texts for one proof. */
function fromBase64url(text: string): Buffer | undefined {
  const bytes = Buffer.from(text, "base64url");
  return bytes.toString("base64url") === text ? bytes : undefined;
}

function parsePayload(bytes: Buffer): z.infer<typeof ProofPayload> | undefined {
  let json: unknown;
  try {
    json = JSON.parse(bytes.toString("utf8"));
  } catch {
    return undefined;
  }
  return ProofPayload.safeParse(json).data;
}

/**
 * The proofs already used, in memory. A restart empties it, so {@link ProofVerifier} refuses every proof the process
 * before could have accepted.
 */
class UsedProofs {
  /** `jti` → last second of the proof's validity. */
  private readonly expiryOf = new Map<string, number>();
  /** The latest validity already forgotten: a clock that steps back must not reopen those proofs. */
  private forgottenUpTo = Number.NEGATIVE_INFINITY;

  add(jti: string, exp: number, nowS: number): ProofRefusal | undefined {
    for (const [id, end] of this.expiryOf) {
      if (end + PROOF_CLOCK_TOLERANCE_S >= nowS) continue;
      this.expiryOf.delete(id);
      this.forgottenUpTo = Math.max(this.forgottenUpTo, end);
    }
    if (this.expiryOf.has(jti) || exp <= this.forgottenUpTo) return "proof-replayed";
    if (this.expiryOf.size >= PROOF_MEMORY_MAX) return "proof-memory-full";
    this.expiryOf.set(jti, exp);
    return undefined;
  }
}

/**
 * Verifies a single-use proof `v2.<payload>.<signature>` (ECDSA P-256 with SHA-256): a front end signed exactly this
 * request for one person. In two steps, so a body is read only for a request whose signature holds; each is synchronous,
 * so no second request runs between the last check and the entry that marks the proof as used.
 */
export class ProofVerifier {
  private readonly used = new UsedProofs();
  private readonly startedAtS: number;

  constructor(
    private readonly settings: { aud: string; keys: readonly KeyObject[]; now: () => Date },
  ) {
    this.startedAtS = Math.floor(settings.now().getTime() / 1000);
  }

  /** Everything that needs no body. */
  open(request: SignedRequest): Verdict<{ opened: OpenedProof }> {
    if (request.proof === undefined || request.proof === "") return { ok: false, reason: "proof-missing" };
    const payload = this.signedPayload(request.proof);
    if (typeof payload === "string") return { ok: false, reason: payload };
    const reason = this.mismatch(payload, request) ?? this.outOfTime(payload, this.nowS());
    return reason === undefined ? { ok: true, opened: { payload } } : { ok: false, reason };
  }

  /** The raw bytes of the body, empty without one; the time again, since a body may take long; then the single use. */
  use({ payload }: OpenedProof, body: Uint8Array): Verdict<{ subject: string }> {
    const nowS = this.nowS();
    const reason =
      payload.h === createHash("sha256").update(body).digest("base64url")
        ? (this.outOfTime(payload, nowS) ?? this.used.add(payload.jti, payload.exp, nowS))
        : "proof-body";
    return reason === undefined ? { ok: true, subject: payload.sub } : { ok: false, reason };
  }

  private nowS(): number {
    return Math.floor(this.settings.now().getTime() / 1000);
  }

  /** The payload once its signature holds; nothing of it is read before. */
  private signedPayload(proof: string): z.infer<typeof ProofPayload> | "proof-malformed" | "proof-signature" {
    if (proof.length > PROOF_MAX_CHARS) return "proof-malformed";
    const [prefix, encoded, signed, ...rest] = proof.split(".");
    if (prefix !== PREFIX || encoded === undefined || signed === undefined || rest.length > 0) return "proof-malformed";
    const bytes = fromBase64url(encoded);
    const signature = fromBase64url(signed);
    if (bytes === undefined || signature?.length !== SIGNATURE_BYTES) return "proof-malformed";
    const text = Buffer.from(`${PREFIX}.${encoded}`, "utf8");
    if (!this.settings.keys.some((key) => verify("sha256", text, { key, dsaEncoding: "ieee-p1363" }, signature))) return "proof-signature";
    return parsePayload(bytes) ?? "proof-malformed";
  }

  private mismatch(payload: z.infer<typeof ProofPayload>, request: SignedRequest): ProofRefusal | undefined {
    if (payload.aud !== this.settings.aud) return "proof-audience";
    if (payload.m !== request.method.toUpperCase()) return "proof-method";
    return payload.p === request.path ? undefined : "proof-path";
  }

  private outOfTime({ iat, exp }: z.infer<typeof ProofPayload>, nowS: number): ProofRefusal | undefined {
    if (exp < iat || exp - iat > PROOF_MAX_LIFETIME_S) return "proof-lifetime";
    if (nowS > exp) return "proof-expired";
    if (iat > nowS + PROOF_CLOCK_TOLERANCE_S) return "proof-from-future";
    // The process before could have accepted an `iat` up to the tolerance ahead of this start, and its memory is gone.
    return iat <= this.startedAtS + PROOF_CLOCK_TOLERANCE_S ? "proof-before-start" : undefined;
  }
}
