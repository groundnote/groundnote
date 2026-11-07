import { describe, expect, it } from "vitest";
import { EmbedderBusyError, EmbedQueue, MAX_WAITING_QUERIES } from "../../../src/search/semantic/embedder.js";

function gate(): { promise: Promise<void>; open: () => void } {
  let open = (): void => undefined;
  const promise = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { promise, open };
}

describe("EmbedQueue (stages-b-c.md §5.2)", () => {
  it("runs one task at a time and lets waiting queries go before indexing batches", async () => {
    const queue = new EmbedQueue();
    const order: string[] = [];
    const first = gate();
    const running = queue.run("document", async () => {
      await first.promise;
      order.push("doc-1");
    });
    const doc2 = queue.run("document", () => Promise.resolve(order.push("doc-2")));
    const query = queue.run("query", () => Promise.resolve(order.push("query")));
    first.open();
    await Promise.all([running, doc2, query]);
    expect(order).toEqual(["doc-1", "query", "doc-2"]);
  });

  it(`refuses a query when ${String(MAX_WAITING_QUERIES)} queries already wait`, async () => {
    const queue = new EmbedQueue();
    const blocker = gate();
    const running = queue.run("document", () => blocker.promise);
    const waiting = Array.from({ length: MAX_WAITING_QUERIES }, () => queue.run("query", () => Promise.resolve(1)));
    await expect(queue.run("query", () => Promise.resolve(1))).rejects.toBeInstanceOf(EmbedderBusyError);
    // documents are not limited
    const doc = queue.run("document", () => Promise.resolve(2));
    blocker.open();
    await expect(Promise.all([running, ...waiting, doc])).resolves.toHaveLength(MAX_WAITING_QUERIES + 2);
  });

  it("drops a waiting job on abort and never runs it", async () => {
    const queue = new EmbedQueue();
    const blocker = gate();
    const running = queue.run("document", () => blocker.promise);
    const controller = new AbortController();
    let ran = false;
    const aborted = queue.run(
      "query",
      () => {
        ran = true;
        return Promise.resolve();
      },
      controller.signal,
    );
    controller.abort();
    await expect(aborted).rejects.toThrow();
    blocker.open();
    await running;
    expect(ran).toBe(false);
  });
});
