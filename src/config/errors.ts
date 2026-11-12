export type StartupRefusal =
  | "auth-mode-missing"
  | "auth-mode-unknown"
  | "secret-missing"
  | "secret-too-short"
  | "secrets-equal"
  | "dev-token-format"
  | "invalid-env"
  | "dev-variable-in-access-mode"
  | "non-loopback-host"
  | "config-unreadable"
  | "config-invalid"
  | "sealed-ssh-keygen-missing"
  | "sealed-scope-removed"
  | "access-missing"
  | "public-url-not-https"
  | "team-domain-not-https"
  | "data-dir-not-writable"
  | "data-dir-permissions"
  | "ops-socket-unavailable"
  | "ops-socket-path-too-long"
  | "reranker-key-missing"
  | "key-dir-invalid"
  | "feeder-secret-missing"
  | "feeder-secret-too-short"
  | "feeder-secret-invalid"
  | "feeder-secret-ambiguous"
  | "connector-secret-missing"
  | "connector-token-shared"
  | "connector-secret-too-short"
  | "extraction-secret-missing"
  | "extraction-batch-key-missing"
  | "extraction-batch-scope-unreadable"
  | "feeder-secret-reused";

/**
 * A reason the service refuses to start. Messages name variables and paths, never their values,
 * so the error can be printed as is.
 */
export class StartupError extends Error {
  constructor(
    readonly reason: StartupRefusal,
    message: string,
    options?: ErrorOptions,
  ) {
    super(`${reason}: ${message}`, options);
    this.name = "StartupError";
  }
}
