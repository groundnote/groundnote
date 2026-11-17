import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { cli, holderFile } from "./run-fixtures.js";

// What `keyholder resume` and `reset-state` say of the integrity gate (architecture.md §16.16, 4f-1e-2b-2 points 3 and 5,
// decided by the orchestrator, 2026-11-17), as processes against an invented holder's file and state.

const AT = "2026-11-17T08:50:00.000Z";

function writeManifest(stateDir: string): void {
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const file = { v: 1, seq: 4, sha256: "c".repeat(64), at: AT, since: AT, seen_at: AT, after_fresh: false, overdue_alarm_at: null };
  writeFileSync(join(stateDir, "manifest.json"), `${JSON.stringify(file)}\n`, { mode: 0o600 });
}

function json(args: string[]): Record<string, unknown> {
  const result = cli([...args, "--json"]);
  expect(result.status, result.stderr).toBe(0);
  return JSON.parse(result.stdout) as Record<string, unknown>;
}

describe("keyholder resume shows the gate and the manifest that binds at its moment (S8)", () => {
  it("with the switch: no manifest accepted, then seq and time of manifest.json, as text and --json", () => {
    const { config, stateDir } = holderFile(undefined, { integrity_gate: true });
    expect(json(["keyholder", "resume", "--config", config])).toMatchObject({ integrity_gate: true, manifest: null });
    expect(cli(["keyholder", "resume", "--config", config]).stderr).toContain("integrity gate on; no manifest accepted\n");
    writeManifest(stateDir);
    expect(json(["keyholder", "resume", "--config", config])).toMatchObject({ integrity_gate: true, manifest: { seq: 4, at: AT } });
    expect(cli(["keyholder", "resume", "--config", config]).stderr).toContain(`integrity gate on; manifest seq 4 at ${AT}\n`);
  }, 60_000);

  it("without the switch: integrity gate off", () => {
    const { config } = holderFile();
    expect(json(["keyholder", "resume", "--config", config])).toMatchObject({ integrity_gate: false, manifest: null });
    expect(cli(["keyholder", "resume", "--config", config]).stderr).toContain("integrity gate off\n");
  }, 60_000);
});

describe("keyholder reset-state says that it emptied manifest.json (point 5)", () => {
  it("manifest_emptied where manifest.json was there, and the line says it; false without the file", () => {
    const { config, stateDir } = holderFile(undefined, { integrity_gate: true });
    expect(json(["keyholder", "reset-state", "--config", config])).toMatchObject({ manifest_emptied: false });
    writeManifest(stateDir);
    expect(json(["keyholder", "reset-state", "--config", config])).toMatchObject({ manifest_emptied: true });
    expect(cli(["keyholder", "reset-state", "--config", config]).stderr).toContain("manifest.json emptied");
    const without = holderFile();
    expect(cli(["keyholder", "reset-state", "--config", without.config]).stderr).not.toContain("manifest.json");
  }, 60_000);
});
