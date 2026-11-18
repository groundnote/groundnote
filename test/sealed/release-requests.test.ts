import { describe, expect, it } from "vitest";
import { WaitPlaces, WAITING_PER_GRANT, WAITING_PER_INSTANCE } from "../../src/sealed/release-requests.js";

// The places of waiting release requests (architecture.md §16.17 4g-2). Grants are invented.

describe("WaitPlaces", () => {
  it("gives a grant 4 places and the instance 64, and frees a place on release", () => {
    expect([WAITING_PER_GRANT, WAITING_PER_INSTANCE]).toEqual([4, 64]);
    const places = new WaitPlaces();
    const grants = Array.from({ length: WAITING_PER_INSTANCE / WAITING_PER_GRANT }, (_, i) => `service:${String(i + 1)}`);
    for (const grant of grants) {
      for (let i = 0; i < WAITING_PER_GRANT; i++) expect(places.take(grant), grant).toBe(true);
      expect(places.take(grant), grant).toBe(false);
    }
    expect(places.take("service:99")).toBe(false);
    places.release("service:1");
    expect(places.take("service:2")).toBe(false);
    expect(places.take("service:99")).toBe(true);
    expect(places.take("service:98")).toBe(false);
    places.release("service:404");
    expect(places.take("service:98")).toBe(false);
  });
});
