import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Db } from "../../src/db/connection.js";
import { SourceRequest } from "../../src/domain/source-schemas.js";
import { storeSource } from "../../src/domain/sources.js";
import { recordSighting } from "../../src/trust/sightings.js";
import { closeStores, NOW, openStores, tempDir, type Stores } from "../support/db.js";
import { jamieRequest, mailRequest } from "../domain/sources-fixtures.js";

// The single writer of source_sighting (architecture.md §17.3, E-008 V6). Invented data only.

let stores: Stores;
let db: Db;

beforeEach(() => {
  stores = openStores(tempDir());
  stores.scopes.create("acme");
  db = stores.scopes.open("acme");
});

afterEach(() => {
  closeStores(stores);
});

const sent = { mailbox: "anna@example.org", folder: "sent", proof: "graph-delta", textForm: "graph-text" } as const;
const mail = (text?: string): SourceRequest => SourceRequest.parse(text === undefined ? mailRequest() : { ...mailRequest(), text });
const rows = () => db.prepare("SELECT source_version, feeder, folder FROM source_sighting ORDER BY source_version").all();

describe("recordSighting", () => {
  it("sights the owner's current version once; a repeat keeps the first time", () => {
    storeSource(db, mail(), { feeder: "feeder:a", now: NOW });
    expect(recordSighting(db, { request: mail(), feeder: "feeder:a", sighting: sent, at: NOW })).toBe(true);
    expect(recordSighting(db, { request: mail(), feeder: "feeder:a", sighting: sent, at: new Date(NOW.getTime() + 60_000) })).toBe(false);
    expect(db.prepare("SELECT first_seen_at FROM source_sighting").pluck().all()).toEqual([NOW.toISOString()]);
  });

  it("refuses a feeder that does not own the source, even with the same content (security review S4)", () => {
    storeSource(db, mail(), { feeder: "feeder:a", now: NOW });
    expect(recordSighting(db, { request: mail(), feeder: "feeder:b", sighting: sent, at: NOW })).toBe(false);
    expect(rows()).toEqual([]);
  });

  it("refuses other content than the current version, and sights a new version for that version only", () => {
    storeSource(db, mail(), { feeder: "feeder:a", now: NOW });
    const other = mail("Die echte Fassung mit einem ganz anderen Text, wie sie im Gesendet-Ordner liegt.");
    expect(recordSighting(db, { request: other, feeder: "feeder:a", sighting: sent, at: NOW })).toBe(false);
    storeSource(db, other, { feeder: "feeder:a", now: NOW });
    expect(recordSighting(db, { request: other, feeder: "feeder:a", sighting: sent, at: NOW })).toBe(true);
    expect(recordSighting(db, { request: mail(), feeder: "feeder:a", sighting: sent, at: NOW })).toBe(false);
    expect(rows()).toEqual([{ source_version: 2, feeder: "feeder:a", folder: "sent" }]);
  });

  it("sights no unknown source and nothing but mail", () => {
    expect(recordSighting(db, { request: mail(), feeder: "feeder:a", sighting: sent, at: NOW })).toBe(false);
    const meeting = SourceRequest.parse(jamieRequest());
    storeSource(db, meeting, { feeder: "feeder:a", now: NOW });
    expect(recordSighting(db, { request: meeting, feeder: "feeder:a", sighting: sent, at: NOW })).toBe(false);
    expect(rows()).toEqual([]);
  });
});
