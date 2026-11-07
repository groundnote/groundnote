import { describe, expect, it } from "vitest";
import { ENTITIES, LINKS, runLoad, SOURCES } from "../../eval/structure/load.js";

/** docs/structure-adoption.md §11: the same amount as the practice test, what is left per mode. */
describe("practice load", () => {
  it("is the amount of P3", () => {
    const load = runLoad("manual", "spread");
    expect({ writes: load.writes, entities: load.entities, links: load.links }).toEqual({ writes: ENTITIES + LINKS, entities: 120, links: 430 });
    expect(load.remaining).toBe(550);
    expect(load.decisions).toBe(550);
    expect(load.sourceSteps).toBe(SOURCES);
    // All 120 entities hang below a new top-level one, which a person decides first, plus 21 flagged links.
    expect(load.notPreselected).toBe(141);
    expect(load.byReason).toMatchObject({ duplicate: 8 });
    expect(load.forms).toEqual({ sent: SOURCES, confirmed: 409, refused: 0, left: 141 });
  }, 120_000);

  it.each(["autonomous", "classified"] as const)("%s leaves few decisions", (mode) => {
    const load = runLoad(mode, "spread");
    expect(load.remaining).toBe(141);
    expect(load.remainingLinks).toBe(21);
    expect(load.decisions).toBe(29);
    // One grant, as in one feeder: what the confirms release follows at the 50 a day of the grant, without a person.
    expect(load.decisionDays).toBe(4);
    expect(load.byReason).toMatchObject({ "scope-question": 3, uncertain: 14, contradiction: 3 });
  }, 120_000);

  it("a backfill on one day drains over the following days", () => {
    const load = runLoad("autonomous", "backfill");
    // One grant: 50 a day, eight of them its own new writes, so the queue shrinks by 42 down to the 141 of a person.
    expect(load.drain).toEqual([458, 416, 374, 332, 290, 248, 206, 164, 141]);
    expect(load.decisions).toBe(29);
  }, 120_000);
});
