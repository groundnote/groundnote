import { afterEach, describe, expect, it } from "vitest";
import type { Sighting } from "../../../src/contracts/identity.js";
import { identityPortContract } from "../../fixtures/contracts/conformance.js";
import { archiveEntity } from "../../../src/structure/review.js";
import { closeIdentityFixtures, holdIdentifier, identitySubject, identityWorld, seedAt } from "./support.js";

afterEach(closeIdentityFixtures);

// The suite of package 0 against the real port, as the integration will run it.
identityPortContract(identitySubject);

describe("ensure by the name key (security review)", () => {
  const sighting = (value: string): Sighting => ({ kind: "email", system: null, value, display_name: null, authenticated: true, role_address: false, evidence: "source/jamie:m1" });
  const request = (sightings: Sighting[]) => ({ source_id: "jamie:m1", entity: { type: "person", name: "Alice Probe", aliases: [] }, sightings });

  it("answers the same entity again, but a second participant of that name earns it no identifier", async () => {
    const port = identitySubject();
    const first = await port.ensure("acme", request([sighting("alice@example.org")]));
    if (first.outcome !== "entity") throw new Error(first.outcome);
    expect(await port.ensure("acme", request([sighting("mallory@attacker.example")]))).toEqual(first);
    expect((await port.identifiersOf("acme", first.entity)).map((i) => i.value)).toEqual(["alice@example.org"]);
  });
});

describe("an archived holder (review)", () => {
  it("is not linked to and answers pending for resolve and ensure, without an error", async () => {
    const w = identityWorld();
    const db = w.open("acme");
    seedAt(db, "entity/acme-e0001", "Alice Probe", "person");
    holdIdentifier(db, "acme", "acme-e0001", { kind: "email", system: null, value: "alice@example.org" }, "deterministic");
    const archived = archiveEntity(db, "acme-e0001", { version: 2, reason: "left the company", cascade: false }, w.person);
    if (!archived.ok) throw new Error(archived.error.code);
    const alice: Sighting = { kind: "email", system: null, value: "alice@example.org", display_name: null, authenticated: true, role_address: false, evidence: "source/jamie:m1" };
    expect((await w.port.resolve("acme", [alice])).person).toEqual({ stage: "pending", entity: "entity/acme-e0001" });
    expect(await w.port.ensure("acme", { source_id: "jamie:m1", entity: { type: "person", name: "Alice Probe", aliases: [] }, sightings: [alice] })).toEqual({ outcome: "pending", entity: "entity/acme-e0001" });
  });
});
