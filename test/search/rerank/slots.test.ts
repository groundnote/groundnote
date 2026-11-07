import { describe, expect, it } from "vitest";
import { CallSlots } from "../../../src/search/rerank/slots.js";

const never = new AbortController().signal;

describe("CallSlots (D267)", () => {
  it("gives a grant at most its places and the instance at most its own", async () => {
    const slots = new CallSlots(2, 3);
    const a1 = await slots.acquire("a", never, 0);
    const a2 = await slots.acquire("a", never, 0);
    expect(await slots.acquire("a", never, 0)).toBeNull();
    const b1 = await slots.acquire("b", never, 0);
    expect(await slots.acquire("c", never, 0)).toBeNull();
    expect([a1, a2, b1].every((release) => release !== null)).toBe(true);
  });

  it("a waiter of a full grant does not hold up one of another grant", async () => {
    const slots = new CallSlots(1, 2);
    const a = await slots.acquire("a", never, 0);
    const b = await slots.acquire("b", never, 0);
    const order: string[] = [];
    const nextA = slots.acquire("a", never, 1000).then((release) => {
      order.push("a");
      return release;
    });
    const nextC = slots.acquire("c", never, 1000).then((release) => {
      order.push("c");
      return release;
    });
    b?.();
    await nextC;
    expect(order).toEqual(["c"]);
    a?.();
    expect(await nextA).not.toBeNull();
    expect(order).toEqual(["c", "a"]);
  });

  it("gives up at the wait limit or on abort, and a release counts once", async () => {
    const slots = new CallSlots(1, 1);
    const held = await slots.acquire("a", never, 0);
    expect(await slots.acquire("a", never, 10)).toBeNull();
    const controller = new AbortController();
    const waiting = slots.acquire("b", controller.signal, 10_000);
    controller.abort();
    expect(await waiting).toBeNull();
    held?.();
    held?.();
    const first = await slots.acquire("a", never, 0);
    expect(first).not.toBeNull();
    expect(await slots.acquire("b", never, 0)).toBeNull();
  });
});
