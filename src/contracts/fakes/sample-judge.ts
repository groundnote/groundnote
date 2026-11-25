import type { SampleJudgePort, SampleJudgeRequest, SampleJudgeResult } from "../ports.js";

/**
 * The sample judge without a provider (D479). `answer` maps a request to what the model would say; `wait` stands for the
 * port's waits for a place or a retry, after which it asks `stillSendable` as the real port must, and only then counts
 * the request as sent.
 */
export class FakeSampleJudgePort implements SampleJudgePort {
  readonly sent: SampleJudgeRequest[] = [];
  /** Requests that reached the port, sent or not. */
  calls = 0;

  constructor(
    public answer: (request: SampleJudgeRequest) => SampleJudgeResult = () => ({ judged: true, answer: { verdict: "right", reason: "stated" } }),
    public wait: (request: SampleJudgeRequest) => Promise<void> = () => Promise.resolve(),
  ) {}

  async judge(request: SampleJudgeRequest): Promise<SampleJudgeResult> {
    this.calls += 1;
    await this.wait(request);
    if (!request.stillSendable()) return { judged: false, reason: "failed" };
    this.sent.push(request);
    return this.answer(request);
  }
}
