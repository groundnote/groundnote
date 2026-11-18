import { describe, expect, it } from "vitest";
import { buildExport, EXPORT_FORMAT, EXPORTED_TABLES, OMITTED_COLUMNS } from "../../src/export/export.js";
import { addEntity, emptyScope } from "../support/redaction.js";
import { ageBlob, RUN, seedDates, seedOperations, seedReleases, seedReseal, seedSealed, sha256 } from "../support/sealed.js";

// architecture.md §16.4 (O6), D419: the sealed tables leave in history.jsonl without the age file. Invented data only.

const NOW = new Date("2026-11-10T09:30:00Z");
const SEALED = [
  "sealed_recipient_set", "sealed_entry", "sealed_version", "sealed_version_subject", "sealed_blob", "sealed_blob_check", "sealed_pin_confirm",
  "sealed_operation", "sealed_operation_signature", "sealed_operation_revoke", "sealed_version_dates",
  "sealed_release", "sealed_release_outcome", "sealed_release_delivery", "sealed_event",
];

describe("export of sealed entries", () => {
  const db = emptyScope();
  addEntity(db, 1, null);
  seedSealed(db);
  seedOperations(db);
  seedDates(db);
  seedReleases(db);
  const out = buildExport(db, { zone: "Europe/Berlin", now: NOW });
  const history = out.files.find((f) => f.name === "history.jsonl")?.content.toString("utf8") ?? "";
  const lines = history.trim().split("\n").map((line) => JSON.parse(line) as { table: string; row: Record<string, unknown> });

  it("names format 4 and counts every sealed table", () => {
    expect(EXPORT_FORMAT).toBe("groundnote-export/4");
    expect(out.manifest.format).toBe("groundnote-export/4");
    for (const table of SEALED) expect(EXPORTED_TABLES, table).toContain(table);
    expect(Object.fromEntries(SEALED.map((t) => [t, out.manifest.counts[t]]))).toEqual({
      sealed_recipient_set: 2, sealed_entry: 2, sealed_version: 2, sealed_version_subject: 3, sealed_blob: 2, sealed_blob_check: 1, sealed_pin_confirm: 1,
      sealed_operation: 1, sealed_operation_signature: 1, sealed_operation_revoke: 1, sealed_version_dates: 1,
      sealed_release: 1, sealed_release_outcome: 1, sealed_release_delivery: 1, sealed_event: 1,
    });
  });

  it("a row of sealed_version_dates leaves with every column, statement and signature included (16.14 4e-1b)", () => {
    const rows = lines.filter((l) => l.table === "sealed_version_dates");
    expect(rows.map(({ row }) => Object.keys(row))).toEqual([["entry_id", "n", "statement", "signature", "signer_fingerprint", "received_at"]]);
    expect(rows[0]?.row).toMatchObject({ entry_id: "acme-s0002", n: 1, signature: "erfundene Datumssignatur" });
    expect(JSON.parse(String(rows[0]?.row.statement))).toMatchObject({ sid: "s0002", document_date: "2026-10-01" });
  });

  it("the release tables leave with every column, statements and signatures included (16.17 4g-1)", () => {
    const columns = (table: string): string[][] => lines.filter((l) => l.table === table).map(({ row }) => Object.keys(row));
    expect(columns("sealed_release")).toEqual([["id", "op", "ref", "entry_id", "n", "sink", "requester_grant", "requested_at", "expires_at", "blob_sha256", "epoch"]]);
    expect(columns("sealed_release_outcome")).toEqual([["release_id", "outcome", "reason_code", "holder_id", "statement", "holder_sig", "decided_at"]]);
    expect(columns("sealed_release_delivery")).toEqual([["release_id", "holder_id", "statement", "signature", "delivered_at"]]);
    const outcome = lines.find((l) => l.table === "sealed_release_outcome")?.row;
    expect(JSON.parse(String(outcome?.statement))).toMatchObject({ release_id: "rel-abcdef123456", outcome: "released" });
  });

  it("a sealed_event row leaves without its statement, which holds a subject label until PR 8, and without its signature (b4, S3)", () => {
    expect(lines.filter((l) => l.table === "sealed_event").map(({ row }) => Object.keys(row))).toEqual([["seq", "entry_id", "n", "blob_sha256", "kind", "at", "by", "reason_code"]]);
    expect(lines.filter((l) => l.table.startsWith("sealed_release") || l.table === "sealed_event").map((l) => JSON.stringify(l.row)).join("\n")).not.toContain("Name acme-e0001");
  });

  it("a blob row carries its frame and hash, never `blob` or its Base64", () => {
    expect(OMITTED_COLUMNS).toEqual({ sealed_blob: ["blob"], sealed_operation: ["statement"], sealed_event: ["statement", "signature"] });
    const blobs = lines.filter((l) => l.table === "sealed_blob");
    expect(blobs).toHaveLength(2);
    for (const { row } of blobs) expect(Object.keys(row)).toEqual(["entry_id", "n", "gen", "tier", "epoch", "blob_sha256"]);
    for (const marker of ["erfundener Wert", "erfundenes Dokument"]) {
      const content = ageBlob(marker);
      expect(history).not.toContain(content.toString("base64"));
      expect(history).not.toContain(content.subarray(22).toString("base64"));
      expect(history).not.toContain(marker);
    }
    expect(history).not.toContain('"blob"');
    expect(history).not.toContain("$base64");
  });
});

describe("export of re-seal runs, ends and maps (16.19 4j-1)", () => {
  const db = emptyScope();
  addEntity(db, 1, null);
  seedSealed(db);
  const resealed = ageBlob("erfundener Wert, neu versiegelt");
  seedReseal(db);
  const out = buildExport(db, { zone: "Europe/Berlin", now: NOW });
  const history = out.files.find((f) => f.name === "history.jsonl")?.content.toString("utf8") ?? "";
  const lines = history.trim().split("\n").map((line) => JSON.parse(line) as { table: string; row: Record<string, unknown> });
  const columns = (table: string): string[][] => lines.filter((l) => l.table === table).map(({ row }) => Object.keys(row));

  it("each of the three tables leaves with every column, statement and signature included", () => {
    for (const table of ["sealed_reseal_run", "sealed_reseal_run_end", "sealed_reseal_map"]) expect(EXPORTED_TABLES, table).toContain(table);
    expect(out.manifest.format).toBe("groundnote-export/4");
    expect(columns("sealed_reseal_run")).toEqual([["id", "tier", "epoch", "holder_id", "set_sha256", "started_at", "statement", "signature", "received_at"]]);
    expect(columns("sealed_reseal_run_end")).toEqual([["run_id", "count", "ended_at", "statement", "signature", "received_at"]]);
    expect(columns("sealed_reseal_map")).toEqual([["run_id", "entry_id", "n", "old_sha256", "new_sha256", "holder_id", "statement", "signature", "received_at"]]);
    const map = lines.find((l) => l.table === "sealed_reseal_map")?.row;
    expect(JSON.parse(String(map?.statement))).toMatchObject({ run: RUN, sid: "s0001", n: 1, new_sha256: sha256(resealed) });
  });

  it("the re-sealed blob leaves with its frame and hash only", () => {
    expect(lines.filter((l) => l.table === "sealed_blob").map(({ row }) => row.gen)).toEqual([1, 2, 1]);
    expect(history).not.toContain(resealed.toString("base64"));
    expect(history).not.toContain("neu versiegelt");
  });
});
