import { sign } from "node:crypto";
import { describe, expect, it } from "vitest";
import { PROOF_MEMORY_MAX, ProofVerifier, type SignedRequest } from "../../src/auth/delegate-proof.js";
import { delegatePublicKey } from "../../src/config/delegate.js";
import { NOW } from "../support/db.js";
import { bodyHash, DELEGATE_AUD, frontEndKey, proofPayload, signPayload, type FrontEndKey, type PublicJwk } from "../support/delegate.js";

const key = frontEndKey();
const PATH = "/v1/asks?scope=acme";
const EMPTY = new Uint8Array();

/** A verifier started at `NOW` with a clock the test moves; it stands a minute after the start. */
function setup(keys: readonly PublicJwk[] = [key.jwk]): { verifier: ProofVerifier; at: () => Date; pass: (seconds: number) => void } {
  let now = NOW.getTime();
  const verifier = new ProofVerifier({ aud: DELEGATE_AUD, keys: keys.map(delegatePublicKey), now: () => new Date(now) });
  const pass = (seconds: number): void => {
    now += seconds * 1000;
  };
  pass(60);
  return { verifier, at: () => new Date(now), pass };
}

type Whole = SignedRequest & { body: Uint8Array };
/** Both steps, as the server takes them for one request. */
function check(verifier: ProofVerifier, { body, ...request }: Whole): unknown {
  const opened = verifier.open(request);
  return opened.ok ? verifier.use(opened.opened, body) : opened;
}
const get = (proof: string | undefined, overrides: Partial<Whole> = {}): Whole => ({ proof, method: "GET", path: PATH, body: EMPTY, ...overrides });
const refused = (reason: string) => ({ ok: false, reason });
const ACCEPTED = { ok: true, subject: "anna@example.org" };

/** The verdict on an honest payload with `changes`, signed with `by`. */
function verdictOn(changes: Record<string, unknown>, by: FrontEndKey = key): unknown {
  const { verifier, at } = setup();
  return check(verifier, get(signPayload({ ...proofPayload({ at: at() }), ...changes }, by)));
}

describe("a proof made by the issuer of the front end", () => {
  // Fixed vector: signed once by that issuer's own code with a key that was thrown away. It holds the wire format.
  const jwk = { kty: "EC", crv: "P-256", x: "Z1_X7iD2D57gaOVkKrr8BnVG4fe1nLQicD3MTxjN0cM", y: "kLdWTiUiYFw0Fcj5gLu3k_UqhVpfp31Ejvux3MnICYo" } as const;
  const issuedAt = Date.parse("2026-11-08T12:00:00Z");
  const GET_PROOF =
    "v2.eyJhdWQiOiJncm91bmRub3RlIiwibSI6IkdFVCIsInAiOiIvdjEvYXNrcz9zY29wZT1hY21lJmxpbWl0PTUiLCJoIjoiNDdERVFwajhIQlNhLV9USW1XLTVKQ2V1UWVSa201Tk1wSldaRzNoU3VGVSIsInN1YiI6ImFubmFAZXhhbXBsZS5vcmciLCJpYXQiOjE3OTQxMzkyMDAsImV4cCI6MTc5NDEzOTI2MCwianRpIjoiMjUyNzFiYTAtNmMzOS00YzhkLTgyMTEtOTBiZDI4ZmMxNzZkIn0.5Jk5v4_nJ6HODbFtvz0DAtPSp3dtvbYtqXG9YrfSUga6T1pBrjfkZ0UNNgmjmfj8HHPjqpYPDe3ftJaD3KDP9w";
  const POST_PROOF =
    "v2.eyJhdWQiOiJncm91bmRub3RlIiwibSI6IlBPU1QiLCJwIjoiL3YxL2Fza3MvNy9hbnN3ZXIiLCJoIjoieWc3V1ZEeEkyY3dIU2F6Qng3STlvTTEwaUxNZkdsRDhuRzQza1NWWHh5MCIsInN1YiI6ImFubmFAZXhhbXBsZS5vcmciLCJpYXQiOjE3OTQxMzkyMDAsImV4cCI6MTc5NDEzOTI2MCwianRpIjoiZWQ1ZmY1MmYtY2YyMi00ZmMwLWE4YWItYTU5NzdkZTdmNzk3In0.G5IPCrWc2UwpQLOaCsRw74sCwCy2DGAprd3mtjgLMyeihfsdyPWgbJKt0gr-xk5IkQbbhuvrDXqRNcLU_PORmQ";
  const body = '{"scope":"acme","ref":"rule/acme-0001@1","answer":"yes","note":"Größe"}';

  function verifier(): ProofVerifier {
    let now = issuedAt - 60_000;
    const v = new ProofVerifier({ aud: DELEGATE_AUD, keys: [delegatePublicKey(jwk)], now: () => new Date(now) });
    now = issuedAt + 1_000;
    return v;
  }

  it("verifies without a body and with one that is not ASCII", () => {
    expect(check(verifier(), { proof: GET_PROOF, method: "GET", path: "/v1/asks?scope=acme&limit=5", body: EMPTY })).toEqual(ACCEPTED);
    expect(check(verifier(), { proof: POST_PROOF, method: "POST", path: "/v1/asks/7/answer", body: Buffer.from(body) })).toEqual(ACCEPTED);
  });

  it("does not verify for another ask", () => {
    expect(check(verifier(), { proof: POST_PROOF, method: "POST", path: "/v1/asks/8/answer", body: Buffer.from(body) })).toEqual(refused("proof-path"));
  });
});

describe("the request a proof was signed for", () => {
  it("is accepted, also with the method in lower case", () => {
    expect(verdictOn({})).toEqual(ACCEPTED);
    const { verifier, at } = setup();
    expect(check(verifier, get(signPayload(proofPayload({ at: at() }), key), { method: "get" }))).toEqual(ACCEPTED);
  });

  it.each([
    ["another path", { path: "/v1/asks/1/answer?scope=acme" }, "proof-path"],
    ["another query", { path: "/v1/asks?scope=beta" }, "proof-path"],
    ["an added query", { path: `${PATH}&limit=20` }, "proof-path"],
    ["the same query spelt otherwise", { path: "/v1/asks?scope=%61cme" }, "proof-path"],
    ["another method", { method: "POST" }, "proof-method"],
    ["another body", { body: Buffer.from("{}") }, "proof-body"],
  ])("is not %s", (_label, overrides, reason) => {
    const { verifier, at } = setup();
    expect(check(verifier, get(signPayload(proofPayload({ at: at() }), key), overrides))).toEqual(refused(reason));
  });

  it("is not one for another service", () => {
    expect(verdictOn({ aud: "another-service" })).toEqual(refused("proof-audience"));
  });
});

describe("the signature", () => {
  it("is refused from an unknown key", () => {
    expect(verdictOn({}, frontEndKey())).toEqual(refused("proof-signature"));
  });

  it("is accepted from either key while one replaces the other, and only then", () => {
    const next = frontEndKey();
    const both = setup([key.jwk, next.jwk]);
    for (const by of [key, next]) expect(check(both.verifier, get(signPayload(proofPayload({ at: both.at() }), by)))).toEqual(ACCEPTED);
    const after = setup([next.jwk]);
    expect(check(after.verifier, get(signPayload(proofPayload({ at: after.at() }), key)))).toEqual(refused("proof-signature"));
  });

  it("covers the payload: a changed one is refused before any field is read", () => {
    const { verifier, at } = setup();
    const [prefix, , signature] = signPayload(proofPayload({ at: at() }), key).split(".");
    const forged = Buffer.from(JSON.stringify({ ...proofPayload({ at: at() }), aud: "x", sub: "bob@example.org" })).toString("base64url");
    expect(check(verifier, get(`${String(prefix)}.${forged}.${String(signature)}`))).toEqual(refused("proof-signature"));
  });

  it("is refused in DER form", () => {
    const { verifier, at } = setup();
    const text = signPayload(proofPayload({ at: at() }), key).split(".").slice(0, 2).join(".");
    const der = sign("sha256", Buffer.from(text), key.privateKey).toString("base64url");
    expect(check(verifier, get(`${text}.${der}`))).toEqual(refused("proof-malformed"));
  });
});

describe("the form", () => {
  const { at } = setup();
  const valid = signPayload(proofPayload({ at: at() }), key);
  const [prefix = "", payload = "", signature = ""] = valid.split(".");
  // The last character of a 64-byte value carries two bits; the next letter decodes to the same bytes.
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
  const twin = signature.slice(0, -1) + String(alphabet[alphabet.indexOf(signature.slice(-1)) + 1]);

  it("would let the twin of a signature pass if only its bytes counted", () => {
    expect(Buffer.from(twin, "base64url").equals(Buffer.from(signature, "base64url"))).toBe(true);
  });

  it.each([
    ["none", undefined, "proof-missing"],
    ["an empty one", "", "proof-missing"],
    ["two parts", `${prefix}.${payload}`, "proof-malformed"],
    ["four parts", `${valid}.x`, "proof-malformed"],
    ["another version", `v1.${payload}.${signature}`, "proof-malformed"],
    ["a signature not in canonical base64url", `${prefix}.${payload}.${twin}`, "proof-malformed"],
    ["padding", `${valid}==`, "proof-malformed"],
    ["a payload outside the alphabet", `${prefix}.${payload}+.${signature}`, "proof-malformed"],
    ["a short signature", `${prefix}.${payload}.${signature.slice(4)}`, "proof-malformed"],
    ["no signature", `${prefix}.${payload}.`, "proof-malformed"],
    ["more than 4096 characters", signPayload({ ...proofPayload({ at: at() }), extra: "x".repeat(4_096) }, key), "proof-malformed"],
    ["a signed text of another version", signPayload(proofPayload({ at: at() }), key, "v3").replace(/^v3/, "v2"), "proof-signature"],
  ])("refuses %s", (_label, proof, reason) => {
    expect(check(setup().verifier, get(proof))).toEqual(refused(reason));
  });

  it("refuses a header sent twice, which arrives joined", () => {
    const headers = new Headers();
    headers.append("x-groundnote-proof", valid);
    headers.append("x-groundnote-proof", valid);
    expect(check(setup().verifier, get(headers.get("x-groundnote-proof") ?? undefined))).toEqual(refused("proof-malformed"));
  });

  it.each([
    ["no object", "text"],
    ["a missing field", { aud: DELEGATE_AUD }],
    ["an empty jti", { ...proofPayload({ at: at() }), jti: "" }],
    ["a time that is no integer", { ...proofPayload({ at: at() }), iat: 1.5 }],
    ["a time as text", { ...proofPayload({ at: at() }), exp: "1" }],
  ])("refuses a signed payload with %s", (_label, signedPayload) => {
    expect(check(setup().verifier, get(signPayload(signedPayload, key)))).toEqual(refused("proof-malformed"));
  });
});

describe("the time", () => {
  it("is over after the last second of `exp`", () => {
    const { verifier, at, pass } = setup();
    const [first, late] = [signPayload(proofPayload({ at: at() }), key), signPayload(proofPayload({ at: at() }), key)];
    pass(60);
    expect(check(verifier, get(first))).toEqual(ACCEPTED);
    pass(1);
    expect(check(verifier, get(late))).toEqual(refused("proof-expired"));
  });

  it("may start 5 seconds ahead, not 6", () => {
    const iat = Math.floor(setup().at().getTime() / 1000);
    expect(verdictOn({ iat: iat + 5, exp: iat + 65 })).toEqual(ACCEPTED);
    expect(verdictOn({ iat: iat + 6, exp: iat + 66 })).toEqual(refused("proof-from-future"));
  });

  it("spans at most 60 seconds and never backwards", () => {
    const iat = Math.floor(setup().at().getTime() / 1000);
    expect(verdictOn({ iat, exp: iat + 61 })).toEqual(refused("proof-lifetime"));
    expect(verdictOn({ iat: iat + 1, exp: iat })).toEqual(refused("proof-lifetime"));
  });

  it("is asked again once the body is in", () => {
    const { verifier, at, pass } = setup();
    const opened = verifier.open(get(signPayload(proofPayload({ at: at() }), key)));
    if (!opened.ok) throw new Error(opened.reason);
    pass(61);
    expect(verifier.use(opened.opened, EMPTY)).toEqual(refused("proof-expired"));
  });

  it("does not reach back before the start, nor to what the process before could have accepted", () => {
    const start = NOW.getTime() / 1000;
    const { verifier, pass } = setup();
    pass(-50);
    const issued = (iat: number): unknown => check(verifier, get(signPayload({ ...proofPayload({ at: NOW }), iat, exp: iat + 60 }, key)));
    expect(issued(start - 1)).toEqual(refused("proof-before-start"));
    expect(issued(start + 5)).toEqual(refused("proof-before-start"));
    expect(issued(start + 6)).toEqual(ACCEPTED);
  });
});

describe("single use", () => {
  it("refuses a proof the second time, to its last second", () => {
    const { verifier, at, pass } = setup();
    const proof = signPayload(proofPayload({ at: at() }), key);
    expect(check(verifier, get(proof))).toEqual(ACCEPTED);
    expect(check(verifier, get(proof))).toEqual(refused("proof-replayed"));
    pass(60);
    expect(check(verifier, get(proof))).toEqual(refused("proof-replayed"));
  });

  it("holds for two requests opened with one proof before either body is in", () => {
    const { verifier, at } = setup();
    const proof = signPayload(proofPayload({ at: at() }), key);
    const [first, second] = [verifier.open(get(proof)), verifier.open(get(proof))];
    if (!first.ok || !second.ok) throw new Error("expected both to open");
    expect(verifier.use(second.opened, EMPTY)).toEqual(ACCEPTED);
    expect(verifier.use(first.opened, EMPTY)).toEqual(refused("proof-replayed"));
  });

  it("goes by `jti`, not by the text", () => {
    const { verifier, at } = setup();
    const payload = proofPayload({ at: at() });
    expect(check(verifier, get(signPayload(payload, key)))).toEqual(ACCEPTED);
    expect(check(verifier, get(signPayload(payload, key)))).toEqual(refused("proof-replayed"));
  });

  it("does not use up a proof sent with another request", () => {
    const { verifier, at } = setup();
    const proof = signPayload(proofPayload({ at: at() }), key);
    expect(check(verifier, get(proof, { path: "/v1/asks?scope=beta" }))).toEqual(refused("proof-path"));
    expect(check(verifier, get(proof))).toEqual(ACCEPTED);
  });

  it("refuses everything while the memory is full and goes on once proofs have ended", () => {
    const { verifier, at, pass } = setup();
    const next = (): unknown => check(verifier, get(signPayload(proofPayload({ at: at() }), key)));
    for (let i = 0; i < PROOF_MEMORY_MAX; i++) expect(next()).toEqual(ACCEPTED);
    expect(next()).toEqual(refused("proof-memory-full"));
    pass(65);
    expect(next()).toEqual(refused("proof-memory-full"));
    pass(1);
    expect(next()).toEqual(ACCEPTED);
  });

  it("does not reopen a forgotten proof when the clock steps back", () => {
    const { verifier, at, pass } = setup();
    const proof = signPayload(proofPayload({ at: at() }), key);
    expect(check(verifier, get(proof))).toEqual(ACCEPTED);
    pass(66);
    expect(check(verifier, get(signPayload(proofPayload({ at: at() }), key)))).toEqual(ACCEPTED);
    pass(-10);
    expect(check(verifier, get(proof))).toEqual(refused("proof-replayed"));
  });

  it("hashes the body as bytes", () => {
    const { verifier, at } = setup();
    const body = Uint8Array.from([0xff, 0x00, 0xfe]);
    expect(check(verifier, get(signPayload({ ...proofPayload({ at: at() }), h: bodyHash(body) }, key), { body }))).toEqual(ACCEPTED);
  });
});
