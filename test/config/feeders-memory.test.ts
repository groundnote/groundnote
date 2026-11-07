import { describe, expect, it } from "vitest";
import { feederSecretNames, feederSecrets, isProviderFeeder, type FeedersConfig } from "../../src/config/feeders.js";
import { StartupError } from "../../src/config/errors.js";
import { parseConfig } from "../../src/config/file.js";
import { checkFeeders } from "../../src/ops/doctor/feeder-checks.js";
import { validConfig } from "../support/config.js";

const GMAIL = { id: "gmail-one", kind: "gmail", mailbox: "anna@example.org", scope: "acme", client_id: "1234567890-abc.apps.googleusercontent.com" };
const IMAP = { id: "proton-one", kind: "imap", mailbox: "anna@proton.example", username: "anna@proton.example", folders: [{ path: "INBOX", scope: "acme" }, { path: "Sent", scope: "acme" }] };
const PAPERLESS = { id: "paperless-one", kind: "paperless", base_url: "https://paperless.example.org", scopes: ["acme"], grants: ["service:1"] };

function refusal(feeders: unknown[]): string {
  try {
    parseConfig({ ...validConfig(), feeders });
  } catch (error) {
    if (error instanceof StartupError) return error.message;
    throw error;
  }
  return "";
}

const parsed = (feeders: unknown[]): FeedersConfig => parseConfig({ ...validConfig(), feeders }).feeders;

describe("the feeders of package sources", () => {
  it("takes a gmail, an imap and a paperless feeder with their defaults", () => {
    const [gmail, imap, paperless] = parsed([GMAIL, IMAP, PAPERLESS]);
    expect(gmail).toMatchObject({ labels: ["INBOX", "SENT"], poll_minutes: 15 });
    expect(imap).toMatchObject({ host: "127.0.0.1", port: 1143, tls: "starttls", poll_minutes: 5 });
    expect(paperless).toMatchObject({ base_url: "https://paperless.example.org" });
    expect([gmail, imap, paperless].map((f) => f !== undefined && isProviderFeeder(f))).toEqual([false, false, false]);
  });

  it.each([
    ["an imap host off the machine", [{ ...IMAP, host: "imap.example.org" }], "Invalid option"],
    ["the same mailbox read twice", [GMAIL, { ...IMAP, mailbox: GMAIL.mailbox }], "feeder-mailbox-duplicate"],
    ["an unknown gmail scope", [{ ...GMAIL, scope: "nope" }], "feeder-scope-unknown"],
    ["an unknown folder scope", [{ ...IMAP, folders: [{ path: "INBOX", scope: "nope" }] }], "feeders.0.folders.0.scope"],
    ["a folder twice", [{ ...IMAP, folders: [{ path: "INBOX", scope: "acme" }, { path: "INBOX", scope: "beta" }] }], "feeder-folder-duplicate"],
    ["a topic without its push account", [{ ...GMAIL, topic: "projects/my-project-1/topics/gmail" }], "feeder-push-incomplete"],
    ["paperless over plain http to another host", [{ ...PAPERLESS, base_url: "http://paperless.example.org" }], "feeder-base-url-invalid"],
    ["paperless with credentials in the url", [{ ...PAPERLESS, base_url: "https://u:p@paperless.example.org" }], "feeder-base-url-invalid"],
    ["an unknown paperless scope", [{ ...PAPERLESS, scopes: ["nope"] }], "feeder-scope-unknown"],
    ["paperless for a person grant", [{ ...PAPERLESS, grants: ["person:1"] }], "feeders.0.grants.0"],
    ["paperless without a trusted grant", [{ ...PAPERLESS, grants: [] }], "feeders.0.grants"],
  ])("refuses %s", (_name, feeders, code) => {
    expect(refusal(feeders)).toContain(code);
  });

  it("allows paperless over http on the same machine", () => {
    expect(refusal([{ ...PAPERLESS, base_url: "http://127.0.0.1:8000" }])).toBe("");
  });

  it("reads each secret from the environment and refuses a reused one", () => {
    const config = { feeders: parsed([GMAIL, IMAP, PAPERLESS]) };
    const env = {
      GROUNDNOTE_FEEDER_GMAIL_ONE_CLIENT_SECRET: "client-secret-value",
      GROUNDNOTE_FEEDER_GMAIL_ONE_REFRESH_TOKEN: "refresh-token-value",
      GROUNDNOTE_FEEDER_PROTON_ONE_PASSWORD: "bridge-password-value",
      GROUNDNOTE_FEEDER_PAPERLESS_ONE_API_TOKEN: "paperless-token-value",
    };
    const secrets = feederSecrets(config, env);
    expect(secrets.get("gmail-one")).toEqual({ kind: "gmail", clientSecret: "client-secret-value", refreshToken: "refresh-token-value" });
    expect(secrets.get("proton-one")).toEqual({ kind: "imap", password: "bridge-password-value" });
    expect(secrets.get("paperless-one")).toEqual({ kind: "paperless", apiToken: "paperless-token-value" });
    expect(() => feederSecrets(config, { ...env, GROUNDNOTE_FEEDER_PROTON_ONE_PASSWORD: "paperless-token-value" })).toThrow(/must differ/);
    expect(() => feederSecrets(config, { ...env, GROUNDNOTE_FEEDER_PROTON_ONE_PASSWORD: "" })).toThrow(/GROUNDNOTE_FEEDER_PROTON_ONE_PASSWORD is required/);
  });

  it("lets doctor name a missing secret of gmail, imap and paperless, never a value", () => {
    const configured = parsed([GMAIL, IMAP, PAPERLESS]);
    const env: Record<string, string> = { GROUNDNOTE_FEEDER_GMAIL_ONE_CLIENT_SECRET: "set-value" };
    const missingSecrets = configured.flatMap(feederSecretNames).filter((name) => (env[name] ?? "") === "");
    expect(missingSecrets).toEqual(["GROUNDNOTE_FEEDER_GMAIL_ONE_REFRESH_TOKEN", "GROUNDNOTE_FEEDER_PROTON_ONE_PASSWORD", "GROUNDNOTE_FEEDER_PAPERLESS_ONE_API_TOKEN"]);
    const [secrets] = checkFeeders({ configured, missingSecrets, trustedProxy: false, status: null, now: new Date(0) });
    expect(secrets).toMatchObject({ id: "feeders-secrets", status: "fail" });
    expect(JSON.stringify(secrets)).toContain("GROUNDNOTE_FEEDER_PROTON_ONE_PASSWORD");
    expect(JSON.stringify(secrets)).not.toContain("set-value");
  });
});
