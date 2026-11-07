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
    // All 120 entities hang below a new top-level one, which a person decides first. A link is ticked only once its ends
    // stand, as a child is once its parent does: before that first decision no form ticks anything.
    expect(load.notPreselected).toBe(550);
    expect(load.byReason).toMatchObject({ duplicate: 8, "end-unconfirmed": 424 });
    expect(load.forms).toEqual({ sent: SOURCES, confirmed: 0, refused: 0, left: 550 });
  }, 120_000);

  it.each(["autonomous", "classified"] as const)("%s leaves few decisions", (mode) => {
    const load = runLoad(mode, "spread");
    // A link waits for its ends (`end-unconfirmed`) as a child waits for its parent: 424 links to entities below the
    // new top level wait at first, and the person's 29 decisions release them, so the person decides no more than before.
    expect(load.remaining).toBe(550);
    expect(load.remainingLinks).toBe(430);
    expect(load.decisions).toBe(29);
    // One grant, as in one feeder: what the confirms release follows at the 50 a day of the grant, without a person.
    expect(load.decisionDays).toBe(14);
    expect(load.byReason).toMatchObject({ "scope-question": 3, uncertain: 14, contradiction: 3, "end-unconfirmed": 424 });
  }, 120_000);

  it("a backfill on one day drains over the following days", () => {
    const load = runLoad("autonomous", "backfill");
    // Before a person decides, nothing waits for the limit alone: the links wait for their ends, and the eight writes of a
    // day join them. The limit paces the release after the person's decisions instead.
    expect(load.drain).toEqual([550, 558, 566]);
    expect(load.decisions).toBe(29);
  }, 120_000);
});
