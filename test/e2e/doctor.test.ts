import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AGE_HEADER } from "../../src/keys/age.js";
import { CommandError } from "../../src/ops/cli-io.js";
import { runDoctor } from "../../src/ops/doctor/run.js";
import { DoctorReport } from "../../src/ops/schemas.js";
import { NOW, tempDir } from "../support/db.js";
import { startStack, type Stack } from "./stack.js";

const stacks: Stack[] = [];
afterEach(async () => {
  for (const s of stacks.splice(0)) await s.close();
});

describe("groundnote doctor against the real ops listener", () => {
  it("after a backup run and a probe, every check of slice R6 is ok on real files and real facts", async () => {
    const base = tempDir("groundnote-e2e-doctor-");
    const copies = join(base, "copies");
    mkdirSync(copies, { mode: 0o700 });
    const stack = await startStack("dev-token", { config: { backup: { kind: "copy", directory: copies, deadman_url: "https://hc.example.org/ping/abc", retention_days: 30, max_plain_bytes: 2 ** 30 } } });
    stacks.push(stack);
    expect((await stack.ops("/ops/scopes", { name: "acme" })).status).toBe(201);
    expect((await stack.ops("/ops/backup/run", {})).status).toBe(200);
    expect((await stack.ops("/ops/backup/probe", {})).status).toBe(200);
    for (const file of ["ops.sqlite.age", join("scopes", "acme.sqlite.age")]) expect(readFileSync(join(copies, file)).toString("latin1", 0, AGE_HEADER.length)).toBe(AGE_HEADER);

    const out: string[] = [];
    await runDoctor(["--json"], {
      env: stack.env,
      stdout: (text) => out.push(text),
      stderr: () => undefined,
      cwd: base,
      home: join(base, "home"),
      cliVersion: "0.0.0-e2e",
      now: () => NOW,
      remote: {
        opsStatus: async () => (await stack.opsGet("/ops/status")).json(),
        feedersStatus: async () => (await stack.opsGet("/ops/feeders")).json(),
        extractionStatus: async (scope) => (await stack.opsGet(`/ops/extraction/${scope}`)).json(),
        evalStatus: async () => (await stack.opsGet("/ops/eval/status")).json(),
        notionVerification: async () => (await stack.opsGet("/ops/notion/verification")).json(),
        sealedChain: async (scope) => (await stack.opsGet(`/ops/sealed/${scope}/chain`)).json(),
        sealedVerification: async (scope) => (await stack.opsGet(`/ops/sealed/${scope}/verification`)).json(),
        keyholders: async () => (await stack.opsGet("/ops/keyholders")).json(),
        sealedManifest: async () => (await stack.opsGet("/ops/sealed/manifest")).json(),
        grants: async () => (await stack.opsGet("/ops/grants")).json(),
        health: () => Promise.reject(new CommandError("not-used", "no api credential in this test")),
        apiStatus: () => Promise.reject(new CommandError("not-used", "no api credential in this test")),
      },
    });
    const statuses = Object.fromEntries(DoctorReport.parse(JSON.parse(out.join(""))).checks.map((f) => [f.id, f.status]));
    expect(statuses).toMatchObject({
      "ops-socket": "ok",
      "ops-token": "ok",
      "data-dir": "ok",
      "data-files": "ok",
      "backup-age": "ok",
      "restore-probe": "ok",
      "secure-delete": "ok",
      "redaction-journal": "ok",
      "redaction-purge": "ok",
      "redaction-complete": "ok",
      "redaction-backup": "ok",
      "key-dir": "ok",
      "scope-keys": "ok",
      "backup-encrypted": "ok",
      "agent-grants": "ok",
    });
  });
});
