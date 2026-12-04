import { readFileSync } from "node:fs";

/**
 * How a runner proves itself to the service. Without Cloudflare Access it sends the bearer of its grant. Behind Access it
 * sends a Cloudflare service token alone: Access turns it into the `Cf-Access-Jwt-Assertion` whose `common_name` names a
 * service grant (`grants add --access-common-name`), and the service refuses a JWT and a bearer on one request
 * (architecture.md §5.1, `readCredential`), so the bearer never goes along.
 */
export type ServiceCredential = { kind: "bearer"; token: string } | { kind: "access"; clientId: string; clientSecret: string };

/** The headers of every request a runner sends to the service. */
export function serviceHeaders(credential: ServiceCredential): Record<string, string> {
  const auth =
    credential.kind === "bearer"
      ? { authorization: `Bearer ${credential.token}` }
      : { "cf-access-client-id": credential.clientId, "cf-access-client-secret": credential.clientSecret };
  return { ...auth, "content-type": "application/json" };
}

export const ACCESS_ID_FILE = "GROUNDNOTE_ACCESS_CLIENT_ID_FILE";
export const ACCESS_SECRET_FILE = "GROUNDNOTE_ACCESS_CLIENT_SECRET_FILE";

/** `message` names only variables, never a value; `null` means no credential at all, answered with the usage. */
export type RunnerCredential = { ok: true; credential: ServiceCredential } | { ok: false; message: string | null };

function readValue(path: string): string {
  return readFileSync(path, "utf8").trim();
}

/**
 * Reads a runner's credential from its environment: the grant token from `GROUNDNOTE_TOKEN` or the file named by
 * `GROUNDNOTE_TOKEN_FILE`, or the Access service token from the two files named by `GROUNDNOTE_ACCESS_CLIENT_ID_FILE`
 * and `GROUNDNOTE_ACCESS_CLIENT_SECRET_FILE`, never from a variable that holds it. The values stay in this process: the
 * `claude` child gets only the variables of `childEnv`.
 */
export function runnerCredential(env: (name: string) => string | undefined, read: (path: string) => string = readValue): RunnerCredential {
  const idFile = env(ACCESS_ID_FILE);
  const secretFile = env(ACCESS_SECRET_FILE);
  const tokenFile = env("GROUNDNOTE_TOKEN_FILE");
  const token = env("GROUNDNOTE_TOKEN");
  if (idFile === undefined && secretFile === undefined) {
    const value = token ?? (tokenFile === undefined ? undefined : read(tokenFile));
    return value === undefined ? { ok: false, message: null } : { ok: true, credential: { kind: "bearer", token: value } };
  }
  if (idFile === undefined || secretFile === undefined) {
    return { ok: false, message: `${ACCESS_ID_FILE} and ${ACCESS_SECRET_FILE} go together: set both or neither` };
  }
  if (token !== undefined || tokenFile !== undefined) {
    return { ok: false, message: "with an Access service token the runner sends no grant token: unset GROUNDNOTE_TOKEN and GROUNDNOTE_TOKEN_FILE" };
  }
  const clientId = read(idFile);
  const clientSecret = read(secretFile);
  if (clientId === "") return { ok: false, message: `${ACCESS_ID_FILE} names an empty file` };
  if (clientSecret === "") return { ok: false, message: `${ACCESS_SECRET_FILE} names an empty file` };
  return { ok: true, credential: { kind: "access", clientId, clientSecret } };
}
