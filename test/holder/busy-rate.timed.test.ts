import { writeFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { VERIFY_ANSWER, type ChannelAnswer } from "../../src/holder/client.js";
import { INTEGRITY_PATH } from "../../src/holder/integrity-gate.js";
import type { OpenedState } from "../../src/holder/state.js";
import { REQUESTS_PATH, VERIFY_PATH } from "../../src/sealed/channel.js";
import { RELAY_PATH } from "../../src/sealed/direct.js";
import { client, holderState, host, listAcme, listener, useReleaseHost } from "./release-host-fixtures.js";

// The measurement behind the threshold of doctor `sealed-holder-busy` (#417, D462, architecture.md §16.18 "The holder's
// one place"): a healthy holder over the real channel listener with one place per holder, its long poll beside its one
// place without a pause and its round's requests (chains, relay, verify, integrity) one after the other without the
// minute of rest, so every poll start meets a round in flight. It runs only with `GROUNDNOTE_MEASURE_BUSY` set to the
// path of the JSON file it writes; it takes minutes. Holders, keys and grants are invented.

const OUT = process.env.GROUNDNOTE_MEASURE_BUSY;
const ROUNDS = 600;
const ROUND: { path: string; read?: typeof VERIFY_ANSWER }[] = [{ path: "/keyholder/v1/chains" }, { path: RELAY_PATH }, { path: VERIFY_PATH, read: VERIFY_ANSWER }, { path: INTEGRITY_PATH }];

useReleaseHost();

const busy = (answer: ChannelAnswer): boolean =>
  answer.status === 503 && typeof answer.body === "object" && answer.body !== null && "error" in answer.body && answer.body.error === "keyholder-busy";

/** A poll that the host answers at once (`wait=0`): as many poll starts as the run allows. */
const pollPath = (state: OpenedState): string => {
  const head = state.journal().head();
  return `${REQUESTS_PATH}?wait=0&state_id=${state.current().state_id}&journal_lines=${String(head.journal_lines)}&journal_sha256=${head.journal_sha256}&journal_prev=${head.journal_prev}`;
};

describe.skipIf(OUT === undefined)("the busy rate of a healthy holder (#417, V1 of the last review round of #422)", () => {
  it("counts busy answers per poll start and per round request under polls and rounds without rest", async () => {
    const f = await host();
    const { port } = await listener(f);
    const state = await holderState();
    await listAcme(state);
    const plain = client(f, port);
    const count = { polls: 0, pollBusy: 0, requests: 0, requestBusy: 0 };
    const run = { on: true };
    const polling = (async (): Promise<void> => {
      while (run.on) {
        const answer = await plain.request("GET", pollPath(state));
        count.polls += 1;
        if (busy(answer)) count.pollBusy += 1;
      }
    })();
    const started = Date.now();
    for (let round = 0; round < ROUNDS; round += 1) {
      for (const step of ROUND) {
        const answer = await plain.request("GET", step.path, undefined, undefined, step.read);
        count.requests += 1;
        if (busy(answer)) count.requestBusy += 1;
      }
    }
    const ms = Date.now() - started;
    run.on = false;
    await polling;
    const measured = { ...count, rounds: ROUNDS, ms, roundMs: ms / ROUNDS, busyPerPollStart: (count.pollBusy + count.requestBusy) / count.polls };
    if (OUT !== undefined) writeFileSync(OUT, `${JSON.stringify(measured, null, 2)}\n`);
    expect(count.polls).toBeGreaterThan(0);
  }, 1_800_000);
});
