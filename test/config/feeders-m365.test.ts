import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { StartupError } from "../../src/config/errors.js";
import { feederSecrets, missingFeederSecrets } from "../../src/config/feeders.js";
import { parseConfig } from "../../src/config/file.js";
import { notConnected } from "../../src/knowledge/connected.js";
import { validConfig } from "../support/config.js";
import { tempDir } from "../support/db.js";

const TENANT = "00000000-0000-4000-8000-000000000001";
const CLIENT = "00000000-0000-4000-8000-000000000002";
const GRAPH = { id: "graph-one", kind: "graph", tenant_id: TENANT, client_id: CLIENT, mailboxes: [{ address: "post@example.org", scope: "acme", folders: ["inbox"] }] };
const DELEGATED = { id: "anna-mail", kind: "graph-delegated", tenant_id: TENANT, client_id: CLIENT, mailbox: "anna@example.org", scope: "acme" };
const STATE = "client-state-value-0123456789012345";

/** A throwaway self-signed certificate made for the test run; nothing of it is kept. */
function selfSigned(): { bundle: string; otherKey: string } {
  const dir = tempDir();
  const make = (name: string): void => {
    execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", join(dir, `${name}.key`), "-out", join(dir, `${name}.crt`), "-days", "1", "-subj", "/CN=groundnote-test"], { stdio: "ignore" });
  };
  make("a");
  make("b");
  const read = (name: string): string => readFileSync(join(dir, name), "utf8");
  return { bundle: read("a.key") + read("a.crt"), otherKey: read("b.key") + read("a.crt") };
}

let pem: { bundle: string; otherKey: string };
beforeAll(() => {
  pem = selfSigned();
});

function refusal(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    if (error instanceof StartupError) return `${error.reason}: ${error.message}`;
    throw error;
  }
  return "";
}

describe("graph-delegated config", () => {
  it("defaults to inbox and sent items, no chats, a poll every 15 minutes, and needs no public https url and no secret", () => {
    const config = parseConfig({ ...validConfig(), public_url: "http://localhost:8080", feeders: [DELEGATED] });
    expect(config.feeders[0]).toMatchObject({ folders: ["inbox", "sentitems"], chats: false, poll_minutes: 15 });
    expect(feederSecrets(config, {}).size).toBe(0);
    expect(missingFeederSecrets(config.feeders, {})).toEqual([]);
  });

  it("refuses an unknown scope and a mailbox another feeder already reads", () => {
    expect(refusal(() => parseConfig({ ...validConfig(), feeders: [{ ...DELEGATED, scope: "nope" }] }))).toContain("feeder-scope-unknown");
    expect(refusal(() => parseConfig({ ...validConfig(), feeders: [{ ...GRAPH, mailboxes: [{ address: "anna@example.org", scope: "acme", folders: ["inbox"] }] }, DELEGATED] }))).toContain("feeder-mailbox-duplicate");
  });

  it("reads outlook, and teams only with chats", () => {
    expect(notConnected(parseConfig({ ...validConfig(), feeders: [DELEGATED] }), ["acme"])).toContain("teams");
    const withChats = notConnected(parseConfig({ ...validConfig(), feeders: [{ ...DELEGATED, chats: true }] }), ["acme"]);
    expect(withChats).not.toContain("teams");
    expect(withChats).not.toContain("outlook");
  });
});

describe("graph credential: secret or certificate", () => {
  const config = (): ReturnType<typeof parseConfig> => parseConfig({ ...validConfig(), feeders: [GRAPH] });
  const env = (extra: Record<string, string>): Record<string, string> => ({ GROUNDNOTE_FEEDER_GRAPH_ONE_CLIENT_STATE: STATE, ...extra });

  it("takes a base64 PEM with key and certificate, and computes the x5t#S256 thumbprint", () => {
    const secrets = feederSecrets(config(), env({ GROUNDNOTE_FEEDER_GRAPH_ONE_CLIENT_CERTIFICATE: Buffer.from(pem.bundle).toString("base64") }));
    const graph = secrets.get("graph-one");
    expect(graph?.kind).toBe("graph");
    if (graph?.kind !== "graph" || graph.credential.kind !== "certificate") throw new Error("no certificate");
    expect(graph.credential.x5tS256).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  it("refuses both at once, neither, garbage and a key that does not belong to the certificate, never showing the value", () => {
    const certificate = Buffer.from(pem.bundle).toString("base64");
    expect(refusal(() => feederSecrets(config(), env({ GROUNDNOTE_FEEDER_GRAPH_ONE_CLIENT_SECRET: "s".repeat(20), GROUNDNOTE_FEEDER_GRAPH_ONE_CLIENT_CERTIFICATE: certificate })))).toContain("feeder-secret-ambiguous");
    expect(refusal(() => feederSecrets(config(), env({})))).toContain("feeder-secret-missing");
    expect(refusal(() => feederSecrets(config(), env({ GROUNDNOTE_FEEDER_GRAPH_ONE_CLIENT_CERTIFICATE: "bm90IGEgcGVt" })))).toContain("feeder-secret-invalid");
    const mismatch = refusal(() => feederSecrets(config(), env({ GROUNDNOTE_FEEDER_GRAPH_ONE_CLIENT_CERTIFICATE: Buffer.from(pem.otherKey).toString("base64") })));
    expect(mismatch).toContain("feeder-secret-invalid");
    expect(mismatch).not.toContain("PRIVATE");
  });

  it("doctor counts the certificate as the credential", () => {
    expect(missingFeederSecrets(config().feeders, env({ GROUNDNOTE_FEEDER_GRAPH_ONE_CLIENT_CERTIFICATE: "x" }))).toEqual([]);
    expect(missingFeederSecrets(config().feeders, env({}))).toEqual(["GROUNDNOTE_FEEDER_GRAPH_ONE_CLIENT_SECRET or GROUNDNOTE_FEEDER_GRAPH_ONE_CLIENT_CERTIFICATE"]);
  });
});
