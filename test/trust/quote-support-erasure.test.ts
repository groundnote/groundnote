import { afterEach, describe, expect, it } from "vitest";
import type { Db } from "../../src/db/connection.js";
import { quoteSupportLifted } from "../../src/domain/quote-rejudge.js";
import { rejudgeOps } from "../../src/main.js";
import { closeAll } from "../memory/kinds/fixture.js";
import { NOW, type Stores } from "../support/db.js";
import { tombstone } from "../support/redaction.js";
import { busy, MAIL, newestRule, score, supportWiring, type SupportWiring } from "./support-wiring.js";

// D471, D472: an external judge's text is read before the port waits for a place and for a retry after 429/529. An
// erasure of what it was read from committed in that time stops it: no request after it, the call ends like an aborted
// one. Here through the real wiring, an erasure between the 429 and the retry; the wait for a place is in
// test/search/rerank/stage-c.test.ts, the check before each request in jev-client.test.ts. Mail and statements are invented.

const opened: Stores[] = [];
afterEach(() => {
  closeAll(opened);
});

/**
 * A 429 whose answer arrives after `target` was erased: the retry would send the text again. It writes the tombstone
 * alone, which is what `stillSendable` reads; the real redaction also purges what the target leaves behind (for a source
 * its proposals' `proposal_wait`, src/redaction/derived.ts), which these tests do not need.
 */
function erasedThenBusy(w: SupportWiring, target: () => string) {
  return (): Response => {
    tombstone(w.db, target());
    return busy();
  };
}

const count = (db: Db, table: string): number => db.prepare(`SELECT count(*) FROM ${table}`).pluck().get() as number;

describe("an erasure while the quote-support judge waits (D471)", () => {
  it("live: an erasure of the source between the 429 and the retry sends no retry; nothing is decided, no verdict is kept", async () => {
    const w = supportWiring(opened);
    const ref = await w.propose();
    w.replies.push(erasedThenBusy(w, () => `source/${MAIL}`), score(0.9));
    expect(await w.memory.proposals.settle(ref, 0)).toEqual({ outcome: "waiting", ref });
    expect(w.sent).toHaveLength(1);
    expect(count(w.db, "decision") + count(w.db, "quote_supported")).toBe(0);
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

describe("an erasure while the relation judge waits (D472)", () => {
  it("an erasure of an end between the 429 and the retry sends no retry; the judge answers not-judged/failed", async () => {
    const w = supportWiring(opened);
    const request = {
      scope: "acme",
      link_type: "corroborates" as const,
      from: { ref: "rule/acme-0001", statement: "Die Lieferzeit wird vor jeder Bestellung erfragt." },
      to: { ref: "rule/acme-0002", statement: "Vor dem Bestellen immer erst die Lieferzeit abfragen." },
    };
    // `askHeld` builds this check over the two ends (test/structure/relation.test.ts); here it flips with the 429.
    let erased = false;
    w.replies.push(() => {
      erased = true;
      return busy();
    }, score(0.9));
    expect(await w.memory.relations.judge.judge({ ...request, stillSendable: () => !erased })).toEqual({ relation: "not-judged", reason: "failed" });
    expect(w.sent).toHaveLength(1);
  });
});
