import type { AuthSettings } from "./credentials.js";
import { emailIdentity } from "./access-jwt.js";
import { ProofVerifier, type OpenedProof, type ProofRefusal, type SignedRequest } from "./delegate-proof.js";
import { AccessError, findGrant, grantExpired, type DelegateCaller } from "./scope-check.js";
import { delegatePublicKey } from "../config/delegate.js";
import { agentEmailsOf, type Config } from "../config/file.js";
import type { Grant, OpsStore } from "../db/ops-store.js";
import type { Logger } from "../log.js";

export interface DelegateDeps {
  auth: Pick<AuthSettings, "mode">;
  config: Pick<Config, "access">;
  ops: OpsStore;
  log: Logger;
  now: () => Date;
}

/** Step 1 of the scope check for the paths a front end may call with a signed proof. */
export interface DelegateGate {
  /**
   * All of the proof that needs no body, so the caller reads one only for a signed request. This and {@link identify} throw
   * the same `AccessError` 401 for every refusal; the reason is in the log. No cookie, Access JWT or bearer is read.
   */
  open(request: SignedRequest): OpenedProof;
  /**
   * The person an opened, unused proof names, with their grant as it stands now and only the scopes that
   * `access.delegate.scopes` names too. Right and scope are still to be checked with `checkAccess`. A proof counts as used
   * once its body fits, whatever the request answers.
   */
  identify(opened: OpenedProof, body: Uint8Array): DelegateCaller;
  /** Whether {@link open} would take the proof, without a log line. */
  wouldOpen(request: SignedRequest): boolean;
}

type Refusal = ProofRefusal | "delegate-off" | "subject-malformed" | "no-person-grant" | "grant-expired" | "agent-application";

/**
 * Create one gate per process, before it takes requests: it holds the memory of used proofs, and its creation is the start
 * before which no proof counts. Without `access.delegate`, or outside `cloudflare-access` mode, it refuses everything.
 */
export function delegateGate(deps: DelegateDeps): DelegateGate {
  const delegate = deps.auth.mode === "cloudflare-access" ? deps.config.access?.delegate : undefined;
  const verifier = delegate === undefined ? undefined : new ProofVerifier({ aud: delegate.aud, keys: delegate.keys.map(delegatePublicKey), now: deps.now });
  const reachable: ReadonlySet<string> = new Set(delegate?.scopes);
  const agentEmails = agentEmailsOf(deps.config);

  const refuse = (reason: Refusal, grant?: Grant): never => {
    deps.log.warn("access-denied", { grant: grant?.id ?? null, channel: "delegate", code: "unauthorized", reason });
    throw new AccessError(401, "unauthorized");
  };

  return {
    open(request) {
      if (verifier === undefined) return refuse("delegate-off");
      const proof = verifier.open(request);
      return proof.ok ? proof.opened : refuse(proof.reason);
    },
    wouldOpen: (request) => verifier?.open(request).ok === true,
    identify(opened, body) {
      if (verifier === undefined) return refuse("delegate-off");
      const proof = verifier.use(opened, body);
      if (!proof.ok) return refuse(proof.reason);
      const identity = emailIdentity(proof.subject);
      if (identity === undefined) return refuse("subject-malformed");
      // Looked up by e-mail only, so a service or agent grant is never found, whatever its identity spells.
      const credential = { auth: "email", identity } as const;
      const grant = findGrant(deps.ops, credential);
      if (grant?.kind !== "person") return refuse("no-person-grant", grant);
      if (grantExpired(grant, deps.now())) return refuse("grant-expired", grant);
      if (agentEmails.has(identity)) return refuse("agent-application", grant);
      return { channel: "delegate", grant: { ...grant, scopes: grant.scopes.filter((scope) => reachable.has(scope)) }, credential };
    },
  };
}
