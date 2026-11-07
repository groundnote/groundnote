/** Scripted stand-in for `api.typesafe.ai` (docs/search/stages-b-c.md §12): no network, every call recorded. */

export const API_KEY = "ts-secret-key-0123456789";

export interface RecordedCall {
  url: string;
  headers: Record<string, string>;
  body: string;
}

export type Reply =
  | { kind: "json"; status?: number; body: unknown; headers?: Record<string, string> }
  | { kind: "text"; status: number; body: string; headers?: Record<string, string> }
  | { kind: "throw"; error: Error }
  | { kind: "hang" };

interface Question {
  instructions: { rule: string };
}

/** A 200 answer scoring each question's rule with `score`. */
export function answerWith(score: (rule: string) => number, usage = { input_tokens: 1200, output_tokens: 50 }) {
  return (body: string): Reply => {
    const parsed = JSON.parse(body) as { questions: Record<string, Question> };
    const answers = Object.fromEntries(
      Object.entries(parsed.questions).map(([id, q]) => [id, { type: "noul", noul: score(q.instructions.rule) }]),
    );
    return { kind: "json", body: { answers, usage } };
  };
}

export class FakeJev {
  readonly calls: RecordedCall[] = [];
  private readonly script: ((body: string) => Reply)[];

  constructor(script: readonly (Reply | ((body: string) => Reply))[]) {
    this.script = script.map((r) => (typeof r === "function" ? r : () => r));
  }

  readonly fetch = (input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> => {
    const body = typeof init?.body === "string" ? init.body : "";
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    this.calls.push({ url, headers: { ...(init?.headers as Record<string, string>) }, body });
    const next = this.script[this.calls.length - 1];
    if (next === undefined) return Promise.reject(new Error("unexpected extra call"));
    const reply = next(body);
    switch (reply.kind) {
      case "json":
        return Promise.resolve(new Response(JSON.stringify(reply.body), { status: reply.status ?? 200, headers: reply.headers ?? {} }));
      case "text":
        return Promise.resolve(new Response(reply.body, { status: reply.status, headers: reply.headers ?? {} }));
      case "throw":
        return Promise.reject(reply.error);
      case "hang":
        return new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(new DOMException("The operation was aborted.", "AbortError"));
          });
        });
    }
  };
}
