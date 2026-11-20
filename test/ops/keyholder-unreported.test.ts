import { describe, expect, it } from "vitest";
import { KeyholderList } from "../../src/ops/cli-keyholder.js";
import { UNREPORTED_AFTER_MS, unreportedOf } from "../../src/ops/keyholder-app.js";
import type { SealedOps } from "../../src/ops/sealed-app.js";
import { nodeReportFs } from "../../src/sealed/integrity-report.js";
import { KEYGEN } from "../helpers/sealed-keys.js";
import { insert } from "../support/db.js";
import { opsFixture } from "../support/ops.js";
import { holderKeys, host, ownRecipient, request, SINK, useReleaseHost, type Host } from "../holder/release-host-fixtures.js";

// `unreported` of `GET /ops/keyholders` (issue #411, R6 and R8 of the #413 review): releases into an endpoint without the
// holder's report, read from the host's own scope files, and the scopes it could not read. Holders, grants, releases and
// signatures are invented; the outcome rows stand for outcomes the holder signed.

useReleaseHost();

const HOUR = 60 * 60_000;
const SIGNATURE = "-----BEGIN SSH SIGNATURE-----\ninvented\n-----END SSH SIGNATURE-----\n";

/** One request at the host's clock, its `released` outcome by the always-on holder stored as the channel stores it, no report. */
async function released(f: Host): Promise<string> {
  const id = await request(f);
  const db = f.stores.scopes.open("acme");
  const row = db.prepare("SELECT op, sink, blob_sha256, entry_id, n FROM sealed_release WHERE id = ?").get(id) as { op: string; sink: string; blob_sha256: string; n: number };
  const decidedAt = f.clock.now.toISOString();
  const statement = JSON.stringify({ release_id: id, outcome: "released", reason: null, holder: holderKeys().id, decided_at: decidedAt, op: row.op, sink: row.sink, blob_sha256: row.blob_sha256, ref: `groundnote:sealed/acme/${f.sid}@${String(row.n)}` });
  insert(db, "sealed_release_outcome", { release_id: id, outcome: "released", reason_code: null, holder_id: holderKeys().id, statement, holder_sig: SIGNATURE, decided_at: decidedAt });
  return id;
}

/** `count` releases a minute apart from the host's clock on; the clock stands after the last. */
async function releases(f: Host, count: number): Promise<string[]> {
  const ids: string[] = [];
  for (let n = 0; n < count; n += 1) {
    ids.push(await released(f));
    f.clock.now = new Date(f.clock.now.getTime() + 60_000);
  }
  return ids;
}

function sealedOf(scopes: string[]): SealedOps {
  return {
    instance: "inst-a",
    keygen: KEYGEN,
    reportFs: nodeReportFs,
    config: { scopes: Object.fromEntries(scopes.map((scope) => [scope, { tier: "standard" as const, detection: "off" as const }])), kinds: {}, subject_types: ["person", "organisation"], max_document_bytes: 20_971_520, purposes: {}, release: { operation_max_days: 7, auto_wait_s: 0, delivery_ttl_s: 30 } },
  };
}

describe("unreported of GET /ops/keyholders (issue #411, R6, R8)", () => {
  it("names the oldest ten as <scope>/<release id>, counts all, passes the CLI's schema, and names a locked scope instead of failing", async () => {
    const f = await host({ sinks: [SINK] });
    const ids = await releases(f, 12);
    const holder = holderKeys();
    insert(f.stores.ops.db, "key_holder", { id: holder.id, kind: "always-on", recipient: ownRecipient(), auth_key: holder.auth.publicKey.split(" ").slice(0, 2).join(" "), enrolled_at: "2026-11-01T00:00:00.000Z", revoked_at: null });
    const now = new Date(f.clock.now.getTime() + 2 * HOUR);
    // `gamma` stands in `sealed.scopes` but not among the configured scopes: opening it throws ScopeLockedError.
    const ops = opsFixture({ stores: f.stores, sealed: sealedOf(["acme", "beta", "gamma"]), now: () => now });
    const response = await ops.get("/ops/keyholders");
    expect(response.status).toBe(200);
    const list = KeyholderList.parse(await response.json());
    const [only] = list.holders;
    expect(only?.unreported).toEqual({ count: 12, releases: ids.slice(0, 10).map((id) => `acme/${id}`), unreadable: [{ scope: "gamma", reason: "not-configured" }] });
  });

  it("merges the scopes oldest first by the host's request time, and leaves out what is younger than the hour", async () => {
    const first = await host({ sinks: [SINK] });
    const second = await host({ sinks: [SINK] });
    second.clock.now = new Date(first.clock.now.getTime() + 30_000);
    const a = await releases(first, 2);
    const b = await releases(second, 2);
    const reads = [{ scope: "acme", db: first.stores.scopes.open("acme") }, { scope: "beta", db: second.stores.scopes.open("acme") }, { scope: "gamma", reason: "file-missing" }];
    const late = new Date(second.clock.now.getTime() + UNREPORTED_AFTER_MS);
    expect(unreportedOf(reads, holderKeys().id, late)).toEqual({ count: 4, releases: [`acme/${a[0] ?? ""}`, `beta/${b[0] ?? ""}`, `acme/${a[1] ?? ""}`, `beta/${b[1] ?? ""}`], unreadable: [{ scope: "gamma", reason: "file-missing" }] });
    const early = new Date(first.clock.now.getTime() + UNREPORTED_AFTER_MS - 90_000);
    expect(unreportedOf(reads, holderKeys().id, early).releases).toEqual([`acme/${a[0] ?? ""}`, `beta/${b[0] ?? ""}`]);
  });
});
