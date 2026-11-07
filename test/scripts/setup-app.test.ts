import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { feederSecrets } from "../../src/config/feeders.js";
import { parseConfig } from "../../src/config/file.js";
import { validConfig } from "../support/config.js";
import { tempDir } from "../support/db.js";

/** docs/m365.md, way 1: the setup script against a fake az; no tenant is ever touched. */

const SCRIPT = join(import.meta.dirname, "..", "..", "scripts", "m365", "setup-app.sh");
const TENANT = "00000000-0000-4000-8000-000000000001";
const APP = "11111111-1111-4111-8111-111111111111";
const MAIL = "810c84a8-4a9e-49e6-bf7d-12d183f40d01";
const CHAT = "6b7d71aa-70aa-4810-a8d9-5d9fb2830017";

interface Fake {
  state: string;
  bin: string;
  run(args: string[], signedIn?: string): { code: number; out: string; err: string; calls: string[] };
}

function fake(): Fake {
  const root = tempDir();
  const bin = join(root, "bin");
  const state = join(root, "state");
  mkdirSync(bin);
  mkdirSync(state);
  copyFileSync(join(import.meta.dirname, "fake-az.sh"), join(bin, "az"));
  spawnSync("chmod", ["+x", join(bin, "az")]);
  return {
    state,
    bin,
    run(args, signedIn = TENANT) {
      writeFileSync(join(state, "calls"), "");
      const result = spawnSync("bash", [SCRIPT, ...args], { env: { PATH: `${bin}:/usr/bin:/bin`, FAKE_AZ_STATE: state, FAKE_AZ_TENANT: signedIn, HOME: root }, encoding: "utf8" });
      const calls = readFileSync(join(state, "calls"), "utf8").split("\n").filter((l) => l !== "");
      return { code: result.status ?? -1, out: result.stdout, err: result.stderr, calls };
    },
  };
}

const BASE = ["--tenant", TENANT, "--mailbox", "post@example.org", "--scope", "acme", "--feeder-id", "graph-one", "--yes"];
const changes = (calls: string[]): string[] => calls.filter((c) => /^(ad app create|ad sp create|ad app update|rest --method (POST|DELETE)|ad app credential reset)/.test(c));

describe("scripts/m365/setup-app.sh", () => {
  it("refuses to run against another tenant than --tenant, and changes nothing", () => {
    const f = fake();
    const r = f.run(BASE, "99999999-9999-4999-8999-999999999999");
    expect(r.code).toBe(1);
    expect(r.err).toContain("nothing was changed");
    expect(changes(r.calls)).toEqual([]);
  });

  it("a dry run only reads, prints what it would do and makes no secret", () => {
    const f = fake();
    const r = f.run([...BASE, "--dry-run"]);
    expect(r.code).toBe(0);
    expect(changes(r.calls)).toEqual([]);
    expect(r.err).toContain("+ az ad app create");
    expect(r.err).toContain("dry run: nothing was changed");
    expect(r.out).not.toMatch(/CLIENT_(CERTIFICATE|STATE)=/);
  });

  it("rbac: never grants Mail.Read in Entra, scopes it in Exchange, and prints a certificate Groundnote accepts, once", () => {
    const f = fake();
    const r = f.run(BASE);
    expect(r.code).toBe(0);
    expect(readFileSync(join(f.state, "access"), "utf8").trim().split("\n")).toEqual([CHAT]);
    expect(readFileSync(join(f.state, "assignments"), "utf8")).not.toContain(MAIL);
    expect(r.err).toContain("New-ManagementRoleAssignment -Name 'groundnote-graph-one-mail' -Role 'Application Mail.Read' -App '" + APP + "' -CustomResourceScope 'groundnote-graph-one'");
    expect(r.err).toContain(`PrimarySmtpAddress -eq 'post@example.org'`);
    expect(r.err).toContain("Chat.Read.All cannot be limited");
    expect(r.out).toContain(`"client_id": "${APP}"`);
    const lines = r.out.split("\n");
    const cert = lines.filter((l) => l.startsWith("GROUNDNOTE_FEEDER_GRAPH_ONE_CLIENT_CERTIFICATE="));
    const state = lines.filter((l) => l.startsWith("GROUNDNOTE_FEEDER_GRAPH_ONE_CLIENT_STATE="));
    expect([cert.length, state.length]).toEqual([1, 1]);
    expect(r.err).not.toMatch(/PRIVATE KEY|CLIENT_CERTIFICATE=|CLIENT_STATE=/);
    const env = Object.fromEntries([...cert, ...state].map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
    const config = parseConfig({ ...validConfig(), feeders: [{ id: "graph-one", kind: "graph", tenant_id: TENANT, client_id: APP, mailboxes: [{ address: "post@example.org", scope: "acme", folders: ["inbox"] }] }] });
    const secrets = feederSecrets(config, env).get("graph-one");
    expect(secrets?.kind === "graph" && secrets.credential.kind).toBe("certificate");
  });

  it("never takes over an app by its name: an existing app needs --app-id, and the admin must be its only owner", () => {
    const f = fake();
    expect(f.run(BASE).code).toBe(0);
    const byName = f.run(BASE);
    expect(byName.code).toBe(1);
    expect(byName.err).toContain("never takes over an app by its name");
    expect(changes(byName.calls)).toEqual([]);
    writeFileSync(join(f.state, "owners"), "44444444-4444-4444-8444-444444444444\n55555555-5555-4555-8555-555555555555\n");
    const foreignOwner = f.run([...BASE, "--app-id", APP]);
    expect(foreignOwner.code).toBe(1);
    expect(foreignOwner.err).toContain("exactly one owner, you");
    expect(changes(foreignOwner.calls)).toEqual([]);
  });

  it("asks az for the exact name, so an app named groundnote-dev is not the one", () => {
    const f = fake();
    expect(f.run([...BASE, "--name", "groundnote-dev"]).code).toBe(0);
    const r = f.run(BASE);
    expect(r.code).toBe(0);
    expect(r.calls).toContain(`ad app list --filter displayName eq 'groundnote' --query [].appId -o tsv`);
    expect(r.calls.filter((c) => c.startsWith("ad app create"))).toHaveLength(1);
  });

  it("a failed Exchange step is not fatal: the script is printed and the credential still shown once", () => {
    const f = fake();
    writeFileSync(join(f.bin, "pwsh"), "#!/usr/bin/env bash\nexit 1\n", { mode: 0o755 });
    const r = f.run(BASE);
    expect(r.code).toBe(0);
    expect(r.err).toContain("the Exchange step failed");
    expect(r.err).toContain("New-ManagementRoleAssignment");
    expect(r.out.split("\n").filter((l) => l.startsWith("GROUNDNOTE_FEEDER_GRAPH_ONE_CLIENT_CERTIFICATE="))).toHaveLength(1);
  });

  it("a second run with --app-id changes nothing and prints no secret", () => {
    const f = fake();
    expect(f.run(BASE).code).toBe(0);
    const again = f.run([...BASE, "--app-id", APP]);
    expect(again.code).toBe(0);
    expect(changes(again.calls)).toEqual([]);
    expect(again.out).not.toMatch(/CLIENT_(CERTIFICATE|STATE)=/);
    expect(again.err).toContain("permissions already exactly as needed");
  });

  it("rbac removes an old unscoped Mail.Read grant; --no-chats leaves no Graph permission at all", () => {
    const f = fake();
    expect(f.run(BASE).code).toBe(0);
    writeFileSync(join(f.state, "assignments"), `old-mail\t${MAIL}\n`, { flag: "a" });
    const r = f.run([...BASE, "--no-chats", "--app-id", APP]);
    expect(r.code).toBe(0);
    expect(r.calls).toContain("rest --method DELETE --url https://graph.microsoft.com/v1.0/servicePrincipals/22222222-2222-4222-8222-222222222222/appRoleAssignments/old-mail");
    expect(readFileSync(join(f.state, "assignments"), "utf8")).toBe("");
    expect(readFileSync(join(f.state, "access"), "utf8").trim()).toBe("");
  });

  it("policy: grants Mail.Read and restricts it with an application access policy on the group", () => {
    const f = fake();
    const r = f.run([...BASE, "--restrict", "policy", "--group", "groundnote-mailboxes@example.org", "--credential", "secret"]);
    expect(r.code).toBe(0);
    expect(readFileSync(join(f.state, "access"), "utf8").trim().split("\n").sort()).toEqual([CHAT, MAIL].sort());
    expect(r.err).toContain("New-ApplicationAccessPolicy -AppId '" + APP + "' -PolicyScopeGroupId 'groundnote-mailboxes@example.org' -AccessRight RestrictAccess");
    expect(r.out).toContain("GROUNDNOTE_FEEDER_GRAPH_ONE_CLIENT_SECRET=secret-value-never-in-stderr");
    expect(r.err).not.toContain("secret-value-never-in-stderr");
  });

  it("an option without its value is refused with a message", () => {
    const r = fake().run(["--mailbox", "post@example.org", "--tenant"]);
    expect(r.code).toBe(1);
    expect(r.err).toContain("--tenant needs a value");
  });

  it("policy without --group is refused before anything is read", () => {
    const f = fake();
    const r = f.run([...BASE, "--restrict", "policy"]);
    expect(r.code).toBe(1);
    expect(r.calls).toEqual([]);
  });
});
