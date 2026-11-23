import { afterEach, describe, expect, it } from "vitest";
import { quoteSupportLifted } from "../../src/domain/quote-rejudge.js";
import { rejudgeOps } from "../../src/main.js";
import { closeAll } from "../memory/kinds/fixture.js";
import { NOW, type Stores } from "../support/db.js";
import { tombstone } from "../support/redaction.js";
import { busy, MAIL, newestRule, score, supportWiring, type SupportWiring } from "./support-wiring.js";

// D471: the quote-support judge's window is built before the port waits for a place and for a retry after 429/529. An
// erasure of the rule or its source committed in that time stops it: no request after it, the call ends like an aborted
// one. Here through the real wiring, an erasure between the 429 and the retry; the wait for a place is in
// test/search/rerank/stage-c.test.ts, the check before each request in jev-client.test.ts. Mail and statement are invented.

const opened: Stores[] = [];
afterEach(() => {
  closeAll(opened);
});

/** A 429 whose answer arrives after `target` was erased: the retry would send the window again. */
function erasedThenBusy(w: SupportWiring, target: () => string) {
  return (): Response => {
    tombstone(w.db, target());
    return busy();
  };
}

describe("an erasure while the quote-support judge waits (D471)", () => {
  it("live: an erasure of the source between the 429 and the retry sends no retry; the proposal keeps waiting", async () => {
    const w = supportWiring(opened);
    const ref = await w.propose();
    w.replies.push(erasedThenBusy(w, () => `source/${MAIL}`), score(0.9));
    expect(await w.memory.proposals.settle(ref, 0)).toEqual({ outcome: "waiting", ref });
    expect(w.sent).toHaveLength(1);
  });

  it("rejudge: an erasure of the rule between the 429 and the retry sends no retry and lifts nothing", async () => {
    const w = supportWiring(opened);
    w.replies.push(score(0.1));
    expect(await w.memory.proposals.settle(await w.propose(), 0)).toMatchObject({ exception: "quote-support" });
    const rule = newestRule(w.db);
    w.replies.push(erasedThenBusy(w, () => `rule/${rule}`), score(0.9));
    const answer = await rejudgeOps(w.config, w.memory, w.stores.ops, () => NOW)(w.db, "acme", { after: 0, dryRun: false });
    expect(answer).toMatchObject({ examined: 1, supported: [], held: { failed: 1 } });
    expect(w.sent).toHaveLength(2);
    expect(quoteSupportLifted(w.db, rule)).toBe(false);
  });
});
